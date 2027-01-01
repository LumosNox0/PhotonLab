// Photon Lab — True WebGL2 GPU Raytracer & Post-Processing Engine
// Tier 1 ('gpu-trace'): Transform Feedback parallel photon raytracing + HDR additive gl.LINES
//                       + half-res separable Gaussian bloom + ACES/Reinhard/Linear tone map + gamma
// Tier 2 ('gpu-post'):  CPU worker raw linear HDR upload -> GPU bloom / smooth / tone map / gamma
// Tier 3 ('cpu-2d'):    Classic 2D Canvas fallback when WebGL2 is unavailable

import {
  LAMBDA_RED,
  LAMBDA_VIOLET,
  SPECTRUM_NORM,
  compileScenePrimitives,
  clamp,
} from './optics.js';

const DEFAULT_MAX_BOUNCES = 64;
const RAY_ENERGY_SCALE_16F = 1 / 512; // Prevents RGBA16F overflow over 10M+ rays while staying well above FP16 normal floor
const MAX_RAYS_16F = 10_000_000;
const SAFE_MAX_RAYS_32F = 20_000_000;
const MAX_RAY_BATCH = 262_144;
const MAX_EXPORT_PIXELS = 16_777_216;

const TRACE_VS = `#version 300 es
precision highp float;
precision highp int;

layout(location = 0) in vec4 aS0; // pos.xy, dir.xy
layout(location = 1) in vec4 aS1; // rgb.xyz, lambda (nm)
layout(location = 2) in vec4 aS2; // medium, flags(0=air,1=lens,2=circle,3=prism), insideIdx, lastSegOrPara

out vec4 vS0;
out vec4 vS1;
out vec4 vS2;
out vec4 vSegA; // p0.xy, p1.xy
out vec4 vSegC; // rgb.xyz, valid (1 or 0)
out vec4 vSegE; // optical depth ext.xyz * bestT along segment

uniform sampler2D uData; // Packed scene DataTexture (width=4096 or 256 per row)
uniform int uSegOff, uSegCount;
uniform int uLensOff, uLensCount;
uniform int uCircOff, uCircCount;
uniform int uParaOff, uParaCount;
uniform int uBezOff, uBezCount;
uniform int uLightOff, uLightCount;
uniform int uPrismOff, uPrismCount;
uniform float uTotalWeight;
uniform int uBounce;
uniform int uFrameSeed;
uniform int uColorSplit;
uniform int uUseFresnel;
uniform float uDispersionStrength;
uniform float uBgIor;
uniform float uBgDispersion;
uniform vec3 uSpecNorm;
uniform int uTexW;

const float PI = 3.14159265359;
const float TWO_PI = 6.28318530718;
const float LAMBDA_RED = ${LAMBDA_RED.toFixed(1)};
const float LAMBDA_VIOLET = ${LAMBDA_VIOLET.toFixed(1)};

const float INV_LAM_RED2 = 1.0 / (LAMBDA_RED * LAMBDA_RED);
const float INV_LAM_VIO2 = 1.0 / (LAMBDA_VIOLET * LAMBDA_VIOLET);
const float INV_DISP_SPAN = 1.0 / (INV_LAM_VIO2 - INV_LAM_RED2);

vec4 fetchTex(int idx) {
  // dataTexW is fixed power-of-two (256): bitwise mask/shift replaces expensive integer division
  return texelFetch(uData, ivec2(idx & 255, idx >> 8), 0);
}

// Fast PCG-inspired hash RNG (zero striping / banding across millions of photons)
uint pcg(inout uint state) {
  state = state * 747796405u + 2891336453u;
  uint word = ((state >> ((state >> 28u) + 4u)) ^ state) * 277803737u;
  return (word >> 22u) ^ word;
}

float rand01(inout uint state) {
  return float(pcg(state)) * (1.0 / 4294967296.0);
}

vec3 wavelengthToRGB(float w) {
  float r = 0.0, g = 0.0, b = 0.0;
  if (w >= 380.0 && w < 440.0) { r = -(w - 440.0) / 60.0; b = 1.0; }
  else if (w >= 440.0 && w < 490.0) { g = (w - 440.0) / 50.0; b = 1.0; }
  else if (w >= 490.0 && w < 510.0) { g = 1.0; b = -(w - 510.0) / 20.0; }
  else if (w >= 510.0 && w < 580.0) { r = (w - 510.0) / 70.0; g = 1.0; }
  else if (w >= 580.0 && w < 645.0) { r = 1.0; g = -(w - 645.0) / 65.0; }
  else if (w >= 645.0 && w <= 700.0) { r = 1.0; }
  float factor = 1.0;
  if (w >= 380.0 && w < 420.0) factor = 0.3 + 0.7 * (w - 380.0) / 40.0;
  else if (w > 700.0 && w <= 780.0) factor = 0.3 + 0.7 * (780.0 - w) / 80.0;
  return vec3(r * factor, g * factor, b * factor);
}

float dispersionOffset(float lambda, float strength) {
  if (strength <= 0.0) return 0.0;
  float invLam = 1.0 / (lambda * lambda);
  float t = clamp((invLam - INV_LAM_RED2) * INV_DISP_SPAN, 0.0, 1.0);
  return t * 0.14 * strength;
}

float schlickFresnel(float cosI, float n1, float n2) {
  float r0 = (n1 - n2) / (n1 + n2);
  r0 *= r0;
  float x = 1.0 - cosI;
  float x2 = x * x;
  return r0 + (1.0 - r0) * x2 * x2 * x;
}

float sampleGratingOrder(float r) {
  if (r < 0.06) return -2.0;
  if (r < 0.30) return -1.0;
  if (r < 0.70) return 0.0;
  if (r < 0.94) return 1.0;
  return 2.0;
}

float cbrt1(float x) {
  return abs(x) < 1e-20 ? 0.0 : sign(x) * pow(abs(x), 1.0 / 3.0);
}

bool clipRayAABB(vec2 o, vec2 d, vec2 bMin, vec2 bMax, out float t0, out float t1) {
  t0 = -1e20;
  t1 = 1e20;
  if (abs(d.x) < 1e-8) {
    if (o.x < bMin.x || o.x > bMax.x) return false;
  } else {
    float inv = 1.0 / d.x;
    float a = (bMin.x - o.x) * inv;
    float b = (bMax.x - o.x) * inv;
    if (a > b) { float tmp = a; a = b; b = tmp; }
    t0 = max(t0, a);
    t1 = min(t1, b);
    if (t0 > t1) return false;
  }
  if (abs(d.y) < 1e-8) {
    if (o.y < bMin.y || o.y > bMax.y) return false;
  } else {
    float inv = 1.0 / d.y;
    float a = (bMin.y - o.y) * inv;
    float b = (bMax.y - o.y) * inv;
    if (a > b) { float tmp = a; a = b; b = tmp; }
    t0 = max(t0, a);
    t1 = min(t1, b);
    if (t0 > t1) return false;
  }
  return true;
}

float polishCubicRoot(float a, float b, float c, float d, float u) {
  for (int k = 0; k < 2; k++) {
    float f = ((a * u + b) * u + c) * u + d;
    float df = (3.0 * a * u + 2.0 * b) * u + c;
    if (abs(df) < 1e-10) break;
    u -= f / df;
  }
  return u;
}

int solveCubic(float a, float b, float c, float d, out float r0, out float r1, out float r2) {
  r0 = -10.0; r1 = -10.0; r2 = -10.0;
  float maxC = max(max(abs(a), abs(b)), max(abs(c), abs(d)));
  if (maxC < 1e-10) return 0;
  if (abs(a) <= 1e-6 * maxC) {
    if (abs(b) <= 1e-6 * maxC) {
      if (abs(c) <= 1e-9 * maxC) return 0;
      r0 = polishCubicRoot(a, b, c, d, -d / c);
      return 1;
    }
    float disc = c * c - 4.0 * b * d;
    if (disc < 0.0) return 0;
    float sq = sqrt(disc);
    float q = -0.5 * (c + (c >= 0.0 ? sq : -sq));
    r0 = polishCubicRoot(a, b, c, d, q / b);
    if (abs(q) > 1e-10) {
      r1 = polishCubicRoot(a, b, c, d, d / q);
      return 2;
    }
    return 1;
  }
  float A = b / a;
  float B = c / a;
  float C = d / a;
  float p = B - (A * A) / 3.0;
  float q = (2.0 * A * A * A) / 27.0 - (A * B) / 3.0 + C;
  float halfQ = q * 0.5;
  float disc = halfQ * halfQ + (p * p * p) / 27.0;
  float shift = A / 3.0;
  if (disc > 1e-14) {
    float sq = sqrt(disc);
    r0 = polishCubicRoot(a, b, c, d, cbrt1(-halfQ + sq) + cbrt1(-halfQ - sq) - shift);
    return 1;
  } else if (disc < -1e-14 && p < 0.0) {
    float r = 2.0 * sqrt(-p / 3.0);
    float cosArg = clamp(((3.0 * q) / (2.0 * p)) * sqrt(-3.0 / p), -1.0, 1.0);
    float phi = acos(cosArg) / 3.0;
    const float TWO_PI_3 = 2.09439510239;
    r0 = polishCubicRoot(a, b, c, d, r * cos(phi) - shift);
    r1 = polishCubicRoot(a, b, c, d, r * cos(phi + TWO_PI_3) - shift);
    r2 = polishCubicRoot(a, b, c, d, r * cos(phi + 2.0 * TWO_PI_3) - shift);
    return 3;
  } else {
    float s = cbrt1(-halfQ);
    r0 = polishCubicRoot(a, b, c, d, 2.0 * s - shift);
    r1 = polishCubicRoot(a, b, c, d, -s - shift);
    return 2;
  }
}

vec2 evalBezPt(vec2 p0, vec2 p1, vec2 p2, vec2 p3, float u) {
  float mu = 1.0 - u;
  float mu2 = mu * mu;
  float u2 = u * u;
  return (mu2 * mu) * p0 + (3.0 * mu2 * u) * p1 + (3.0 * mu * u2) * p2 + (u2 * u) * p3;
}

vec2 evalBezDeriv(vec2 p0, vec2 p1, vec2 p2, vec2 p3, float u) {
  float mu = 1.0 - u;
  return (3.0 * mu * mu) * (p1 - p0) + (6.0 * mu * u) * (p2 - p1) + (3.0 * u * u) * (p3 - p2);
}

vec2 evalBezNormal(vec2 p0, vec2 p1, vec2 p2, vec2 p3, float u, float windSign) {
  vec2 d = evalBezDeriv(p0, p1, p2, p3, u);
  float len = length(d);
  if (len < 1e-4) {
    d = evalBezDeriv(p0, p1, p2, p3, u <= 0.5 ? min(1.0, u + 0.02) : max(0.0, u - 0.02));
    len = length(d);
  }
  if (len < 1e-4) {
    d = p3 - p0;
    len = max(length(d), 1e-4);
  }
  return vec2(-d.y, d.x) * (windSign / len);
}

vec2 evalBezWavePt(vec2 p0, vec2 p1, vec2 p2, vec2 p3, float u, float windSign, float amp, float omega) {
  vec2 p = evalBezPt(p0, p1, p2, p3, u);
  if (amp <= 0.0) return p;
  vec2 n = evalBezNormal(p0, p1, p2, p3, u, windSign);
  return p + n * (amp * sin(omega * u));
}

vec2 evalWaveEdge(float u, float L, float amp, float omega, float td) {
  float ph = omega * u;
  float sn = sin(ph);
  float cs = cos(ph);
  if (td <= 0.0) return vec2(amp * sn, amp * omega * cs);
  float dEnd = min(u, L - u);
  if (dEnd <= 0.0) return vec2(0.0);
  if (dEnd >= td) return vec2(amp * sn, amp * omega * cs);
  float s = dEnd / td;
  float env = s * s * (3.0 - 2.0 * s);
  float sgn = (u < L - u) ? 1.0 : -1.0;
  float dEnv = (sgn * 6.0 * s * (1.0 - s)) / td;
  return vec2(amp * env * sn, amp * (dEnv * sn + env * omega * cs));
}

int wavySegCrossings(vec2 pos, vec4 s0, vec4 s1, vec4 s5) {
  float pyT = pos.y + 1.2345e-4;
  float L = s5.z;
  if (L < 1e-5) return 0;
  vec2 tVec = (s0.zw - s0.xy) / L;
  vec2 nVec = s1.xy;
  vec2 o = vec2(pos.x, pyT) - s0.xy;
  float u0 = dot(o, tVec);
  float v0 = dot(o, nVec);
  float du = tVec.x;
  float dv = nVec.x;
  float amp = s5.x;
  float omega = s5.y;
  float td = s5.w;
  float tLo, tHi;
  if (!clipRayAABB(vec2(u0, v0), vec2(du, dv), vec2(0.0, -amp - 0.1), vec2(L, amp + 0.1), tLo, tHi)) return 0;
  if (tHi <= 0.0) return 0;
  tLo = max(0.0, tLo);
  float span = tHi - tLo;
  if (span <= 0.0) return 0;
  float phaseStep = abs(du) > 1e-5 ? (PI * 0.32) / (omega * abs(du)) : span;
  float dt = min(phaseStep, span / 8.0);
  int steps = int(clamp(ceil(span / max(1e-3, dt)), 8.0, 256.0));
  int count = 0;
  float tPrev = tLo;
  float gPrev = (v0 + dv * tLo) - evalWaveEdge(u0 + du * tLo, L, amp, omega, td).x;
  for (int i = 1; i <= 256; i++) {
    if (i > steps) break;
    float tCur = tLo + (span * float(i)) / float(steps);
    float gCur = (v0 + dv * tCur) - evalWaveEdge(u0 + du * tCur, L, amp, omega, td).x;
    if ((gPrev < 0.0 && gCur >= 0.0) || (gPrev >= 0.0 && gCur < 0.0)) {
      float lo = tPrev, hi = tCur, gLo = gPrev;
      for (int it = 0; it < 7; it++) {
        float mid = 0.5 * (lo + hi);
        float gMid = (v0 + dv * mid) - evalWaveEdge(u0 + du * mid, L, amp, omega, td).x;
        if ((gLo < 0.0 && gMid >= 0.0) || (gLo >= 0.0 && gMid < 0.0)) hi = mid;
        else { lo = mid; gLo = gMid; }
      }
      float uh = u0 + du * (0.5 * (lo + hi));
      if (uh >= 0.0 && uh <= L) count++;
    }
    tPrev = tCur;
    gPrev = gCur;
  }
  return count;
}

int bezCrossings(vec2 pos, vec4 b0, vec4 b1, vec4 b4, vec4 b5) {
  float pyT = pos.y + 1.2345e-4;
  if (pyT < b5.y || pyT > b5.w || pos.x > b5.z) return 0;
  vec2 p0 = b0.xy, p1 = b0.zw, p2 = b1.xy, p3 = b1.zw;
  float windSign = b4.x, amp = b4.y, omega = b4.z;
  int count = 0;
  if (amp <= 0.0) {
    float q0 = p0.y - pyT, q1 = p1.y - pyT, q2 = p2.y - pyT, q3 = p3.y - pyT;
    float ca = -q0 + 3.0 * q1 - 3.0 * q2 + q3;
    float cb = 3.0 * (q0 - 2.0 * q1 + q2);
    float cc = 3.0 * (q1 - q0);
    float r0, r1, r2;
    int nr = solveCubic(ca, cb, cc, q0, r0, r1, r2);
    for (int i = 0; i < 3; i++) {
      if (i >= nr) break;
      float u = (i == 0) ? r0 : (i == 1 ? r1 : r2);
      if (u <= 0.0 || u >= 1.0) continue;
      if (abs(evalBezDeriv(p0, p1, p2, p3, u).y) < 1e-6) continue;
      if (evalBezPt(p0, p1, p2, p3, u).x > pos.x) count++;
    }
    return count;
  }
  float cycles = omega / TWO_PI;
  int steps = int(clamp(ceil(cycles * 20.0), 32.0, 192.0));
  float uPrev = 0.0;
  float fPrev = evalBezWavePt(p0, p1, p2, p3, 0.0, windSign, amp, omega).y - pyT;
  for (int i = 1; i <= 192; i++) {
    if (i > steps) break;
    float uCur = float(i) / float(steps);
    float fCur = evalBezWavePt(p0, p1, p2, p3, uCur, windSign, amp, omega).y - pyT;
    if ((fPrev < 0.0 && fCur >= 0.0) || (fPrev >= 0.0 && fCur < 0.0)) {
      float lo = uPrev, hi = uCur, fLo = fPrev;
      for (int it = 0; it < 7; it++) {
        float mid = 0.5 * (lo + hi);
        float fMid = evalBezWavePt(p0, p1, p2, p3, mid, windSign, amp, omega).y - pyT;
        if ((fLo < 0.0 && fMid >= 0.0) || (fLo >= 0.0 && fMid < 0.0)) hi = mid;
        else { lo = mid; fLo = fMid; }
      }
      if (evalBezWavePt(p0, p1, p2, p3, 0.5 * (lo + hi), windSign, amp, omega).x > pos.x) count++;
    }
    uPrev = uCur;
    fPrev = fCur;
  }
  return count;
}

void lensBaseFaceXSlope(vec4 d1, vec4 d2, bool isFront, float y, out float fx, out float dxdy) {
  int flags = int(d2.x + 0.5);
  bool isFlat = (flags & 1) != 0;
  bool isConvex = (flags & 2) != 0;
  bool isPlano = (flags & 4) != 0;
  float R = d1.y;
  bool faceFlat = isFlat || (isPlano && !isFront);
  if (faceFlat) {
    fx = isFlat ? (isFront ? d2.y : d2.z) : (isConvex ? 0.0 : d2.z);
    dxdy = 0.0;
    return;
  }
  float scx = isFront ? d1.z : d1.w;
  float s = sqrt(max(1e-5, R * R - y * y));
  float sgn = isFront ? (isConvex ? -1.0 : 1.0) : (isConvex ? 1.0 : -1.0);
  fx = scx + sgn * s;
  dxdy = (-sgn * y) / s;
}

void lensFaceXSlope(vec4 d1, vec4 d2, vec4 d6, bool isFront, float y, out float fx, out float dxdy) {
  float bx, bsl;
  lensBaseFaceXSlope(d1, d2, isFront, y, bx, bsl);
  float amp = d6.x, omega = d6.y;
  if (amp <= 0.0) {
    fx = bx;
    dxdy = bsl;
    return;
  }
  float ox, osl;
  lensBaseFaceXSlope(d1, d2, !isFront, y, ox, osl);
  float thick = isFront ? (ox - bx) : (bx - ox);
  float dThick = isFront ? (osl - bsl) : (bsl - osl);
  float thresh = max(1e-4, amp * 2.5);
  float s = clamp(thick / thresh, 0.0, 1.0);
  float env = s * s * (3.0 - 2.0 * s);
  float dEnv = (s > 0.0 && s < 1.0) ? ((6.0 * s * (1.0 - s) * dThick) / thresh) : 0.0;
  float a = d1.x;
  float ph = omega * (y + a);
  float sn = sin(ph);
  float cs = cos(ph);
  float wSign = isFront ? -1.0 : 1.0;
  fx = bx + wSign * amp * env * sn;
  dxdy = bsl + wSign * amp * (dEnv * sn + env * omega * cs);
}

bool pointInLens(vec2 p, int li) {
  int base = uLensOff + li * 7;
  vec4 d0 = fetchTex(base);     // cx, cy, cos, sin
  vec4 d1 = fetchTex(base + 1); // a, R, frontCx, backCx
  vec4 d2 = fetchTex(base + 2); // flags(flat|convex*2|isPlano*4), frontX, backX, rimX
  vec4 d3 = fetchTex(base + 3); // frontRimX, ior, d1, r2
  vec4 d6 = fetchTex(base + 6); // waveAmp, waveOmega, 0, 0

  float dx = p.x - d0.x;
  float dy = p.y - d0.y;
  float lox = dx * d0.z + dy * d0.w;
  float loy = -dx * d0.w + dy * d0.z;
  float a = d1.x;
  if (abs(loy) > a) return false;

  if (d6.x > 0.0) {
    float xF, sF, xB, sB;
    lensFaceXSlope(d1, d2, d6, true, loy, xF, sF);
    lensFaceXSlope(d1, d2, d6, false, loy, xB, sB);
    return lox > xF && lox < xB;
  }

  int flags = int(d2.x + 0.5);
  bool isFlat = (flags & 1) != 0;
  bool isConvex = (flags & 2) != 0;
  bool isPlano = (flags & 4) != 0;
  if (isFlat) return lox > d2.y && lox < d2.z;

  float R2 = d1.y * d1.y;
  if (isConvex) {
    float oc1x = lox - d1.z;
    if (oc1x * oc1x + loy * loy > R2) return false;
    if (isPlano) return lox <= 0.0;
    float oc2x = lox - d1.w;
    return oc2x * oc2x + loy * loy <= R2;
  } else {
    float minX = -d3.x;
    float maxX = isPlano ? d2.z : d2.w;
    if (lox < minX || lox > maxX) return false;
    float oc1x = lox - d1.z;
    if (oc1x * oc1x + loy * loy < R2) return false;
    if (isPlano) return true;
    float oc2x = lox - d1.w;
    return oc2x * oc2x + loy * loy >= R2;
  }
}

void main() {
  gl_Position = vec4(0.0);
  uint rng = uint(gl_VertexID) * 719393u ^ uint(uFrameSeed) * 1664525u ^ (uint(uBounce) * 2654435761u + 1013904223u);
  pcg(rng);

  vec2 pos = aS0.xy;
  vec2 dir = aS0.zw;
  vec3 col = aS1.xyz;
  float lambda = aS1.w;
  float medium = aS2.x;
  int insideType = int(floor(aS2.y + 0.5));
  int insideIdx = int(floor(aS2.z + 0.5));
  int lastHit = int(floor(aS2.w + 0.5));

  if (uBounce == 0) {
    if (uLightCount <= 0 || uTotalWeight <= 0.0) {
      vS0 = vec4(0.0); vS1 = vec4(0.0); vS2 = vec4(1.0, 0.0, -1.0, -1.0);
      vSegA = vec4(0.0); vSegC = vec4(0.0); vSegE = vec4(0.0);
      return;
    }
    float pick = rand01(rng) * uTotalWeight;
    float acc = 0.0;
    int li = 0;
    for (int i = 0; i < 64; i++) {
      if (i >= uLightCount) break;
      vec4 ld1 = fetchTex(uLightOff + i * 3 + 1);
      acc += ld1.x; // weight
      li = i;
      if (pick <= acc) break;
    }
    int base = uLightOff + li * 3;
    vec4 ld0 = fetchTex(base);     // x, y, type(0=pt,1=spot,2=beam), angleRad
    vec4 ld1 = fetchTex(base + 1); // weight, spreadRad, width, 0
    vec4 ld2 = fetchTex(base + 2); // lr, lg, lb, 0

    pos = ld0.xy;
    float angRad = ld0.w;
    int lType = int(ld0.z + 0.5);
    if (lType == 2) {
      vec2 perp = vec2(-sin(angRad), cos(angRad));
      pos += perp * ((rand01(rng) - 0.5) * ld1.z);
      dir = vec2(cos(angRad), sin(angRad));
    } else if (lType == 1) {
      float a = angRad + (rand01(rng) - 0.5) * ld1.y;
      dir = vec2(cos(a), sin(a));
    } else {
      float a = rand01(rng) * TWO_PI;
      dir = vec2(sin(a), cos(a));
    }

    vec3 lCol = ld2.xyz * uTotalWeight; // Compensate for light importance sampling
    // Continuous 400-700nm spectral sampling when Color Split is ON; pure 550nm monochrome when OFF.
    if (uColorSplit == 1) {
      float u = fract(rand01(rng) + 0.61803398875 * float(gl_VertexID & 255));
      lambda = LAMBDA_VIOLET + u * (LAMBDA_RED - LAMBDA_VIOLET);
      col = lCol * (wavelengthToRGB(lambda) / max(uSpecNorm, vec3(0.01)));
    } else {
      lambda = 550.0;
      col = lCol;
    }

    medium = uBgIor + dispersionOffset(lambda, uBgDispersion);
    insideType = 0;
    insideIdx = -1;
    lastHit = -1;
    for (int k = 0; k < 64; k++) {
      if (k >= uLensCount) break;
      if (pointInLens(pos, k)) {
        vec4 ld3 = fetchTex(uLensOff + k * 7 + 3);
        medium = ld3.y + dispersionOffset(lambda, uDispersionStrength);
        insideType = 1;
        insideIdx = k;
        break;
      }
    }
    if (insideType == 0) {
      for (int k = 0; k < 64; k++) {
        if (k >= uCircCount) break;
        int cBase = uCircOff + k * 5;
        vec4 cd0 = fetchTex(cBase);     // cx, cy, r2sq, ior
        vec4 cd4 = fetchTex(cBase + 4); // waveAmp, waveCycles, r0, 0
        vec2 dc = pos - cd0.xy;
        bool inC = (cd4.x > 0.0)
          ? (length(dc) < cd4.z + cd4.x * sin(cd4.y * atan(dc.y, dc.x)))
          : (dot(dc, dc) < cd0.z);
        if (inC) {
          medium = cd0.w + dispersionOffset(lambda, uDispersionStrength);
          insideType = 2;
          insideIdx = k;
          break;
        }
      }
    }
    if (insideType == 0 && uPrismCount > 0) {
      uint parityLo = 0u;
      uint parityHi = 0u;
      float pyT = pos.y + 1.2345e-4;
      for (int i = 0; i < 4096; i++) {
        if (i >= uSegCount) break;
        int base = uSegOff + i * 6;
        vec4 s1 = fetchTex(base + 1);
        int flags = int(floor(s1.w + 0.5));
        if ((flags & 8) == 0) continue;
        vec4 s0 = fetchTex(base);
        vec4 s5 = fetchTex(base + 5);
        vec4 s3 = fetchTex(base + 3);
        int pid = int(floor(s3.w + 0.5));
        if (pid < 0 || pid >= 64) continue;
        int hits = 0;
        if (s5.x > 0.0) {
          hits = wavySegCrossings(pos, s0, s1, s5);
        } else {
          bool above0 = s0.y > pyT;
          bool above1 = s0.w > pyT;
          if (above0 != above1) {
            float dy = s0.w - s0.y;
            if (abs(dy) >= 1e-12) {
              float xHit = s0.x + ((s0.z - s0.x) * (pyT - s0.y)) / dy;
              if (pos.x < xHit) hits = 1;
            }
          }
        }
        if ((hits & 1) != 0) {
          if (pid < 32) parityLo ^= (1u << uint(pid));
          else parityHi ^= (1u << uint(pid - 32));
        }
      }
      for (int i = 0; i < 256; i++) {
        if (i >= uBezCount) break;
        int base = uBezOff + i * 6;
        vec4 b3 = fetchTex(base + 3);
        int pid = int(floor(b3.w + 0.5));
        if (pid < 0 || pid >= 64) continue;
        int hits = bezCrossings(pos, fetchTex(base), fetchTex(base + 1), fetchTex(base + 4), fetchTex(base + 5));
        if ((hits & 1) != 0) {
          if (pid < 32) parityLo ^= (1u << uint(pid));
          else parityHi ^= (1u << uint(pid - 32));
        }
      }
      if (parityLo != 0u || parityHi != 0u) {
        int foundPid = -1;
        for (int p = 0; p < 64; p++) {
          if (p >= uPrismCount) break;
          bool inP = (p < 32) ? ((parityLo & (1u << uint(p))) != 0u) : ((parityHi & (1u << uint(p - 32))) != 0u);
          if (inP) { foundPid = p; break; }
        }
        if (foundPid >= 0) {
          bool gotIor = false;
          for (int i = 0; i < 4096; i++) {
            if (i >= uSegCount) break;
            int base = uSegOff + i * 6;
            vec4 s1 = fetchTex(base + 1);
            if ((int(floor(s1.w + 0.5)) & 8) == 0) continue;
            vec4 s3 = fetchTex(base + 3);
            if (int(floor(s3.w + 0.5)) == foundPid) {
              medium = s1.z + dispersionOffset(lambda, uDispersionStrength);
              insideType = 3;
              insideIdx = foundPid;
              gotIor = true;
              break;
            }
          }
          if (!gotIor) {
            for (int i = 0; i < 256; i++) {
              if (i >= uBezCount) break;
              int base = uBezOff + i * 6;
              vec4 b3 = fetchTex(base + 3);
              if (int(floor(b3.w + 0.5)) == foundPid) {
                vec4 b2 = fetchTex(base + 2);
                medium = b2.x + dispersionOffset(lambda, uDispersionStrength);
                insideType = 3;
                insideIdx = foundPid;
                break;
              }
            }
          }
        }
      }
    }
  }

  if (col.r + col.g + col.b < 1e-4) {
    vS0 = vec4(pos, dir); vS1 = vec4(0.0, 0.0, 0.0, lambda); vS2 = vec4(medium, float(insideType), float(insideIdx), -1.0);
    vSegA = vec4(0.0); vSegC = vec4(0.0); vSegE = vec4(0.0);
    return;
  }

  float bandOff = dispersionOffset(lambda, uDispersionStrength);
  float bgN = uBgIor + dispersionOffset(lambda, uBgDispersion);
  float bestT = 1e20;
  float bestU = 0.0;
  int hitType = 0; // 1=seg, 2=lens, 3=circle, 4=para, 5=bezier
  int hitIdx = -1;
  vec2 hitN = vec2(0.0, 1.0);
  int hitSub = -1; // lens side or prism id

  // 1. Intersect segments (straight or exact equation-driven sine-wave)
  for (int i = 0; i < 4096; i++) {
    if (i >= uSegCount) break;
    int base = uSegOff + i * 6;
    vec4 s0 = fetchTex(base);     // x0, y0, x1, y1
    vec4 s1 = fetchTex(base + 1); // xn, yn, ior, flags(1=bound,2=grating,4=sensor,8=prism,16=smoothN,32=wave)
    int segFlag = int(floor(s1.w + 0.5));
    if ((segFlag & 32) != 0) {
      vec4 s5 = fetchTex(base + 5); // waveAmp, waveOmega, segLen, waveTaper
      float L = s5.z;
      if (L < 1e-5) continue;
      float invL = 1.0 / L;
      vec2 tVec = (s0.zw - s0.xy) * invL;
      vec2 nVec = s1.xy;
      vec2 oc = pos - s0.xy;
      float u0 = dot(oc, tVec);
      float v0 = dot(oc, nVec);
      float du = dot(dir, tVec);
      float dv = dot(dir, nVec);
      float amp = s5.x, omega = s5.y, td = s5.w;
      float tLo, tHi;
      if (!clipRayAABB(vec2(u0, v0), vec2(du, dv), vec2(0.0, -amp - 0.1), vec2(L, amp + 0.1), tLo, tHi)) continue;
      float minT = (i == lastHit) ? 0.02 : 1e-3;
      tLo = max(minT, tLo);
      tHi = min(bestT, tHi);
      if (tLo >= tHi) continue;
      float span = tHi - tLo;
      float phaseStep = abs(du) > 1e-5 ? (PI * 0.32) / (omega * abs(du)) : span;
      float dt = min(phaseStep, span / 8.0);
      int steps = int(clamp(ceil(span / max(1e-3, dt)), 8.0, 256.0));
      float tPrev = tLo;
      float gPrev = (v0 + dv * tLo) - evalWaveEdge(u0 + du * tLo, L, amp, omega, td).x;
      for (int k = 1; k <= 256; k++) {
        if (k > steps) break;
        float tCur = tLo + (span * float(k)) / float(steps);
        float gCur = (v0 + dv * tCur) - evalWaveEdge(u0 + du * tCur, L, amp, omega, td).x;
        if ((gPrev <= 0.0 && gCur >= 0.0) || (gPrev >= 0.0 && gCur <= 0.0)) {
          float lo = tPrev, hi = tCur, gLo = gPrev;
          for (int it = 0; it < 8; it++) {
            float mid = 0.5 * (lo + hi);
            float gMid = (v0 + dv * mid) - evalWaveEdge(u0 + du * mid, L, amp, omega, td).x;
            if ((gLo <= 0.0 && gMid >= 0.0) || (gLo >= 0.0 && gMid <= 0.0)) hi = mid;
            else { lo = mid; gLo = gMid; }
          }
          float tHit = 0.5 * (lo + hi);
          float uh = u0 + du * tHit;
          if (tHit > minT && tHit < bestT && uh >= -1e-3 && uh <= L + 1e-3) {
            float slope = evalWaveEdge(clamp(uh, 0.0, L), L, amp, omega, td).y;
            float inv = inversesqrt(slope * slope + 1.0);
            bestT = tHit;
            bestU = clamp(uh / L, 0.0, 1.0);
            hitType = 1;
            hitIdx = i;
            hitN = tVec * (-slope * inv) + nVec * inv;
            break;
          }
        }
        tPrev = tCur;
        gPrev = gCur;
      }
      continue;
    }
    if (i == lastHit) continue;
    vec2 e = s0.zw - s0.xy;
    float denom = dir.x * e.y - dir.y * e.x;
    if (abs(denom) < 1e-9) continue;
    float invD = 1.0 / denom;
    vec2 ap = pos - s0.xy;
    float t = (e.x * ap.y - e.y * ap.x) * invD;
    if (t > 1e-3 && t < bestT) {
      float u = (dir.x * ap.y - dir.y * ap.x) * invD;
      if (u >= -1e-4 && u <= 1.0001) {
        bestT = t;
        bestU = clamp(u, 0.0, 1.0);
        hitType = 1;
        hitIdx = i;
        hitN = s1.xy;
      }
    }
  }

  // 2. Intersect exact equation-driven cubic & rippled Bezier spans
  for (int i = 0; i < 256; i++) {
    if (i >= uBezCount) break;
    int base = uBezOff + i * 6;
    vec4 b5 = fetchTex(base + 5); // minX, minY, maxX, maxY
    float minT = (20000 + i == lastHit) ? 0.05 : 2e-3;
    float t0, t1;
    if (!clipRayAABB(pos, dir, b5.xy, b5.zw, t0, t1) || t1 < minT || t0 > bestT) continue;
    vec4 b0 = fetchTex(base);
    vec4 b1 = fetchTex(base + 1);
    vec4 b4 = fetchTex(base + 4); // windSign, waveAmp, waveOmega, approxLen
    vec2 p0 = b0.xy, p1 = b0.zw, p2 = b1.xy, p3 = b1.zw;
    float windSign = b4.x, amp = b4.y, omega = b4.z;
    vec2 nP = vec2(-dir.y, dir.x);
    if (amp <= 0.0) {
      float q0 = dot(p0 - pos, nP);
      float q1 = dot(p1 - pos, nP);
      float q2 = dot(p2 - pos, nP);
      float q3 = dot(p3 - pos, nP);
      float ca = -q0 + 3.0 * q1 - 3.0 * q2 + q3;
      float cb = 3.0 * (q0 - 2.0 * q1 + q2);
      float cc = 3.0 * (q1 - q0);
      float r0, r1, r2;
      int nr = solveCubic(ca, cb, cc, q0, r0, r1, r2);
      for (int k = 0; k < 3; k++) {
        if (k >= nr) break;
        float u = (k == 0) ? r0 : (k == 1 ? r1 : r2);
        if (u < -1e-4 || u > 1.0001) continue;
        float cu = clamp(u, 0.0, 1.0);
        vec2 pt = evalBezPt(p0, p1, p2, p3, cu);
        float t = dot(pt - pos, dir);
        if (t > minT && t < bestT) {
          bestT = t;
          bestU = cu;
          hitType = 5;
          hitIdx = i;
          hitN = evalBezNormal(p0, p1, p2, p3, cu, windSign);
        }
      }
    } else {
      float cycles = omega / TWO_PI;
      int steps = int(clamp(ceil(cycles * 20.0), 32.0, 192.0));
      float uPrev = 0.0;
      float fPrev = dot(evalBezWavePt(p0, p1, p2, p3, 0.0, windSign, amp, omega) - pos, nP);
      for (int k = 1; k <= 192; k++) {
        if (k > steps) break;
        float uCur = float(k) / float(steps);
        float fCur = dot(evalBezWavePt(p0, p1, p2, p3, uCur, windSign, amp, omega) - pos, nP);
        if ((fPrev <= 0.0 && fCur >= 0.0) || (fPrev >= 0.0 && fCur <= 0.0)) {
          float lo = uPrev, hi = uCur, fLo = fPrev;
          for (int it = 0; it < 8; it++) {
            float mid = 0.5 * (lo + hi);
            float fMid = dot(evalBezWavePt(p0, p1, p2, p3, mid, windSign, amp, omega) - pos, nP);
            if ((fLo <= 0.0 && fMid >= 0.0) || (fLo >= 0.0 && fMid <= 0.0)) hi = mid;
            else { lo = mid; fLo = fMid; }
          }
          float uHit = 0.5 * (lo + hi);
          vec2 pt = evalBezWavePt(p0, p1, p2, p3, uHit, windSign, amp, omega);
          float t = dot(pt - pos, dir);
          if (t > minT && t < bestT) {
            float eps = 1e-4;
            vec2 pa = evalBezWavePt(p0, p1, p2, p3, max(0.0, uHit - eps), windSign, amp, omega);
            vec2 pb = evalBezWavePt(p0, p1, p2, p3, min(1.0, uHit + eps), windSign, amp, omega);
            vec2 td = pb - pa;
            float inv = inversesqrt(max(dot(td, td), 1e-10));
            bestT = t;
            bestU = uHit;
            hitType = 5;
            hitIdx = i;
            hitN = vec2(-td.y, td.x) * (windSign * inv);
          }
        }
        uPrev = uCur;
        fPrev = fCur;
      }
    }
  }

  // 3. Intersect exact analytic or sine-wave parabolic mirrors
  for (int i = 0; i < 64; i++) {
    if (i >= uParaCount) break;
    int base = uParaOff + i * 5;
    vec4 p0 = fetchTex(base);     // cx, cy, tx, ty
    vec4 p1 = fetchTex(base + 1); // nx, ny, a, sag
    vec4 p2 = fetchTex(base + 2); // k, ior, d1, r2
    vec4 p4 = fetchTex(base + 4); // waveAmp, waveOmega, 0, 0
    vec2 oc = pos - p0.xy;
    vec2 tVec = p0.zw;
    vec2 nVec = p1.xy;
    float u0 = dot(oc, tVec);
    float v0 = dot(oc, nVec);
    float du = dot(dir, tVec);
    float dv = dot(dir, nVec);
    float a = p1.z;
    float sag = p1.w;
    float k = p2.x;

    if (p4.x > 0.0) {
      float amp = p4.x, omega = p4.y;
      float minT = (10000 + i == lastHit) ? 0.02 : 1e-3;
      float vMin = min(0.0, sag) - amp - 0.1;
      float vMax = max(0.0, sag) + amp + 0.1;
      float tLo, tHi;
      if (!clipRayAABB(vec2(u0, v0), vec2(du, dv), vec2(-a, vMin), vec2(a, vMax), tLo, tHi)) continue;
      tLo = max(minT, tLo);
      tHi = min(bestT, tHi);
      if (tLo >= tHi) continue;
      float span = tHi - tLo;
      float phaseStep = abs(du) > 1e-5 ? (PI * 0.32) / (omega * abs(du)) : span;
      float dt = min(phaseStep, span / 12.0);
      int steps = int(clamp(ceil(span / max(1e-3, dt)), 12.0, 256.0));
      float tPrev = tLo;
      float gPrev = (v0 + dv * tLo) - (sag - k * (u0 + du * tLo) * (u0 + du * tLo) + amp * sin(omega * (u0 + du * tLo + a)));
      for (int s = 1; s <= 256; s++) {
        if (s > steps) break;
        float tCur = tLo + (span * float(s)) / float(steps);
        float uCur = u0 + du * tCur;
        float gCur = (v0 + dv * tCur) - (sag - k * uCur * uCur + amp * sin(omega * (uCur + a)));
        if ((gPrev <= 0.0 && gCur >= 0.0) || (gPrev >= 0.0 && gCur <= 0.0)) {
          float lo = tPrev, hi = tCur, gLo = gPrev;
          for (int it = 0; it < 8; it++) {
            float mid = 0.5 * (lo + hi);
            float um = u0 + du * mid;
            float gMid = (v0 + dv * mid) - (sag - k * um * um + amp * sin(omega * (um + a)));
            if ((gLo <= 0.0 && gMid >= 0.0) || (gLo >= 0.0 && gMid <= 0.0)) hi = mid;
            else { lo = mid; gLo = gMid; }
          }
          float tHit = 0.5 * (lo + hi);
          float uh = u0 + du * tHit;
          if (tHit > minT && tHit < bestT && uh >= -a && uh <= a) {
            float slope = -2.0 * k * uh + amp * omega * cos(omega * (uh + a));
            float nm = inversesqrt(slope * slope + 1.0);
            bestT = tHit;
            hitType = 4;
            hitIdx = i;
            hitN = tVec * (-slope * nm) + nVec * nm;
            break;
          }
        }
        tPrev = tCur;
        gPrev = gCur;
      }
      continue;
    }

    if (10000 + i == lastHit) continue;
    float ts0 = -1.0, ts1 = -1.0;
    if (abs(k) < 1e-10) {
      if (abs(dv) > 1e-8) ts0 = -v0 / dv;
    } else {
      float A = k * du * du;
      float B = dv + 2.0 * k * u0 * du;
      float C = v0 + k * u0 * u0 - sag;
      if (abs(A) < 1e-12) {
        if (abs(B) > 1e-10) ts0 = -C / B;
      } else {
        float disc = B * B - 4.0 * A * C;
        if (disc >= 0.0) {
          float sq = sqrt(disc);
          float q = -0.5 * (B + (B >= 0.0 ? sq : -sq));
          ts0 = q / A;
          ts1 = (abs(q) > 1e-12) ? (C / q) : -1.0;
        }
      }
    }
    for (int j = 0; j < 2; j++) {
      float t = (j == 0) ? ts0 : ts1;
      if (t > 1e-3 && t < bestT) {
        float uh = u0 + du * t;
        if (uh >= -a && uh <= a) {
          float sl = -2.0 * k * uh;
          float nxL = -sl, nyL = 1.0;
          float nm = inversesqrt(nxL * nxL + nyL * nyL);
          nxL *= nm; nyL *= nm;
          bestT = t;
          hitType = 4;
          hitIdx = i;
          hitN = tVec * nxL + nVec * nyL;
        }
      }
    }
  }

  // 4. Intersect analytic or polar sine-wave circles
  for (int i = 0; i < 64; i++) {
    if (i >= uCircCount) break;
    int base = uCircOff + i * 5;
    vec4 c0 = fetchTex(base);     // cx, cy, r2sq, ior
    vec4 c4 = fetchTex(base + 4); // waveAmp, waveCycles, r0, 0
    vec2 oc = pos - c0.xy;
    if (c4.x > 0.0) {
      float amp = c4.x, cycles = c4.y, r0 = c4.z;
      float rMax = r0 + amp + 0.1;
      float rMin = max(0.5, r0 - amp - 0.1);
      float minT = (30000 + i == lastHit) ? 0.02 : 3e-3;
      float b = dot(oc, dir);
      float dOut = b * b - (dot(oc, oc) - rMax * rMax);
      if (dOut < 0.0) continue;
      float sqOut = sqrt(dOut);
      float tOut0 = -b - sqOut, tOut1 = -b + sqOut;
      if (tOut1 < minT || tOut0 > bestT) continue;
      float dIn = b * b - (dot(oc, oc) - rMin * rMin);
      float arcStep = (PI * 0.28 * rMin) / max(1.0, cycles);
      bool hitC = false;
      for (int segI = 0; segI < 2; segI++) {
        float loI = 0.0, hiI = -1.0;
        if (dIn > 0.0) {
          float sqIn = sqrt(dIn);
          float tIn0 = -b - sqIn, tIn1 = -b + sqIn;
          if (segI == 0) { loI = max(minT, tOut0); hiI = min(bestT, tIn0); }
          else { loI = max(minT, tIn1); hiI = min(bestT, tOut1); }
        } else if (segI == 0) {
          loI = max(minT, tOut0); hiI = min(bestT, tOut1);
        }
        if (loI >= hiI || hitC) continue;
        float span = hiI - loI;
        int steps = int(clamp(ceil(span / max(0.5, arcStep)), 12.0, 192.0));
        float tPrev = loI;
        vec2 pPrev = oc + dir * loI;
        float fPrev = length(pPrev) - (r0 + amp * sin(cycles * atan(pPrev.y, pPrev.x)));
        for (int s = 1; s <= 192; s++) {
          if (s > steps) break;
          float tCur = loI + (span * float(s)) / float(steps);
          vec2 pCur = oc + dir * tCur;
          float fCur = length(pCur) - (r0 + amp * sin(cycles * atan(pCur.y, pCur.x)));
          if ((fPrev <= 0.0 && fCur >= 0.0) || (fPrev >= 0.0 && fCur <= 0.0)) {
            float lo = tPrev, hi = tCur, fLo = fPrev;
            for (int it = 0; it < 8; it++) {
              float mid = 0.5 * (lo + hi);
              vec2 pm = oc + dir * mid;
              float fMid = length(pm) - (r0 + amp * sin(cycles * atan(pm.y, pm.x)));
              if ((fLo <= 0.0 && fMid >= 0.0) || (fLo >= 0.0 && fMid <= 0.0)) hi = mid;
              else { lo = mid; fLo = fMid; }
            }
            float tHit = 0.5 * (lo + hi);
            if (tHit > minT && tHit < bestT) {
              vec2 hp = oc + dir * tHit;
              float th = atan(hp.y, hp.x);
              float cs = cos(th), sn = sin(th);
              float rad = max(0.5, r0 + amp * sin(cycles * th));
              float coef = (amp * cycles * cos(cycles * th)) / rad;
              vec2 g = vec2(cs + coef * sn, sn - coef * cs);
              bestT = tHit;
              hitType = 3;
              hitIdx = i;
              hitN = normalize(g);
              hitC = true;
              break;
            }
          }
          tPrev = tCur;
          fPrev = fCur;
        }
      }
      continue;
    }
    float b = dot(oc, dir);
    float c = dot(oc, oc) - c0.z;
    float disc = b * b - c;
    if (disc < 0.0) continue;
    float sq = sqrt(disc);
    float r = sqrt(c0.z);
    for (int j = 0; j < 2; j++) {
      float t = (j == 0) ? (-b - sq) : (-b + sq);
      if (t > 3e-3 && t < bestT) {
        vec2 hp = pos + dir * t;
        bestT = t;
        hitType = 3;
        hitIdx = i;
        hitN = (hp - c0.xy) / r;
        break;
      }
    }
  }

  // 5. Intersect analytic or sine-wave lenses (convex / concave / bi / plano + rim caps)
  for (int i = 0; i < 64; i++) {
    if (i >= uLensCount) break;
    int base = uLensOff + i * 7;
    vec4 d0 = fetchTex(base);     // cx, cy, cos, sin
    vec4 d1 = fetchTex(base + 1); // a, R, frontCx, backCx
    vec4 d2 = fetchTex(base + 2); // flags, frontX, backX, rimX
    vec4 d3 = fetchTex(base + 3); // frontRimX, ior, d1, r2
    vec4 d6 = fetchTex(base + 6); // waveAmp, waveOmega, 0, 0

    vec2 dp = pos - d0.xy;
    float cs = d0.z, sn = d0.w;
    vec2 lo = vec2(dp.x * cs + dp.y * sn, -dp.x * sn + dp.y * cs);
    vec2 ld = vec2(dir.x * cs + dir.y * sn, -dir.x * sn + dir.y * cs);
    float a = d1.x;
    float R = d1.y;
    int flags = int(d2.x + 0.5);
    bool isFlat = (flags & 1) != 0;
    bool isConvex = (flags & 2) != 0;
    bool isPlano = (flags & 4) != 0;

    if (d6.x > 0.0) {
      float amp = d6.x, omega = d6.y;
      float minT = (40000 + i == lastHit) ? 0.02 : 3e-3;
      float xMin = isFlat ? d2.y : (isConvex ? (d1.z - R) : -d3.x);
      float xMax = isFlat ? d2.z : (isConvex ? (isPlano ? 0.0 : d1.w + R) : (isPlano ? d2.z : d2.w));
      float tLo, tHi;
      if (!clipRayAABB(lo, ld, vec2(xMin - amp - 0.1, -a), vec2(xMax + amp + 0.1, a), tLo, tHi)) continue;
      tLo = max(minT, tLo);
      tHi = min(bestT, tHi);
      if (tLo < tHi) {
        float span = tHi - tLo;
        float phaseStep = abs(ld.y) > 1e-5 ? (PI * 0.32) / (omega * abs(ld.y)) : span;
        float dt = min(phaseStep, span / 10.0);
        int steps = int(clamp(ceil(span / max(1e-3, dt)), 10.0, 256.0));
        for (int sf = 0; sf < 2; sf++) {
          bool isFront = (sf == 0);
          float tPrev = tLo;
          float fx0, sl0;
          lensFaceXSlope(d1, d2, d6, isFront, clamp(lo.y + ld.y * tLo, -a, a), fx0, sl0);
          float fPrev = (lo.x + ld.x * tLo) - fx0;
          for (int s = 1; s <= 256; s++) {
            if (s > steps) break;
            float tCur = tLo + (span * float(s)) / float(steps);
            float fxc, slc;
            lensFaceXSlope(d1, d2, d6, isFront, clamp(lo.y + ld.y * tCur, -a, a), fxc, slc);
            float fCur = (lo.x + ld.x * tCur) - fxc;
            if ((fPrev <= 0.0 && fCur >= 0.0) || (fPrev >= 0.0 && fCur <= 0.0)) {
              float loT = tPrev, hiT = tCur, fLo = fPrev;
              for (int it = 0; it < 8; it++) {
                float mid = 0.5 * (loT + hiT);
                float fxm, slm;
                lensFaceXSlope(d1, d2, d6, isFront, clamp(lo.y + ld.y * mid, -a, a), fxm, slm);
                float fMid = (lo.x + ld.x * mid) - fxm;
                if ((fLo <= 0.0 && fMid >= 0.0) || (fLo >= 0.0 && fMid <= 0.0)) hiT = mid;
                else { loT = mid; fLo = fMid; }
              }
              float tHit = 0.5 * (loT + hiT);
              float hy = lo.y + ld.y * tHit;
              if (tHit > minT && tHit < bestT && abs(hy) <= a + 1e-3) {
                float fxh, dxdy;
                lensFaceXSlope(d1, d2, d6, isFront, clamp(hy, -a, a), fxh, dxdy);
                vec2 ln = normalize(isFront ? vec2(-1.0, dxdy) : vec2(1.0, -dxdy));
                bestT = tHit;
                hitType = 2;
                hitIdx = i;
                hitN = vec2(ln.x * cs - ln.y * sn, ln.x * sn + ln.y * cs);
                break;
              }
            }
            tPrev = tCur;
            fPrev = fCur;
          }
        }
      }
      if (!isConvex && !isFlat && abs(ld.y) > 1e-8) {
        float minXC = -d3.x;
        float maxXC = isPlano ? d2.z : d2.w;
        for (int sgn = -1; sgn <= 1; sgn += 2) {
          float t = (float(sgn) * a - lo.y) / ld.y;
          if (t > minT && t < bestT) {
            float hx = lo.x + ld.x * t;
            if (hx >= minXC - 1e-3 && hx <= maxXC + 1e-3) {
              bestT = t;
              hitType = 2;
              hitIdx = i;
              vec2 ln = vec2(0.0, float(sgn));
              hitN = vec2(ln.x * cs - ln.y * sn, ln.x * sn + ln.y * cs);
            }
          }
        }
      }
      continue;
    }

    if (isFlat) {
      if (abs(ld.x) > 1e-8) {
        for (int j = 0; j < 2; j++) {
          float px = (j == 0) ? d2.y : d2.z;
          float t = (px - lo.x) / ld.x;
          if (t > 3e-3 && t < bestT) {
            float hy = lo.y + ld.y * t;
            if (abs(hy) <= a) {
              bestT = t;
              hitType = 2;
              hitIdx = i;
              vec2 ln = vec2(j == 0 ? -1.0 : 1.0, 0.0);
              hitN = vec2(ln.x * cs - ln.y * sn, ln.x * sn + ln.y * cs);
            }
          }
        }
      }
      continue;
    }

    float R2 = R * R;
    // Front & back curved surfaces
    for (int f = 0; f < 2; f++) {
      if (f == 1 && isPlano) continue;
      float scx = (f == 0) ? d1.z : d1.w;
      float ocx = lo.x - scx;
      float b = ocx * ld.x + lo.y * ld.y;
      float c = ocx * ocx + lo.y * lo.y - R2;
      float disc = b * b - c;
      if (disc < 0.0) continue;
      float sq = sqrt(disc);
      for (int j = 0; j < 2; j++) {
        float t = (j == 0) ? (-b - sq) : (-b + sq);
        if (t <= 3e-3 || t >= bestT) continue;
        float hx = lo.x + ld.x * t;
        float hy = lo.y + ld.y * t;
        if (abs(hy) > a) continue;
        if (isConvex) {
          if (f == 0 && hx > 1e-3) continue;
          if (f == 1 && hx < -1e-3) continue;
        } else {
          float rLim = (f == 0) ? -d3.x : d2.w;
          if (f == 0 && hx < rLim - 1e-3) continue;
          if (f == 1 && hx > rLim + 1e-3) continue;
        }
        vec2 ln = vec2((hx - scx) / R, hy / R);
        if (!isConvex) ln = -ln;
        bestT = t;
        hitType = 2;
        hitIdx = i;
        hitN = vec2(ln.x * cs - ln.y * sn, ln.x * sn + ln.y * cs);
      }
    }

    // Plano flat face (x = 0 for convex, x = backX for concave)
    if (isPlano && abs(ld.x) > 1e-8) {
      float fx = isConvex ? 0.0 : d2.z;
      float t = (fx - lo.x) / ld.x;
      if (t > 3e-3 && t < bestT) {
        float hy = lo.y + ld.y * t;
        if (abs(hy) <= a) {
          bestT = t;
          hitType = 2;
          hitIdx = i;
          vec2 ln = vec2(1.0, 0.0);
          hitN = vec2(ln.x * cs - ln.y * sn, ln.x * sn + ln.y * cs);
        }
      }
    }

    // Concave thick lens rim edge caps (y = +-a)
    if (!isConvex && abs(ld.y) > 1e-8) {
      float minX = -d3.x;
      float maxX = isPlano ? d2.z : d2.w;
      for (int sgn = -1; sgn <= 1; sgn += 2) {
        float ey = float(sgn) * a;
        float t = (ey - lo.y) / ld.y;
        if (t > 3e-3 && t < bestT) {
          float hx = lo.x + ld.x * t;
          if (hx >= minX - 1e-3 && hx <= maxX + 1e-3) {
            bestT = t;
            hitType = 2;
            hitIdx = i;
            vec2 ln = vec2(0.0, float(sgn));
            hitN = vec2(ln.x * cs - ln.y * sn, ln.x * sn + ln.y * cs);
          }
        }
      }
    }
  }

  if (hitType == 0 || bestT > 1e19 || !(bestT >= 0.0)) {
    vS0 = vec4(pos, dir); vS1 = vec4(0.0, 0.0, 0.0, lambda); vS2 = vec4(medium, float(insideType), float(insideIdx), -1.0);
    vSegA = vec4(0.0); vSegC = vec4(0.0); vSegE = vec4(0.0);
    return;
  }

  vec2 nextPos = pos + dir * bestT;
  // Beer-Lambert volumetric absorption continuously along the ray segment inside tinted glass
  vec3 extDist = vec3(0.0);
  if (insideType == 1 && insideIdx >= 0 && insideIdx < uLensCount) {
    extDist = fetchTex(uLensOff + insideIdx * 7 + 5).xyz * bestT;
  } else if (insideType == 2 && insideIdx >= 0 && insideIdx < uCircCount) {
    extDist = fetchTex(uCircOff + insideIdx * 5 + 3).xyz * bestT;
  } else if (insideType == 3 && insideIdx >= 0 && insideIdx < uPrismCount) {
    extDist = fetchTex(uPrismOff + insideIdx).xyz * bestT;
  }
  extDist = clamp(extDist, vec3(0.0), vec3(40.0));
  vec3 safeCol = vec3(
    (col.r == col.r) ? clamp(col.r, 0.0, 64.0) : 0.0,
    (col.g == col.g) ? clamp(col.g, 0.0, 64.0) : 0.0,
    (col.b == col.b) ? clamp(col.b, 0.0, 64.0) : 0.0
  );
  vSegA = vec4(pos, nextPos);
  vSegC = vec4(safeCol, 1.0);
  vSegE = vec4(extDist, 0.0);
  col = safeCol * exp(-extDist);

  // Extract material properties for the hit primitive
  float d1 = 0.0, r2 = 0.0, t3 = 0.0, baseIor = 1.0;
  vec3 matCol = vec3(1.0);
  int segFlags = 0;
  float gratingLines = 600.0;
  int prismBodyId = -1;
  int nextLastHit = -1;

  if (hitType == 1) {
    int base = uSegOff + hitIdx * 6;
    vec4 s1 = fetchTex(base + 1); // xn, yn, ior, flags
    vec4 s2 = fetchTex(base + 2); // d1, r2, t3, gratingLines
    vec4 s3 = fetchTex(base + 3); // cr, cg, cb, bodyId
    baseIor = s1.z;
    segFlags = int(floor(s1.w + 0.5));
    if ((segFlags & 16) != 0) {
      vec4 s4 = fetchTex(base + 4); // nx0, ny0, nx1, ny1
      vec2 sn = mix(s4.xy, s4.zw, bestU);
      float sl = length(sn);
      if (sl > 1e-5) hitN = sn / sl;
    }
    d1 = s2.x; r2 = s2.y; t3 = s2.z; gratingLines = s2.w;
    matCol = s3.xyz;
    prismBodyId = int(floor(s3.w + 0.5));
    nextLastHit = hitIdx;
    if ((segFlags & 1) != 0) {
      // Absorbing world boundary
      vS0 = vec4(nextPos, dir); vS1 = vec4(0.0, 0.0, 0.0, lambda); vS2 = vec4(medium, 0.0, -1.0, -1.0);
      return;
    }
  } else if (hitType == 5) {
    int base = uBezOff + hitIdx * 6;
    vec4 b2 = fetchTex(base + 2); // ior, d1, r2, t3
    vec4 b3 = fetchTex(base + 3); // cr, cg, cb, bodyId
    baseIor = b2.x; d1 = b2.y; r2 = b2.z; t3 = b2.w;
    matCol = b3.xyz;
    prismBodyId = int(floor(b3.w + 0.5));
    if (prismBodyId >= 0) segFlags = 8;
    nextLastHit = 20000 + hitIdx;
  } else if (hitType == 4) {
    int base = uParaOff + hitIdx * 5;
    vec4 p2 = fetchTex(base + 2); // k, ior, d1, r2
    vec4 p3 = fetchTex(base + 3); // t3, cr, cg, cb
    baseIor = p2.y; d1 = p2.z; r2 = p2.w; t3 = p3.x; matCol = p3.yzw;
    nextLastHit = 10000 + hitIdx;
  } else if (hitType == 3) {
    int base = uCircOff + hitIdx * 5;
    vec4 c0 = fetchTex(base);
    vec4 c1 = fetchTex(base + 1); // d1, r2, t3, 0
    vec4 c2 = fetchTex(base + 2); // cr, cg, cb, 0
    baseIor = c0.w; d1 = c1.x; r2 = c1.y; t3 = c1.z; matCol = c2.xyz;
    nextLastHit = 30000 + hitIdx;
  } else if (hitType == 2) {
    int base = uLensOff + hitIdx * 7;
    vec4 l3 = fetchTex(base + 3); // frontRimX, ior, d1, r2
    vec4 l4 = fetchTex(base + 4); // t3, cr, cg, cb
    baseIor = l3.y; d1 = l3.z; r2 = l3.w; t3 = l4.x; matCol = l4.yzw;
    nextLastHit = 40000 + hitIdx;
  }

  // Diffraction grating interaction
  if (hitType == 1 && (segFlags & 2) != 0) {
    float m = sampleGratingOrder(rand01(rng));
    float dSpacing = 1e6 / max(50.0, gratingLines);
    vec2 n = hitN;
    if (dot(dir, n) > 0.0) n = -n;
    vec2 tVec = vec2(-n.y, n.x);
    float sinI = dot(dir, tVec);
    float sinT = sinI + (m * lambda) / dSpacing;
    if (abs(sinT) > 0.99) {
      col = vec3(0.0);
    } else {
      float cosT = sqrt(max(0.0, 1.0 - sinT * sinT));
      float gSign = (t3 > r2) ? -1.0 : 1.0;
      dir = normalize(tVec * sinT + gSign * n * cosT);
      col *= matCol;
    }
    vS0 = vec4(nextPos + dir * 0.002, dir);
    vS1 = vec4(col, lambda);
    vS2 = vec4(medium, float(insideType), float(insideIdx), float(nextLastHit));
    return;
  }

  float dotDN = dot(dir, hitN);
  vec2 n = (dotDN > 0.0) ? -hitN : hitN;
  float dotN = dot(dir, n);
  float cosI = clamp(-dotN, 0.0, 1.0);

  float rr = rand01(rng);
  bool entering = dotDN < 0.0;
  float targetN = baseIor + bandOff;

  if (rr < d1) {
    // Diffuse Lambertian reflection
    float a = acos(clamp(1.0 - 2.0 * rand01(rng), -1.0, 1.0)) - PI * 0.5;
    float s = sin(a), c = cos(a);
    dir = normalize(vec2(n.x * c - n.y * s, n.x * s + n.y * c));
    col *= matCol;
  } else if (rr < r2) {
    // Specular mirror reflection
    dir = normalize(dir - 2.0 * dotN * n);
    col *= matCol;
  } else if (rr < t3) {
    // Refraction with Schlick Fresnel & TIR
    float n1 = medium;
    float n2;
    if (hitType == 2) n2 = (insideType == 1 && insideIdx == hitIdx) ? bgN : targetN;
    else if (hitType == 3) n2 = (insideType == 2 && insideIdx == hitIdx) ? bgN : targetN;
    else if ((hitType == 1 || hitType == 5) && (segFlags & 8) != 0) n2 = (insideType == 3 && insideIdx == prismBodyId) ? bgN : targetN;
    else n2 = entering ? targetN : bgN;

    float fres = (uUseFresnel == 1) ? schlickFresnel(cosI, max(0.5, n1), max(0.5, n2)) : 0.0;
    if (uUseFresnel == 1 && rand01(rng) < fres) {
      dir = normalize(dir - 2.0 * dotN * n);
    } else {
      float eta = max(0.5, n1) / max(0.5, n2);
      float sin2T = eta * eta * (1.0 - cosI * cosI);
      if (sin2T > 1.0) {
        dir = normalize(dir - 2.0 * dotN * n);
      } else {
        float cosT = sqrt(1.0 - sin2T);
        dir = normalize(eta * dir + (eta * cosI - cosT) * n);
        medium = n2;
        if (hitType == 2) {
          if (insideType == 1 && insideIdx == hitIdx) { insideType = 0; insideIdx = -1; }
          else { insideType = 1; insideIdx = hitIdx; }
        } else if (hitType == 3) {
          if (insideType == 2 && insideIdx == hitIdx) { insideType = 0; insideIdx = -1; }
          else { insideType = 2; insideIdx = hitIdx; }
        } else if ((hitType == 1 || hitType == 5) && (segFlags & 8) != 0) {
          if (insideType == 3 && insideIdx == prismBodyId) { insideType = 0; insideIdx = -1; }
          else { insideType = 3; insideIdx = prismBodyId; }
        } else {
          col *= matCol;
        }
      }
    }
  } else {
    // Absorbed
    col = vec3(0.0);
  }

  float nudge = (hitType == 1 || hitType == 4 || hitType == 5) ? 0.001 : 0.002;
  vS0 = vec4(nextPos + dir * nudge, dir);
  vS1 = vec4(col, lambda);
  vS2 = vec4(medium, float(insideType), float(insideIdx), float(nextLastHit));
}
`;

const TRACE_FS = `#version 300 es
precision highp float;
void main() { discard; }
`;

const LINE_VS = `#version 300 es
precision highp float;
layout(location = 0) in vec4 aSegA; // p0.xy, p1.xy
layout(location = 1) in vec4 aSegC; // rgb.xyz, valid
layout(location = 2) in vec4 aSegE; // optical depth ext.xyz * bestT

uniform vec2 uWorldCenter;
uniform float uZoom;
uniform vec2 uRotCS;
uniform vec2 uRes;
uniform float uEnergyScale;

flat out vec3 vCol0;
flat out vec3 vExtDist;
out float vSegT;

vec2 worldToScreenPos(vec2 wp, vec2 halfRes) {
  vec2 d = (wp - uWorldCenter) * uZoom;
  return halfRes + vec2(d.x * uRotCS.x - d.y * uRotCS.y, d.x * uRotCS.y + d.y * uRotCS.x);
}

void main() {
  if (aSegC.w < 0.5) {
    gl_Position = vec4(2.0, 2.0, 0.0, 1.0);
    vCol0 = vec3(0.0);
    vExtDist = vec3(0.0);
    vSegT = 0.0;
    return;
  }
  vec2 halfRes = uRes * 0.5;
  vec2 p0s = worldToScreenPos(aSegA.xy, halfRes);
  vec2 p1s = worldToScreenPos(aSegA.zw, halfRes);
  vec2 sp = (gl_VertexID == 0) ? p0s : p1s;
  vec2 ndc = (sp / uRes) * 2.0 - 1.0;
  ndc.y = -ndc.y;
  gl_Position = vec4(ndc, 0.0, 1.0);
  // Hardware gl.LINES steps along the major axis in screen space, hitting
  // max(|dx|,|dy|)/length(d) pixels per unit ray length (0.707x at 45° diagonals).
  // Computing on the rotated screen delta keeps point lights & beams isotropic at any angle.
  vec2 d = p1s - p0s;
  float major = max(abs(d.x), abs(d.y));
  float angleComp = (major > 1e-4 && major < 1e12) ? min(1.5, length(d) / major) : 1.0;
  vec3 rawCol = aSegC.rgb * uEnergyScale * angleComp;
  vCol0 = vec3(
    (rawCol.r == rawCol.r) ? clamp(rawCol.r, 0.0, 60000.0) : 0.0,
    (rawCol.g == rawCol.g) ? clamp(rawCol.g, 0.0, 60000.0) : 0.0,
    (rawCol.b == rawCol.b) ? clamp(rawCol.b, 0.0, 60000.0) : 0.0
  );
  vExtDist = clamp(aSegE.xyz, vec3(0.0), vec3(40.0));
  vSegT = (gl_VertexID == 0) ? 0.0 : 1.0;
}
`;

const LINE_FS = `#version 300 es
precision highp float;
flat in vec3 vCol0;
flat in vec3 vExtDist;
in float vSegT;
out vec4 outCol;
void main() {
  // Fast bypass avoids 3 transcendental exp() ops per pixel for clear glass / air rays
  vec3 c = (vExtDist.x + vExtDist.y + vExtDist.z > 0.0)
    ? vCol0 * exp(-max(vExtDist, vec3(0.0)) * clamp(vSegT, 0.0, 1.0))
    : vCol0;
  outCol = vec4(
    (c.r == c.r) ? clamp(c.r, 0.0, 60000.0) : 0.0,
    (c.g == c.g) ? clamp(c.g, 0.0, 60000.0) : 0.0,
    (c.b == c.b) ? clamp(c.b, 0.0, 60000.0) : 0.0,
    1.0
  );
}
`;

const FULLSCREEN_VS = `#version 300 es
out vec2 vUv;
void main() {
  vec2 pos = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  vUv = pos;
  gl_Position = vec4(pos * 2.0 - 1.0, 0.0, 1.0);
}
`;

const BRIGHT_FS = `#version 300 es
precision highp float;
uniform sampler2D uAccum;
uniform float uScale;
uniform float uBlend;
uniform float uKernelScale;
uniform vec2 uTexSize;
in vec2 vUv;
out vec4 outCol;

vec3 sampleHdr(vec2 uv) {
  ivec2 maxP = ivec2(uTexSize) - 1;
  ivec2 p = clamp(ivec2(uv * uTexSize), ivec2(0), maxP);
  vec3 sharp = texelFetch(uAccum, p, 0).rgb;
  if (uBlend <= 0.005) return sharp * uScale;
  if (uKernelScale <= 1.01) {
    // 3x3 binomial pre-blur (9 taps instead of 25; feeds half-res separable Gaussian blur)
    const float w[3] = float[3](1.0, 2.0, 1.0);
    vec3 sum = vec3(0.0);
    for (int dy = -1; dy <= 1; dy++) {
      float wy = w[dy + 1];
      int yy = clamp(p.y + dy, 0, maxP.y);
      for (int dx = -1; dx <= 1; dx++) {
        int xx = clamp(p.x + dx, 0, maxP.x);
        sum += texelFetch(uAccum, ivec2(xx, yy), 0).rgb * (wy * w[dx + 1]);
      }
    }
    return mix(sharp, sum * (1.0 / 16.0), clamp(uBlend, 0.0, 1.0)) * uScale;
  }
  // Supersampled export: continuous Gaussian scaled to match live sigma=1.0px footprint
  float sigma = uKernelScale;
  float inv2S2 = 0.5 / (sigma * sigma);
  int rad = min(8, int(ceil(2.0 * sigma)));
  vec3 sum = vec3(0.0);
  float wSum = 0.0;
  for (int dy = -8; dy <= 8; dy++) {
    if (abs(dy) > rad) continue;
    float wy = exp(-float(dy * dy) * inv2S2);
    int yy = clamp(p.y + dy, 0, maxP.y);
    for (int dx = -8; dx <= 8; dx++) {
      if (abs(dx) > rad) continue;
      float wxy = wy * exp(-float(dx * dx) * inv2S2);
      int xx = clamp(p.x + dx, 0, maxP.x);
      sum += texelFetch(uAccum, ivec2(xx, yy), 0).rgb * wxy;
      wSum += wxy;
    }
  }
  return mix(sharp, sum / max(wSum, 1e-6), clamp(uBlend, 0.0, 1.0)) * uScale;
}

vec3 sanitizeHdr(vec3 c) {
  float r = (c.r == c.r) ? clamp(c.r, 0.0, 60000.0) : 0.0;
  float g = (c.g == c.g) ? clamp(c.g, 0.0, 60000.0) : 0.0;
  float b = (c.b == c.b) ? clamp(c.b, 0.0, 60000.0) : 0.0;
  return vec3(r, g, b);
}

void main() {
  vec3 c = sanitizeHdr(sampleHdr(vUv));
  float lum = max(c.r, max(c.g, c.b));
  if (lum > 0.35) {
    float boost = min(4.0, lum - 0.35) / lum;
    outCol = vec4(c * boost, 1.0);
  } else {
    outCol = vec4(0.0, 0.0, 0.0, 1.0);
  }
}
`;

const BLUR_FS = `#version 300 es
precision highp float;
uniform sampler2D uSrc;
uniform vec2 uDir;
in vec2 vUv;
out vec4 outCol;

vec3 sanitizeBlur(vec3 c) {
  return vec3(
    (c.r == c.r) ? clamp(c.r, 0.0, 60000.0) : 0.0,
    (c.g == c.g) ? clamp(c.g, 0.0, 60000.0) : 0.0,
    (c.b == c.b) ? clamp(c.b, 0.0, 60000.0) : 0.0
  );
}

void main() {
  vec3 sum = sanitizeBlur(texture(uSrc, vUv).rgb) * 0.227027;
  sum += sanitizeBlur(texture(uSrc, vUv + uDir * 1.384615).rgb) * 0.316216;
  sum += sanitizeBlur(texture(uSrc, vUv - uDir * 1.384615).rgb) * 0.316216;
  sum += sanitizeBlur(texture(uSrc, vUv + uDir * 3.230769).rgb) * 0.070270;
  sum += sanitizeBlur(texture(uSrc, vUv - uDir * 3.230769).rgb) * 0.070270;
  outCol = vec4(sanitizeBlur(sum), 1.0);
}
`;

const COMPOSITE_FS = `#version 300 es
precision highp float;
uniform sampler2D uAccum;
uniform sampler2D uBloom;
uniform float uScale;
uniform float uBloomStrength;
uniform float uInvGamma;
uniform int uToneMap; // 0=linear, 1=reinhard, 2=aces
uniform float uBlend;
uniform float uKernelScale;
uniform int uFlipY;
uniform int uInvert;
uniform vec2 uTexSize;
in vec2 vUv;
out vec4 outCol;

vec3 sampleHdr(vec2 uv) {
  ivec2 maxP = ivec2(uTexSize) - 1;
  ivec2 p = clamp(ivec2(uv * uTexSize), ivec2(0), maxP);
  vec3 sharp = texelFetch(uAccum, p, 0).rgb;
  if (uBlend <= 0.005) return sharp * uScale;
  if (uKernelScale <= 1.01) {
    // 13-tap isotropic Gaussian (98.4% of 5x5 binomial mass; ~1.92x fewer fetches)
    int xm1 = max(0, p.x - 1), xp1 = min(maxP.x, p.x + 1);
    int xm2 = max(0, p.x - 2), xp2 = min(maxP.x, p.x + 2);
    int ym1 = max(0, p.y - 1), yp1 = min(maxP.y, p.y + 1);
    int ym2 = max(0, p.y - 2), yp2 = min(maxP.y, p.y + 2);
    vec3 sum = sharp * 36.0;
    sum += (
      texelFetch(uAccum, ivec2(xm1, p.y), 0).rgb +
      texelFetch(uAccum, ivec2(xp1, p.y), 0).rgb +
      texelFetch(uAccum, ivec2(p.x, ym1), 0).rgb +
      texelFetch(uAccum, ivec2(p.x, yp1), 0).rgb
    ) * 24.0;
    sum += (
      texelFetch(uAccum, ivec2(xm1, ym1), 0).rgb +
      texelFetch(uAccum, ivec2(xp1, ym1), 0).rgb +
      texelFetch(uAccum, ivec2(xm1, yp1), 0).rgb +
      texelFetch(uAccum, ivec2(xp1, yp1), 0).rgb
    ) * 16.0;
    sum += (
      texelFetch(uAccum, ivec2(xm2, p.y), 0).rgb +
      texelFetch(uAccum, ivec2(xp2, p.y), 0).rgb +
      texelFetch(uAccum, ivec2(p.x, ym2), 0).rgb +
      texelFetch(uAccum, ivec2(p.x, yp2), 0).rgb
    ) * 6.0;
    return mix(sharp, sum * (1.0 / 220.0), clamp(uBlend, 0.0, 1.0)) * uScale;
  }
  // Supersampled export: continuous Gaussian scaled to match live sigma=1.0px footprint
  float sigma = uKernelScale;
  float inv2S2 = 0.5 / (sigma * sigma);
  int rad = min(8, int(ceil(2.0 * sigma)));
  vec3 sum = vec3(0.0);
  float wSum = 0.0;
  for (int dy = -8; dy <= 8; dy++) {
    if (abs(dy) > rad) continue;
    float wy = exp(-float(dy * dy) * inv2S2);
    int yy = clamp(p.y + dy, 0, maxP.y);
    for (int dx = -8; dx <= 8; dx++) {
      if (abs(dx) > rad) continue;
      float wxy = wy * exp(-float(dx * dx) * inv2S2);
      int xx = clamp(p.x + dx, 0, maxP.x);
      sum += texelFetch(uAccum, ivec2(xx, yy), 0).rgb * wxy;
      wSum += wxy;
    }
  }
  return mix(sharp, sum / max(wSum, 1e-6), clamp(uBlend, 0.0, 1.0)) * uScale;
}

vec3 toneMap(vec3 x) {
  x = max(x, vec3(0.0));
  if (uToneMap == 2) {
    return clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), 0.0, 1.0);
  }
  if (uToneMap == 1) {
    return x / (1.0 + x);
  }
  return clamp(x, 0.0, 1.0);
}

vec3 sanitizeHdr(vec3 c) {
  float r = (c.r == c.r) ? clamp(c.r, 0.0, 60000.0) : 0.0;
  float g = (c.g == c.g) ? clamp(c.g, 0.0, 60000.0) : 0.0;
  float b = (c.b == c.b) ? clamp(c.b, 0.0, 60000.0) : 0.0;
  return vec3(r, g, b);
}

void main() {
  vec2 uv = uFlipY == 1 ? vec2(vUv.x, 1.0 - vUv.y) : vUv;
  vec3 c = sanitizeHdr(sampleHdr(uv));
  if (uBloomStrength > 0.005) {
    c += sanitizeHdr(texture(uBloom, uv).rgb) * uBloomStrength;
  }
  c = toneMap(c);
  if (abs(uInvGamma - 1.0) > 0.02) {
    c = pow(max(c, vec3(0.0)), vec3(uInvGamma));
  }
  if (uInvert != 0) {
    c = vec3(1.0) - c;
  }
  outCol = vec4(c, 1.0);
}
`;

function compileShader(gl, type, src) {
  const s = gl.createShader(type);
  gl.shaderSource(s, src);
  gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
    const info = gl.getShaderInfoLog(s);
    gl.deleteShader(s);
    throw new Error('Shader compile failed: ' + info);
  }
  return s;
}

function linkProgram(gl, vsSrc, fsSrc, varyings = null, mode = gl.INTERLEAVED_ATTRIBS) {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vsSrc);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fsSrc);
  const p = gl.createProgram();
  gl.attachShader(p, vs);
  gl.attachShader(p, fs);
  if (varyings) gl.transformFeedbackVaryings(p, varyings, mode);
  gl.linkProgram(p);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
    const info = gl.getProgramInfoLog(p);
    gl.deleteProgram(p);
    throw new Error('Program link failed: ' + info);
  }
  return p;
}

export class PhotonGPURenderer {
  constructor(canvas) {
    this.canvas = canvas;
    this.width = 0;
    this.height = 0;
    this.mode = 'cpu-2d'; // 'gpu-trace' | 'gpu-post' | 'cpu-2d'
    this.gl = null;
    this.ctx2d = null;
    this.imageData = null;

    this.accumFmt = null;
    this.accumType = null;
    this.energyScale = 1.0;

    this.rayCap = 0;
    this.frameSeed = 1;
    this.raysTraced = 0;
    this.currentZoom = 1;
    this.sceneMeta = null;
    this.checkedFirstDraw = false;
    this.onFallback = null;
    this.contextLost = false;
    this.onContextLost = null;
    this.onContextRestored = null;

    this.canvas.addEventListener('webglcontextlost', (e) => {
      e.preventDefault();
      this.contextLost = true;
      if (typeof this.onContextLost === 'function') this.onContextLost();
    });
    this.canvas.addEventListener('webglcontextrestored', () => {
      this.contextLost = false;
      this.rayCap = 0;
      this.checkedFirstDraw = false;
      this.init();
      if (this.width > 0 && this.height > 0) this.resize(this.width, this.height);
      if (typeof this.onContextRestored === 'function') this.onContextRestored();
    });

    this.init();
  }

  init() {
    let gl = null;
    try {
      gl = this.canvas.getContext('webgl2', {
        preserveDrawingBuffer: true,
        antialias: false,
        alpha: false,
        powerPreference: 'high-performance',
      });
    } catch {
      gl = null;
    }

    if (!gl) {
      this.ctx2d = this.canvas.getContext('2d');
      this.mode = 'cpu-2d';
      return;
    }

    this.gl = gl;

    // Detect HDR render-target capability for float/half-float additive accumulation
    const extFloat = gl.getExtension('EXT_color_buffer_float');
    const extFloatBlend = gl.getExtension('EXT_float_blend');
    const extHalf = gl.getExtension('EXT_color_buffer_half_float');

    // Bloom always uses RGBA16F (linearly filterable in WebGL2 core when renderable)
    this.canRenderHDR = !!(extFloat || extHalf);
    if (extFloat && extFloatBlend) {
      this.accumFmt = gl.RGBA32F;
      this.accumType = gl.FLOAT;
      this.energyScale = 1.0;
    } else if (extFloat || extHalf) {
      this.accumFmt = gl.RGBA16F;
      this.accumType = gl.HALF_FLOAT;
      this.energyScale = RAY_ENERGY_SCALE_16F;
    } else {
      this.canRenderHDR = false;
    }

    try {
      this.brightProg = linkProgram(gl, FULLSCREEN_VS, BRIGHT_FS);
      this.blurProg = linkProgram(gl, FULLSCREEN_VS, BLUR_FS);
      this.compProg = linkProgram(gl, FULLSCREEN_VS, COMPOSITE_FS);

      this.uBright = {
        accum: gl.getUniformLocation(this.brightProg, 'uAccum'),
        scale: gl.getUniformLocation(this.brightProg, 'uScale'),
        blend: gl.getUniformLocation(this.brightProg, 'uBlend'),
        kernelScale: gl.getUniformLocation(this.brightProg, 'uKernelScale'),
        texSize: gl.getUniformLocation(this.brightProg, 'uTexSize'),
      };
      this.uBlur = {
        src: gl.getUniformLocation(this.blurProg, 'uSrc'),
        dir: gl.getUniformLocation(this.blurProg, 'uDir'),
      };
      this.uComp = {
        accum: gl.getUniformLocation(this.compProg, 'uAccum'),
        bloom: gl.getUniformLocation(this.compProg, 'uBloom'),
        scale: gl.getUniformLocation(this.compProg, 'uScale'),
        bloomStrength: gl.getUniformLocation(this.compProg, 'uBloomStrength'),
        invGamma: gl.getUniformLocation(this.compProg, 'uInvGamma'),
        toneMap: gl.getUniformLocation(this.compProg, 'uToneMap'),
        blend: gl.getUniformLocation(this.compProg, 'uBlend'),
        kernelScale: gl.getUniformLocation(this.compProg, 'uKernelScale'),
        flipY: gl.getUniformLocation(this.compProg, 'uFlipY'),
        invert: gl.getUniformLocation(this.compProg, 'uInvert'),
        texSize: gl.getUniformLocation(this.compProg, 'uTexSize'),
      };

      this.emptyVao = gl.createVertexArray();
      this.accumTex = gl.createTexture();
      this.accumFbo = gl.createFramebuffer();
      this.bloomTexA = gl.createTexture();
      this.bloomFboA = gl.createFramebuffer();
      this.bloomTexB = gl.createTexture();
      this.bloomFboB = gl.createFramebuffer();
      this.dataTex = gl.createTexture();
      this._lastDataTexH = 0;
      this.dataTexW = 256;

      if (this.canRenderHDR) {
        try {
          this.traceProg = linkProgram(
            gl,
            TRACE_VS,
            TRACE_FS,
            ['vS0', 'vS1', 'vS2', 'vSegA', 'vSegC', 'vSegE'],
            gl.INTERLEAVED_ATTRIBS
          );
          this.lineProg = linkProgram(gl, LINE_VS, LINE_FS);

          this.uTrace = {
            data: gl.getUniformLocation(this.traceProg, 'uData'),
            segOff: gl.getUniformLocation(this.traceProg, 'uSegOff'),
            segCount: gl.getUniformLocation(this.traceProg, 'uSegCount'),
            lensOff: gl.getUniformLocation(this.traceProg, 'uLensOff'),
            lensCount: gl.getUniformLocation(this.traceProg, 'uLensCount'),
            circOff: gl.getUniformLocation(this.traceProg, 'uCircOff'),
            circCount: gl.getUniformLocation(this.traceProg, 'uCircCount'),
            paraOff: gl.getUniformLocation(this.traceProg, 'uParaOff'),
            paraCount: gl.getUniformLocation(this.traceProg, 'uParaCount'),
            bezOff: gl.getUniformLocation(this.traceProg, 'uBezOff'),
            bezCount: gl.getUniformLocation(this.traceProg, 'uBezCount'),
            lightOff: gl.getUniformLocation(this.traceProg, 'uLightOff'),
            lightCount: gl.getUniformLocation(this.traceProg, 'uLightCount'),
            prismOff: gl.getUniformLocation(this.traceProg, 'uPrismOff'),
            prismCount: gl.getUniformLocation(this.traceProg, 'uPrismCount'),
            totalWeight: gl.getUniformLocation(this.traceProg, 'uTotalWeight'),
            bounce: gl.getUniformLocation(this.traceProg, 'uBounce'),
            frameSeed: gl.getUniformLocation(this.traceProg, 'uFrameSeed'),
            colorSplit: gl.getUniformLocation(this.traceProg, 'uColorSplit'),
            useFresnel: gl.getUniformLocation(this.traceProg, 'uUseFresnel'),
            dispersionStrength: gl.getUniformLocation(this.traceProg, 'uDispersionStrength'),
            bgIor: gl.getUniformLocation(this.traceProg, 'uBgIor'),
            bgDispersion: gl.getUniformLocation(this.traceProg, 'uBgDispersion'),
            specNorm: gl.getUniformLocation(this.traceProg, 'uSpecNorm'),
            texW: gl.getUniformLocation(this.traceProg, 'uTexW'),
          };
          this.uLine = {
            worldCenter: gl.getUniformLocation(this.lineProg, 'uWorldCenter'),
            zoom: gl.getUniformLocation(this.lineProg, 'uZoom'),
            rotCS: gl.getUniformLocation(this.lineProg, 'uRotCS'),
            res: gl.getUniformLocation(this.lineProg, 'uRes'),
            energyScale: gl.getUniformLocation(this.lineProg, 'uEnergyScale'),
          };

          // Single interleaved ping-pong buffer per ray: 6 * vec4 = 96 bytes stride
          // Always compatible with every WebGL2 GPU (only 1 TF buffer binding!).
          this.tf = gl.createTransformFeedback();
          this.bufA = gl.createBuffer();
          this.bufB = gl.createBuffer();
          this.traceVaoA = this.makeStateVao(this.bufA);
          this.traceVaoB = this.makeStateVao(this.bufB);
          this.lineVaoA = this.makeLineVao(this.bufA);
          this.lineVaoB = this.makeLineVao(this.bufB);

          this.ensureRayCapacity(32768);
          this.mode = 'gpu-trace';
        } catch (traceErr) {
          console.warn('[GPU Raytracer] Falling back to hybrid GPU post-processing:', traceErr.message);
          this.mode = 'gpu-post';
        }
      } else {
        this.mode = 'gpu-post';
      }
    } catch (err) {
      // Never call canvas.getContext('2d') on a canvas that already has a WebGL2 context.
      console.warn('[GPU Renderer] Shader init failed:', err.message);
      this.mode = 'cpu-2d';
    }
  }

  makeStateVao(buf) {
    const gl = this.gl;
    const vao = gl.createVertexArray();
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    const stride = 6 * 16; // vS0, vS1, vS2, vSegA, vSegC, vSegE
    for (let i = 0; i < 3; i++) {
      gl.enableVertexAttribArray(i);
      gl.vertexAttribPointer(i, 4, gl.FLOAT, false, stride, i * 16);
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
    gl.bindVertexArray(null);
    return vao;
  }

  makeLineVao(buf) {
    const gl = this.gl;
    const vao = gl.createVertexArray();
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    const stride = 6 * 16;
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 4, gl.FLOAT, false, stride, 3 * 16); // vSegA
    gl.vertexAttribDivisor(0, 1);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 4, gl.FLOAT, false, stride, 4 * 16); // vSegC
    gl.vertexAttribDivisor(1, 1);
    gl.enableVertexAttribArray(2);
    gl.vertexAttribPointer(2, 4, gl.FLOAT, false, stride, 5 * 16); // vSegE
    gl.vertexAttribDivisor(2, 1);
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
    gl.bindVertexArray(null);
    return vao;
  }

  ensureRayCapacity(n) {
    const capped = Math.max(1, Math.min(MAX_RAY_BATCH, Math.floor(n || 1)));
    if (this.rayCap >= capped) return;
    const gl = this.gl;
    this.rayCap = capped;
    const floats = capped * 24; // 6 * vec4 per ray
    const zero = new Float32Array(floats);
    for (const buf of [this.bufA, this.bufB]) {
      gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      gl.bufferData(gl.ARRAY_BUFFER, zero.byteLength, gl.DYNAMIC_COPY);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, zero);
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
  }

  fallbackToPost(reason) {
    if (this.mode !== 'gpu-trace') return;
    console.warn('[GPU Raytracer] Runtime fallback to hybrid GPU post-processing:', reason);
    this.mode = 'gpu-post';
    this.resize(this.width, this.height);
    if (typeof this.onFallback === 'function') this.onFallback();
  }

  createTargetTex(tex, w, h, fmt, type, linear) {
    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, fmt, w, h, 0, gl.RGBA, type, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, linear ? gl.LINEAR : gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, linear ? gl.LINEAR : gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  }

  resize(w, h) {
    this.width = w;
    this.height = h;
    this.canvas.width = w;
    this.canvas.height = h;

    if (this.mode === 'cpu-2d') {
      if (this.ctx2d) this.imageData = this.ctx2d.createImageData(w, h);
      return;
    }
    if (this.contextLost) return;

    const gl = this.gl;
    const bw = Math.max(1, w >> 1);
    const bh = Math.max(1, h >> 1);
    this.bloomW = bw;
    this.bloomH = bh;

    if (this.mode === 'gpu-trace') {
      this.createTargetTex(this.accumTex, w, h, this.accumFmt, this.accumType, false);
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.accumFbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.accumTex, 0);
      const st = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
      if (st !== gl.FRAMEBUFFER_COMPLETE) {
        // Fallback to gpu-post if HDR FBO isn't color-renderable
        console.warn('[GPU Renderer] HDR FBO incomplete (status ' + st + '), falling back to hybrid mode');
        this.mode = 'gpu-post';
      }
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
    }

    if (this.mode === 'gpu-post') {
      this.createTargetTex(this.accumTex, w, h, gl.RGBA32F, gl.FLOAT, false);
    }

    const bloomFmt = this.canRenderHDR ? gl.RGBA16F : gl.RGBA8;
    const bloomType = this.canRenderHDR ? gl.HALF_FLOAT : gl.UNSIGNED_BYTE;
    this.createTargetTex(this.bloomTexA, bw, bh, bloomFmt, bloomType, true);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.bloomFboA);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.bloomTexA, 0);
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE && bloomFmt !== gl.RGBA8) {
      this.createTargetTex(this.bloomTexA, bw, bh, gl.RGBA8, gl.UNSIGNED_BYTE, true);
      this.createTargetTex(this.bloomTexB, bw, bh, gl.RGBA8, gl.UNSIGNED_BYTE, true);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.bloomTexA, 0);
    } else {
      this.createTargetTex(this.bloomTexB, bw, bh, bloomFmt, bloomType, true);
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.bloomFboB);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.bloomTexB, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, w, h);
    this.raysTraced = 0;
  }

  uploadScene(scene, width, height, bounds) {
    if (this.mode !== 'gpu-trace' || this.contextLost) return;
    const gl = this.gl;
    const { segments, lenses, circles, parabolas, prisms, beziers } = compileScenePrimitives(scene, width, height, bounds);
    const lights = scene.lights || [];
    const colorSplitting = scene.colorSplitting !== undefined ? !!scene.colorSplitting : (scene.bandCount ?? 1) > 1;

    const segLen = Math.min(4096, segments.length);
    const lensLen = Math.min(64, lenses.length);
    const circLen = Math.min(64, circles.length);
    const paraLen = Math.min(64, parabolas.length);
    const lightLen = Math.min(64, lights.length);
    const prismLen = Math.min(64, prisms.length);
    const bezLen = Math.min(256, beziers.length);
    const maxTex = Math.max(256, gl.getParameter(gl.MAX_TEXTURE_SIZE) || 4096);
    const texW = this.dataTexW;
    const maxTexels = texW * maxTex;

    const segOff = 0;
    const lensOff = segOff + segLen * 6;
    const circOff = lensOff + lensLen * 7;
    const paraOff = circOff + circLen * 5;
    const lightOff = paraOff + paraLen * 5;
    const prismOff = lightOff + lightLen * 3;
    const bezOff = prismOff + prismLen;
    let totalTexels = Math.max(1, bezOff + bezLen * 6);
    let safeSegLen = segLen;
    let safeBezLen = bezLen;
    if (totalTexels > maxTexels) {
      const overflowTexels = totalTexels - maxTexels;
      const dropSegs = Math.min(safeSegLen, Math.ceil(overflowTexels / 6));
      safeSegLen -= dropSegs;
      totalTexels = Math.max(1, bezOff + safeBezLen * 6);
      if (totalTexels > maxTexels) {
        safeBezLen = Math.max(0, Math.floor((maxTexels - bezOff) / 6));
        totalTexels = Math.max(1, bezOff + safeBezLen * 6);
      }
    }
    this.sceneOverflow = {
      truncated:
        segments.length > safeSegLen ||
        lenses.length > lensLen ||
        circles.length > circLen ||
        parabolas.length > paraLen ||
        lights.length > lightLen ||
        prisms.length > prismLen ||
        beziers.length > safeBezLen,
    };

    const texH = Math.min(maxTex, Math.ceil(totalTexels / texW));
    const needed = texW * texH * 4;
    if (!this._sceneTexScratch || this._sceneTexScratch.length !== needed) {
      this._sceneTexScratch = new Float32Array(needed);
    } else {
      this._sceneTexScratch.fill(0);
    }
    const data = this._sceneTexScratch;
    const fval = (v, fb = 0) => (Number.isFinite(v) ? v : fb);
    const put = (idx, a, b, c, d) => {
      if (idx < 0 || idx >= texW * texH) return;
      const o = idx * 4;
      data[o] = fval(a); data[o + 1] = fval(b); data[o + 2] = fval(c); data[o + 3] = fval(d);
    };

    const INV_BEER_DIST = 1 / 72;
    for (let i = 0; i < safeSegLen; i++) {
      const s = segments[i];
      const flags =
        (s.isBoundary ? 1 : 0) |
        (s.grating ? 2 : 0) |
        (s.sensor ? 4 : 0) |
        (s.bodyType === 'prism' ? 8 : 0) |
        (s.smoothN ? 16 : 0) |
        ((s.waveAmp ?? 0) > 0 ? 32 : 0);
      const base = segOff + i * 6;
      put(base, s.x0, s.y0, s.x1, s.y1);
      put(base + 1, s.xn, s.yn, s.ior ?? 1.5, flags);
      put(base + 2, s.d1 ?? 0, s.r2 ?? 0, s.t3 ?? 0, s.gratingLines ?? 600);
      put(base + 3, s.cr ?? 1, s.cg ?? 1, s.cb ?? 1, s.bodyType === 'prism' ? (s.bodyId ?? 0) : -1);
      put(base + 4, s.nx0 ?? s.xn, s.ny0 ?? s.yn, s.nx1 ?? s.xn, s.ny1 ?? s.yn);
      put(base + 5, s.waveAmp ?? 0, s.waveOmega ?? 0, s.segLen ?? 0, s.waveTaper ?? 0);
    }

    for (let i = 0; i < lensLen; i++) {
      const l = lenses[i];
      const flags = (l.flat ? 1 : 0) | (l.convex ? 2 : 0) | (l.isPlano ? 4 : 0);
      const base = lensOff + i * 7;
      put(base, l.cx, l.cy, l.cos, l.sin);
      put(base + 1, l.a, l.R, l.frontCx, l.backCx);
      put(base + 2, flags, l.frontX ?? -0.5, l.backX ?? 0.5, l.rimX ?? 0);
      put(base + 3, l.frontRimX ?? l.rimX ?? 0, l.ior ?? 1.5, l.d1 ?? 0, l.r2 ?? 0);
      put(base + 4, l.t3 ?? 1, l.cr ?? 1, l.cg ?? 1, l.cb ?? 1);
      const cr = clamp(l.cr ?? 1, 0.02, 1), cg = clamp(l.cg ?? 1, 0.02, 1), cb = clamp(l.cb ?? 1, 0.02, 1);
      const er = cr < 0.999 ? -Math.log(cr) * INV_BEER_DIST : 0;
      const eg = cg < 0.999 ? -Math.log(cg) * INV_BEER_DIST : 0;
      const eb = cb < 0.999 ? -Math.log(cb) * INV_BEER_DIST : 0;
      put(base + 5, er, eg, eb, 0);
      put(base + 6, l.waveAmp ?? 0, l.waveOmega ?? 0, 0, 0);
    }

    for (let i = 0; i < circLen; i++) {
      const c = circles[i];
      const base = circOff + i * 5;
      put(base, c.cx, c.cy, c.r2sq, c.ior ?? 1.5);
      put(base + 1, c.d1 ?? 0, c.r2 ?? 0, c.t3 ?? 1, 0);
      put(base + 2, c.cr ?? 1, c.cg ?? 1, c.cb ?? 1, 0);
      const cr = clamp(c.cr ?? 1, 0.02, 1), cg = clamp(c.cg ?? 1, 0.02, 1), cb = clamp(c.cb ?? 1, 0.02, 1);
      const er = cr < 0.999 ? -Math.log(cr) * INV_BEER_DIST : 0;
      const eg = cg < 0.999 ? -Math.log(cg) * INV_BEER_DIST : 0;
      const eb = cb < 0.999 ? -Math.log(cb) * INV_BEER_DIST : 0;
      put(base + 3, er, eg, eb, 0);
      put(base + 4, c.waveAmp ?? 0, c.waveCycles ?? 0, c.r ?? Math.sqrt(Math.max(0, c.r2sq || 0)), 0);
    }

    for (let i = 0; i < paraLen; i++) {
      const p = parabolas[i];
      const base = paraOff + i * 5;
      put(base, p.cx, p.cy, p.tx, p.ty);
      put(base + 1, p.nx, p.ny, p.a, p.sag);
      put(base + 2, p.k, p.ior ?? 1.5, p.d1 ?? 0, p.r2 ?? 1);
      put(base + 3, p.t3 ?? 1, p.cr ?? 1, p.cg ?? 1, p.cb ?? 1);
      put(base + 4, p.waveAmp ?? 0, p.waveOmega ?? 0, 0, 0);
    }

    let totalWeight = 0;
    for (let i = 0; i < lightLen; i++) {
      const l = lights[i];
      const w = clamp(l.intensity ?? 1, 0.05, 20);
      totalWeight += w;
      const typeCode = l.type === 'beam' ? 2 : l.type === 'spot' ? 1 : 0;
      const col = l.color || [1, 1, 1];
      const base = lightOff + i * 3;
      put(base, l.x, l.y, typeCode, ((fval(l.angle, 0)) * Math.PI) / 180);
      put(base + 1, w, ((fval(l.spread, 40)) * Math.PI) / 180, clamp(l.width ?? 100, 0, 10000), 0);
      put(base + 2, clamp(col[0], 0, 1), clamp(col[1], 0, 1), clamp(col[2], 0, 1), 0);
    }

    for (let i = 0; i < prismLen; i++) {
      const p = prisms[i];
      const cr = clamp(p.cr ?? 1, 0.02, 1), cg = clamp(p.cg ?? 1, 0.02, 1), cb = clamp(p.cb ?? 1, 0.02, 1);
      const er = cr < 0.999 ? -Math.log(cr) * INV_BEER_DIST : 0;
      const eg = cg < 0.999 ? -Math.log(cg) * INV_BEER_DIST : 0;
      const eb = cb < 0.999 ? -Math.log(cb) * INV_BEER_DIST : 0;
      put(prismOff + i, er, eg, eb, 0);
    }

    for (let i = 0; i < safeBezLen; i++) {
      const b = beziers[i];
      const base = bezOff + i * 6;
      put(base, b.p0x, b.p0y, b.p1x, b.p1y);
      put(base + 1, b.p2x, b.p2y, b.p3x, b.p3y);
      put(base + 2, b.ior ?? 1.5, b.d1 ?? 0, b.r2 ?? 0, b.t3 ?? 1);
      put(base + 3, b.cr ?? 1, b.cg ?? 1, b.cb ?? 1, b.bodyType === 'prism' ? (b.bodyId ?? 0) : -1);
      put(base + 4, b.windSign ?? 1, b.waveAmp ?? 0, b.waveOmega ?? 0, b.approxLen ?? 1);
      put(base + 5, b.minX, b.minY, b.maxX, b.maxY);
    }

    gl.bindTexture(gl.TEXTURE_2D, this.dataTex);
    if (this._lastDataTexH === texH) {
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, texW, texH, gl.RGBA, gl.FLOAT, data);
    } else {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, texW, texH, 0, gl.RGBA, gl.FLOAT, data);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      this._lastDataTexH = texH;
    }

    this.sceneMeta = {
      segOff, segCount: safeSegLen,
      lensOff, lensCount: lensLen,
      circOff, circCount: circLen,
      paraOff, paraCount: paraLen,
      bezOff, bezCount: safeBezLen,
      lightOff, lightCount: lightLen,
      prismOff, prismCount: prismLen,
      colorSplit: colorSplitting ? 1 : 0,
      useFresnel: scene.fresnel ? 1 : 0,
      dispersionStrength: clamp(scene.dispersionStrength ?? 0.65, 0, 2),
      bgIor: clamp(scene.bgIor ?? 1.0, 1.0, 2.5),
      bgDispersion: clamp(scene.bgDispersion ?? 0.0, 0.0, 2.0),
      maxBounces: clamp(Math.round(scene.maxBounces ?? DEFAULT_MAX_BOUNCES), 8, 128),
      totalWeight,
    };
  }

  clearAccum(zoom = 1) {
    this.raysTraced = 0;
    this.currentZoom = zoom;
    if (this.mode !== 'gpu-trace' || this.contextLost) return;
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.accumFbo);
    gl.viewport(0, 0, this.width, this.height);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  traceBatch(numRays, cam) {
    if (this.mode !== 'gpu-trace' || this.contextLost || !this.sceneMeta || this.sceneMeta.lightCount <= 0 || numRays <= 0) return;
    const gl = this.gl;
    const rayBudget = this.accumFmt === gl.RGBA16F ? MAX_RAYS_16F : SAFE_MAX_RAYS_32F;
    if (this.raysTraced >= rayBudget) return;
    numRays = Math.min(MAX_RAY_BATCH, Math.floor(numRays), rayBudget - this.raysTraced);
    if (numRays <= 0) return;
    this.ensureRayCapacity(numRays);
    this.currentZoom = cam.zoom;
    this.frameSeed = (this.frameSeed + 1) | 0;

    const m = this.sceneMeta;
    let inVao = this.traceVaoA;
    let outBuf = this.bufB;
    let outLineVao = this.lineVaoB;
    let nextInVao = this.traceVaoB;
    let nextOutBuf = this.bufA;
    let nextOutLineVao = this.lineVaoA;

    if (!this.checkedFirstDraw) {
      while (gl.getError() !== gl.NO_ERROR) { /* clear prior errors */ }
    }

    gl.bindFramebuffer(gl.FRAMEBUFFER, this.accumFbo);
    gl.viewport(0, 0, this.width, this.height);
    gl.blendFunc(gl.ONE, gl.ONE);

    // Set invariant traceProg and lineProg uniforms once per batch instead of per bounce
    gl.useProgram(this.traceProg);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.dataTex);
    gl.uniform1i(this.uTrace.data, 0);
    gl.uniform1i(this.uTrace.segOff, m.segOff);
    gl.uniform1i(this.uTrace.segCount, m.segCount);
    gl.uniform1i(this.uTrace.lensOff, m.lensOff);
    gl.uniform1i(this.uTrace.lensCount, m.lensCount);
    gl.uniform1i(this.uTrace.circOff, m.circOff);
    gl.uniform1i(this.uTrace.circCount, m.circCount);
    gl.uniform1i(this.uTrace.paraOff, m.paraOff);
    gl.uniform1i(this.uTrace.paraCount, m.paraCount);
    gl.uniform1i(this.uTrace.bezOff, m.bezOff);
    gl.uniform1i(this.uTrace.bezCount, m.bezCount);
    gl.uniform1i(this.uTrace.lightOff, m.lightOff);
    gl.uniform1i(this.uTrace.lightCount, m.lightCount);
    gl.uniform1i(this.uTrace.prismOff, m.prismOff);
    gl.uniform1i(this.uTrace.prismCount, m.prismCount);
    gl.uniform1f(this.uTrace.totalWeight, m.totalWeight);
    gl.uniform1i(this.uTrace.frameSeed, this.frameSeed);
    gl.uniform1i(this.uTrace.colorSplit, m.colorSplit);
    gl.uniform1i(this.uTrace.useFresnel, m.useFresnel);
    gl.uniform1f(this.uTrace.dispersionStrength, m.colorSplit ? m.dispersionStrength : 0.0);
    gl.uniform1f(this.uTrace.bgIor, m.bgIor);
    gl.uniform1f(this.uTrace.bgDispersion, m.colorSplit ? m.bgDispersion : 0.0);
    gl.uniform3f(this.uTrace.specNorm, SPECTRUM_NORM[0], SPECTRUM_NORM[1], SPECTRUM_NORM[2]);
    gl.uniform1i(this.uTrace.texW, this.dataTexW);

    gl.useProgram(this.lineProg);
    const zLine = cam.zoom;
    const rotRad = cam.rot || 0;
    gl.uniform2f(this.uLine.worldCenter, cam.x + (this.width * 0.5) / zLine, cam.y + (this.height * 0.5) / zLine);
    gl.uniform1f(this.uLine.zoom, zLine);
    gl.uniform2f(this.uLine.rotCS, Math.cos(rotRad), Math.sin(rotRad));
    gl.uniform2f(this.uLine.res, this.width, this.height);
    gl.uniform1f(this.uLine.energyScale, this.energyScale);

    const maxBounces = clamp(Math.round(m.maxBounces ?? DEFAULT_MAX_BOUNCES), 8, 128);
    gl.bindTransformFeedback(gl.TRANSFORM_FEEDBACK, this.tf);
    for (let bounce = 0; bounce < maxBounces; bounce++) {
      // 1. Transform Feedback bounce step (parallel GPU ray tracing, single interleaved buffer)
      gl.useProgram(this.traceProg);
      gl.uniform1i(this.uTrace.bounce, bounce);

      gl.bindVertexArray(inVao);
      gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 0, outBuf);

      gl.enable(gl.RASTERIZER_DISCARD);
      gl.beginTransformFeedback(gl.POINTS);
      gl.drawArrays(gl.POINTS, 0, numRays);
      gl.endTransformFeedback();
      gl.disable(gl.RASTERIZER_DISCARD);

      gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 0, null);
      gl.bindVertexArray(null);

      // 2. Additive hardware line rasterization directly from interleaved TF output buffer
      gl.enable(gl.BLEND);
      gl.useProgram(this.lineProg);

      gl.bindVertexArray(outLineVao);
      gl.drawArraysInstanced(gl.LINES, 0, 2, numRays);
      gl.bindVertexArray(null);
      gl.disable(gl.BLEND);

      // Swap ping-pong buffers & VAOs
      const tv = inVao; inVao = nextInVao; nextInVao = tv;
      const tb = outBuf; outBuf = nextOutBuf; nextOutBuf = tb;
      const tl = outLineVao; outLineVao = nextOutLineVao; nextOutLineVao = tl;
    }

    gl.bindTransformFeedback(gl.TRANSFORM_FEEDBACK, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);

    if (!this.checkedFirstDraw) {
      this.checkedFirstDraw = true;
      const err = gl.getError();
      if (err !== gl.NO_ERROR) {
        this.fallbackToPost('WebGL error ' + err);
        return;
      }
    }

    this.raysTraced += numRays;
  }

  // Hybrid mode: upload raw linear Float32 RGB buffer from CPU workers for instant GPU post-processing
  uploadLinearRGB(rgbFloat32, width, height, raysTraced, zoom = 1) {
    if (this.mode !== 'gpu-post' || width !== this.width || height !== this.height) return;
    const gl = this.gl;
    this.raysTraced = raysTraced;
    this.currentZoom = zoom;
    const n = width * height;
    if (!this.rgbaScratch || this.rgbaScratch.length !== n * 4) {
      this.rgbaScratch = new Float32Array(n * 4);
    }
    const out = this.rgbaScratch;
    for (let i = 0, p = 0, q = 0; i < n; i++, p += 3, q += 4) {
      out[q] = rgbFloat32[p];
      out[q + 1] = rgbFloat32[p + 1];
      out[q + 2] = rgbFloat32[p + 2];
      out[q + 3] = 1;
    }
    gl.bindTexture(gl.TEXTURE_2D, this.accumTex);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, width, height, gl.RGBA, gl.FLOAT, out);
  }

  // Fallback CPU 2D Canvas present (already tone-mapped RGBA bytes)
  presentRGBA(buffer, invert = false) {
    if (this.mode !== 'cpu-2d' || !this.ctx2d || !this.imageData) return;
    if (buffer) {
      const pixels = new Uint8ClampedArray(buffer);
      if (pixels.length === this.imageData.data.length) {
        this._lastCpuPixels = pixels;
      }
    }
    const src = this._lastCpuPixels;
    if (!src || src.length !== this.imageData.data.length) return;
    const dst = this.imageData.data;
    if (invert) {
      for (let i = 0; i < src.length; i += 4) {
        dst[i] = 255 - src[i];
        dst[i + 1] = 255 - src[i + 1];
        dst[i + 2] = 255 - src[i + 2];
        dst[i + 3] = src[i + 3];
      }
    } else {
      dst.set(src);
    }
    this.ctx2d.putImageData(this.imageData, 0, 0);
  }

  getPostParams(scene, zoom, raysTraced, scaleRatio = 1) {
    const exposure = clamp(scene.exposure ?? 0.56, 0, 1);
    const zoomComp = Math.sqrt(clamp(zoom || 1, 0.25, 6));
    const rays = Math.max(1, raysTraced);
    const invEnergy = this.mode === 'gpu-trace' ? 1 / this.energyScale : 1;
    // Compensate for 1px-wide additive gl.LINES spreading over scaleRatio× more perpendicular pixels
    const scale = raysTraced > 0 ? (Math.exp(-1.8 + 8.4 * exposure) * zoomComp * scaleRatio * invEnergy) / rays : 0;
    const bloom = clamp(scene.bloom ?? 0.15, 0, 1.5);
    const colorSplit = scene.colorSplitting !== undefined ? !!scene.colorSplitting : (scene.bandCount ?? 1) > 1;
    const blend = colorSplit ? clamp(scene.spectrumBlend ?? 0.5, 0, 1) : 0;
    const toneMap = scene.toneMap === 'aces' ? 2 : scene.toneMap === 'reinhard' ? 1 : 0;
    const invGamma = 1 / clamp(scene.gamma ?? 2.2, 0.8, 3.2);
    const invert = scene.invertColors ? 1 : 0;
    return { scale, bloom, blend, toneMap, invGamma, invert, kernelScale: scaleRatio };
  }

  runPostPass({ accumTex, texW, texH, bw, bh, bloomTexA, bloomFboA, bloomTexB, bloomFboB, outFbo, params, flipY, raysTraced }) {
    const gl = this.gl;
    gl.bindVertexArray(this.emptyVao);
    gl.disable(gl.BLEND);

    if (params.bloom > 0.005 && raysTraced > 0) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, bloomFboA);
      gl.viewport(0, 0, bw, bh);
      gl.useProgram(this.brightProg);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, accumTex);
      gl.uniform1i(this.uBright.accum, 0);
      gl.uniform1f(this.uBright.scale, params.scale);
      gl.uniform1f(this.uBright.blend, params.blend);
      gl.uniform1f(this.uBright.kernelScale, params.kernelScale);
      gl.uniform2f(this.uBright.texSize, texW, texH);
      gl.drawArrays(gl.TRIANGLES, 0, 3);

      // Scale blur step by kernelScale so bloom radius in world/frame space matches live view
      gl.bindFramebuffer(gl.FRAMEBUFFER, bloomFboB);
      gl.useProgram(this.blurProg);
      gl.bindTexture(gl.TEXTURE_2D, bloomTexA);
      gl.uniform1i(this.uBlur.src, 0);
      gl.uniform2f(this.uBlur.dir, (1.5 * params.kernelScale) / bw, 0);
      gl.drawArrays(gl.TRIANGLES, 0, 3);

      gl.bindFramebuffer(gl.FRAMEBUFFER, bloomFboA);
      gl.bindTexture(gl.TEXTURE_2D, bloomTexB);
      gl.uniform2f(this.uBlur.dir, 0, (1.5 * params.kernelScale) / bh);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }

    gl.bindFramebuffer(gl.FRAMEBUFFER, outFbo);
    gl.viewport(0, 0, texW, texH);
    gl.useProgram(this.compProg);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, accumTex);
    gl.uniform1i(this.uComp.accum, 0);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, bloomTexA);
    gl.uniform1i(this.uComp.bloom, 1);
    gl.uniform1f(this.uComp.scale, params.scale);
    gl.uniform1f(this.uComp.bloomStrength, params.bloom > 0.005 && raysTraced > 0 ? params.bloom * 1.45 : 0);
    gl.uniform1f(this.uComp.invGamma, params.invGamma);
    gl.uniform1i(this.uComp.toneMap, params.toneMap);
    gl.uniform1f(this.uComp.blend, params.blend);
    gl.uniform1f(this.uComp.kernelScale, params.kernelScale);
    gl.uniform1i(this.uComp.flipY, flipY);
    gl.uniform1i(this.uComp.invert, params.invert ? 1 : 0);
    gl.uniform2f(this.uComp.texSize, texW, texH);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindVertexArray(null);
  }

  // Execute GPU smoothing + half-res separable Gaussian bloom + tone mapping + gamma
  composite(scene) {
    if (this.mode === 'cpu-2d' || this.contextLost) return;
    if (this.width <= 0 || this.height <= 0) return;
    const params = this.getPostParams(scene, this.currentZoom, this.raysTraced, 1);
    const flipY = this.mode === 'gpu-post' ? 1 : 0;
    this.runPostPass({
      accumTex: this.accumTex,
      texW: this.width,
      texH: this.height,
      bw: this.bloomW,
      bh: this.bloomH,
      bloomTexA: this.bloomTexA,
      bloomFboA: this.bloomFboA,
      bloomTexB: this.bloomTexB,
      bloomFboB: this.bloomFboB,
      outFbo: null,
      params,
      flipY,
      raysTraced: this.raysTraced,
    });
  }

  // High-res GPU export matching live intensity, exposure, bloom, blending, tone mapping & gamma.
  // At 1×, composites straight from the live HDR accumulation buffer (instant & pixel-identical).
  // At 2×/4×, supersamples into an offscreen FBO with kernel & energy scaling matched to the live view.
  renderExportCanvas(scene, cam, scale = 1, drawOverlayFn = null) {
    const baseW = Math.max(1, this.width);
    const baseH = Math.max(1, this.height);
    if (this.contextLost || this.mode !== 'gpu-trace' || !this.sceneMeta || this.sceneMeta.lightCount <= 0) {
      if (this.mode === 'gpu-post' && !this.contextLost) this.composite(scene);
      return this.renderExportFallbackCanvas(baseW, baseH, scale, drawOverlayFn);
    }

    const gl = this.gl;
    const maxTex = Math.min(4096, gl.getParameter(gl.MAX_TEXTURE_SIZE) || 4096);
    const maxScaleByTex = maxTex / Math.max(baseW, baseH);
    const maxScaleByPixels = Math.sqrt(MAX_EXPORT_PIXELS / Math.max(1, baseW * baseH));
    const effScale = Math.max(1, Math.min(scale, maxScaleByTex, maxScaleByPixels));
    const expW = Math.max(1, Math.round(baseW * effScale));
    const expH = Math.max(1, Math.round(baseH * effScale));
    const scaleRatio = expW / baseW;
    const bw = Math.max(1, Math.floor(expW / 2));
    const bh = Math.max(1, Math.floor(expH / 2));
    const reuseLive = effScale <= 1.001 && this.raysTraced > 0;

    const makeTex = (w, h, internalFmt, type, linear) => {
      const tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texImage2D(gl.TEXTURE_2D, 0, internalFmt, w, h, 0, gl.RGBA, type, null);
      const f = linear ? gl.LINEAR : gl.NEAREST;
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, f);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, f);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      return tex;
    };
    const makeFbo = (tex) => {
      const fbo = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
      return fbo;
    };

    const outTex = makeTex(expW, expH, gl.RGBA8, gl.UNSIGNED_BYTE, false);
    const outFbo = makeFbo(outTex);
    const out = document.createElement('canvas');
    out.width = expW;
    out.height = expH;
    const ctx = out.getContext('2d');
    if (!ctx) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, baseW, baseH);
      gl.deleteTexture(outTex);
      gl.deleteFramebuffer(outFbo);
      return this.renderExportFallbackCanvas(baseW, baseH, effScale, drawOverlayFn);
    }

    if (reuseLive) {
      let failed = false;
      try {
        const params = this.getPostParams(scene, this.currentZoom || cam.zoom, this.raysTraced, 1);
        this.runPostPass({
          accumTex: this.accumTex,
          texW: baseW,
          texH: baseH,
          bw: this.bloomW,
          bh: this.bloomH,
          bloomTexA: this.bloomTexA,
          bloomFboA: this.bloomFboA,
          bloomTexB: this.bloomTexB,
          bloomFboB: this.bloomFboB,
          outFbo,
          params,
          flipY: 1, // Flip once so readPixels row 0 = top of PNG
          raysTraced: this.raysTraced,
        });
        const pixels = new Uint8Array(expW * expH * 4);
        gl.readPixels(0, 0, expW, expH, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
        const imgData = ctx.createImageData(expW, expH);
        imgData.data.set(pixels);
        ctx.putImageData(imgData, 0, 0);
        if (drawOverlayFn) {
          ctx.save();
          ctx.scale(expW / baseW, expH / baseH);
          drawOverlayFn(ctx);
          ctx.restore();
        }
      } catch (err) {
        console.warn('Export readPixels failed, using fallback:', err);
        failed = true;
      } finally {
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.viewport(0, 0, baseW, baseH);
        gl.deleteTexture(outTex);
        gl.deleteFramebuffer(outFbo);
      }
      return failed ? this.renderExportFallbackCanvas(baseW, baseH, effScale, drawOverlayFn) : out;
    }

    const expAccumTex = makeTex(expW, expH, this.accumFmt, this.accumType, false);
    const expAccumFbo = makeFbo(expAccumTex);
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
      gl.deleteTexture(expAccumTex);
      gl.deleteFramebuffer(expAccumFbo);
      gl.deleteTexture(outTex);
      gl.deleteFramebuffer(outFbo);
      return this.renderExportFallbackCanvas(baseW, baseH, effScale, drawOverlayFn);
    }

    const bloomFmt = this.canRenderHDR ? gl.RGBA16F : gl.RGBA8;
    const bloomType = this.canRenderHDR ? gl.HALF_FLOAT : gl.UNSIGNED_BYTE;
    let bloomTexA = makeTex(bw, bh, bloomFmt, bloomType, true);
    const bloomFboA = makeFbo(bloomTexA);
    let bloomTexB;
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE && bloomFmt !== gl.RGBA8) {
      gl.deleteTexture(bloomTexA);
      bloomTexA = makeTex(bw, bh, gl.RGBA8, gl.UNSIGNED_BYTE, true);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, bloomTexA, 0);
      bloomTexB = makeTex(bw, bh, gl.RGBA8, gl.UNSIGNED_BYTE, true);
    } else {
      bloomTexB = makeTex(bw, bh, bloomFmt, bloomType, true);
    }
    const bloomFboB = makeFbo(bloomTexB);

    const saved = {
      width: this.width,
      height: this.height,
      accumTex: this.accumTex,
      accumFbo: this.accumFbo,
      bloomW: this.bloomW,
      bloomH: this.bloomH,
      bloomTexA: this.bloomTexA,
      bloomFboA: this.bloomFboA,
      bloomTexB: this.bloomTexB,
      bloomFboB: this.bloomFboB,
      raysTraced: this.raysTraced,
      currentZoom: this.currentZoom,
      frameSeed: this.frameSeed,
    };

    let exportFailed = false;
    try {
      this.width = expW;
      this.height = expH;
      this.accumTex = expAccumTex;
      this.accumFbo = expAccumFbo;
      this.bloomW = bw;
      this.bloomH = bh;
      this.bloomTexA = bloomTexA;
      this.bloomFboA = bloomFboA;
      this.bloomTexB = bloomTexB;
      this.bloomFboB = bloomFboB;
      this.raysTraced = 0;

      gl.bindFramebuffer(gl.FRAMEBUFFER, expAccumFbo);
      gl.viewport(0, 0, expW, expH);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);

      const expCam = {
        x: cam.x,
        y: cam.y,
        zoom: cam.zoom * scaleRatio,
        rot: cam.rot || 0,
      };
      const baseTarget = Math.max(180_000, Math.min(900_000, saved.raysTraced || 240_000));
      const totalRays = Math.min(
        this.accumFmt === gl.RGBA16F ? MAX_RAYS_16F : 2_000_000,
        Math.round(baseTarget * Math.min(2.2, effScale))
      );
      const batchSize = 65536;
      for (let done = 0; done < totalRays; done += batchSize) {
        this.traceBatch(Math.min(batchSize, totalRays - done), expCam);
      }

      const params = this.getPostParams(scene, cam.zoom, this.raysTraced, scaleRatio);
      this.runPostPass({
        accumTex: expAccumTex,
        texW: expW,
        texH: expH,
        bw,
        bh,
        bloomTexA,
        bloomFboA,
        bloomTexB,
        bloomFboB,
        outFbo,
        params,
        flipY: 1, // Flip once so readPixels row 0 = top of PNG
        raysTraced: this.raysTraced,
      });

      const pixels = new Uint8Array(expW * expH * 4);
      gl.readPixels(0, 0, expW, expH, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
      const imgData = ctx.createImageData(expW, expH);
      imgData.data.set(pixels);
      ctx.putImageData(imgData, 0, 0);

      if (drawOverlayFn) {
        ctx.save();
        ctx.scale(expW / baseW, expH / baseH);
        drawOverlayFn(ctx);
        ctx.restore();
      }
    } catch (err) {
      console.warn('Supersampled export failed, using fallback:', err);
      exportFailed = true;
    } finally {
      Object.assign(this, saved);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, saved.width, saved.height);
      gl.deleteTexture(expAccumTex);
      gl.deleteFramebuffer(expAccumFbo);
      gl.deleteTexture(bloomTexA);
      gl.deleteFramebuffer(bloomFboA);
      gl.deleteTexture(bloomTexB);
      gl.deleteFramebuffer(bloomFboB);
      gl.deleteTexture(outTex);
      gl.deleteFramebuffer(outFbo);
    }

    return exportFailed ? this.renderExportFallbackCanvas(baseW, baseH, effScale, drawOverlayFn) : out;
  }

  renderExportFallbackCanvas(baseW, baseH, scale, drawOverlayFn) {
    const out = document.createElement('canvas');
    out.width = Math.round(baseW * scale);
    out.height = Math.round(baseH * scale);
    const ctx = out.getContext('2d');
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(this.canvas, 0, 0, out.width, out.height);
    if (drawOverlayFn) {
      ctx.save();
      ctx.scale(out.width / baseW, out.height / baseH);
      drawOverlayFn(ctx);
      ctx.restore();
    }
    return out;
  }

  toDataURL(overlayCanvas, scale = 1, drawOverlayFn = null) {
    const out = this.renderExportFallbackCanvas(this.width, this.height, scale, drawOverlayFn);
    if (!drawOverlayFn && overlayCanvas) {
      const ctx = out.getContext('2d');
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(overlayCanvas, 0, 0, out.width, out.height);
    }
    return out.toDataURL('image/png');
  }
}
