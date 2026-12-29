// Photon Lab — True WebGL2 GPU Raytracer & Post-Processing Engine
// Tier 1 ('gpu-trace'): Transform Feedback parallel photon raytracing + HDR additive gl.LINES
//                       + half-res separable Gaussian bloom + ACES/Reinhard/Linear tone map + gamma
// Tier 2 ('gpu-post'):  CPU worker raw linear HDR upload -> GPU bloom / smooth / tone map / gamma
// Tier 3 ('cpu-2d'):    Classic 2D Canvas fallback when WebGL2 is unavailable

import {
  LAMBDA_RED,
  LAMBDA_VIOLET,
  SPECTRUM_NORM,
  buildBands,
  compileScenePrimitives,
  clamp,
} from './optics.js';

const MAX_BOUNCES = 14;
const RAY_ENERGY_SCALE_16F = 1 / 512; // Prevents RGBA16F overflow over 10M+ rays while staying well above FP16 normal floor
const MAX_RAYS_16F = 10_000_000;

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
uniform int uLightOff, uLightCount;
uniform int uPrismOff, uPrismCount;
uniform float uTotalWeight;
uniform int uBounce;
uniform int uFrameSeed;
uniform int uBandCount;
uniform int uContinuous;
uniform int uUseFresnel;
uniform float uDispersionStrength;
uniform float uBgIor;
uniform float uBgDispersion;
uniform int uBandOff;
uniform vec3 uSpecNorm;
uniform int uTexW;

const float PI = 3.14159265359;
const float TWO_PI = 6.28318530718;
const float LAMBDA_RED = ${LAMBDA_RED.toFixed(1)};
const float LAMBDA_VIOLET = ${LAMBDA_VIOLET.toFixed(1)};

vec4 fetchTex(int idx) {
  int y = idx / uTexW;
  int x = idx - y * uTexW;
  return texelFetch(uData, ivec2(x, y), 0);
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
  float invRed = 1.0 / (LAMBDA_RED * LAMBDA_RED);
  float invVio = 1.0 / (LAMBDA_VIOLET * LAMBDA_VIOLET);
  float t = clamp((invLam - invRed) / (invVio - invRed), 0.0, 1.0);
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

bool pointInLens(vec2 p, int li) {
  int base = uLensOff + li * 6;
  vec4 d0 = fetchTex(base);     // cx, cy, cos, sin
  vec4 d1 = fetchTex(base + 1); // a, R, frontCx, backCx
  vec4 d2 = fetchTex(base + 2); // flags(flat|convex*2|isPlano*4), frontX, backX, rimX
  vec4 d3 = fetchTex(base + 3); // frontRimX, ior, d1, r2

  float dx = p.x - d0.x;
  float dy = p.y - d0.y;
  float lox = dx * d0.z + dy * d0.w;
  float loy = -dx * d0.w + dy * d0.z;
  float a = d1.x;
  if (abs(loy) > a) return false;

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
    if (uContinuous == 1) {
      float t = fract(rand01(rng) + 0.61803398875 * float(gl_VertexID & 255));
      lambda = LAMBDA_VIOLET + t * (LAMBDA_RED - LAMBDA_VIOLET);
      vec3 sp = wavelengthToRGB(lambda);
      col = lCol * (sp / max(uSpecNorm, vec3(0.01)));
    } else if (uBandCount > 1) {
      int bi = int(rand01(rng) * float(uBandCount));
      bi = clamp(bi, 0, uBandCount - 1);
      vec4 bd = fetchTex(uBandOff + bi); // r, g, b, lambda
      lambda = bd.w;
      col = lCol * bd.xyz * float(uBandCount);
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
        vec4 ld3 = fetchTex(uLensOff + k * 6 + 3);
        medium = ld3.y + dispersionOffset(lambda, uDispersionStrength);
        insideType = 1;
        insideIdx = k;
        break;
      }
    }
    if (insideType == 0) {
      for (int k = 0; k < 64; k++) {
        if (k >= uCircCount) break;
        vec4 cd0 = fetchTex(uCircOff + k * 4); // cx, cy, r2sq, ior
        vec2 dc = pos - cd0.xy;
        if (dot(dc, dc) < cd0.z) {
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
      for (int i = 0; i < 4096; i++) {
        if (i >= uSegCount) break;
        int base = uSegOff + i * 5;
        vec4 s1 = fetchTex(base + 1);
        int flags = int(floor(s1.w + 0.5));
        if ((flags & 8) == 0) continue;
        vec4 s0 = fetchTex(base);
        bool above0 = s0.y > pos.y;
        bool above1 = s0.w > pos.y;
        if (above0 == above1) continue;
        float dy = s0.w - s0.y;
        if (abs(dy) < 1e-12) continue;
        float xHit = s0.x + ((s0.z - s0.x) * (pos.y - s0.y)) / dy;
        if (pos.x < xHit) {
          vec4 s3 = fetchTex(base + 3);
          int pid = int(floor(s3.w + 0.5));
          if (pid >= 0 && pid < 32) parityLo ^= (1u << uint(pid));
          else if (pid >= 32 && pid < 64) parityHi ^= (1u << uint(pid - 32));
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
          // Retrieve IOR from the first segment matching foundPid
          for (int i = 0; i < 4096; i++) {
            if (i >= uSegCount) break;
            int base = uSegOff + i * 5;
            vec4 s1 = fetchTex(base + 1);
            if ((int(floor(s1.w + 0.5)) & 8) == 0) continue;
            vec4 s3 = fetchTex(base + 3);
            if (int(floor(s3.w + 0.5)) == foundPid) {
              medium = s1.z + dispersionOffset(lambda, uDispersionStrength);
              insideType = 3;
              insideIdx = foundPid;
              break;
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
  int hitType = 0; // 1=seg, 2=lens, 3=circle, 4=para
  int hitIdx = -1;
  vec2 hitN = vec2(0.0, 1.0);
  int hitSub = -1; // lens side or prism id

  // 1. Intersect segments (walls, prisms, custom Bezier shapes, apertures, gratings, sensors)
  for (int i = 0; i < 4096; i++) {
    if (i >= uSegCount) break;
    if (i == lastHit) continue;
    int base = uSegOff + i * 5;
    vec4 s0 = fetchTex(base);     // x0, y0, x1, y1
    vec4 s1 = fetchTex(base + 1); // xn, yn, ior, flags(1=bound,2=grating,4=sensor,8=prism,16=smoothN)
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

  // 2. Intersect exact analytic parabolic mirrors
  for (int i = 0; i < 64; i++) {
    if (i >= uParaCount) break;
    if (10000 + i == lastHit) continue;
    int base = uParaOff + i * 4;
    vec4 p0 = fetchTex(base);     // cx, cy, tx, ty
    vec4 p1 = fetchTex(base + 1); // nx, ny, a, sag
    vec4 p2 = fetchTex(base + 2); // k, ior, d1, r2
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

  // 3. Intersect analytic circles
  for (int i = 0; i < 64; i++) {
    if (i >= uCircCount) break;
    vec4 c0 = fetchTex(uCircOff + i * 4); // cx, cy, r2sq, ior
    vec2 oc = pos - c0.xy;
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

  // 4. Intersect analytic lenses (convex / concave / bi / plano + rim caps)
  for (int i = 0; i < 64; i++) {
    if (i >= uLensCount) break;
    int base = uLensOff + i * 6;
    vec4 d0 = fetchTex(base);     // cx, cy, cos, sin
    vec4 d1 = fetchTex(base + 1); // a, R, frontCx, backCx
    vec4 d2 = fetchTex(base + 2); // flags, frontX, backX, rimX
    vec4 d3 = fetchTex(base + 3); // frontRimX, ior, d1, r2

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
    // Front curved surface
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

  if (hitType == 0 || bestT > 1e19) {
    vS0 = vec4(pos, dir); vS1 = vec4(0.0, 0.0, 0.0, lambda); vS2 = vec4(medium, float(insideType), float(insideIdx), -1.0);
    vSegA = vec4(0.0); vSegC = vec4(0.0); vSegE = vec4(0.0);
    return;
  }

  vec2 nextPos = pos + dir * bestT;
  // Beer-Lambert volumetric absorption continuously along the ray segment inside tinted glass
  vec3 extDist = vec3(0.0);
  if (insideType == 1 && insideIdx >= 0) {
    extDist = fetchTex(uLensOff + insideIdx * 6 + 5).xyz * bestT;
  } else if (insideType == 2 && insideIdx >= 0) {
    extDist = fetchTex(uCircOff + insideIdx * 4 + 3).xyz * bestT;
  } else if (insideType == 3 && insideIdx >= 0 && insideIdx < uPrismCount) {
    extDist = fetchTex(uPrismOff + insideIdx).xyz * bestT;
  }
  vSegA = vec4(pos, nextPos);
  vSegC = vec4(col, 1.0);
  vSegE = vec4(extDist, 0.0);
  col *= exp(-extDist);

  // Extract material properties for the hit primitive
  float d1 = 0.0, r2 = 0.0, t3 = 0.0, baseIor = 1.0;
  vec3 matCol = vec3(1.0);
  int segFlags = 0;
  float gratingLines = 600.0;
  int prismBodyId = -1;
  int nextLastHit = -1;

  if (hitType == 1) {
    int base = uSegOff + hitIdx * 5;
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
  } else if (hitType == 4) {
    int base = uParaOff + hitIdx * 4;
    vec4 p2 = fetchTex(base + 2); // k, ior, d1, r2
    vec4 p3 = fetchTex(base + 3); // t3, cr, cg, cb
    baseIor = p2.y; d1 = p2.z; r2 = p2.w; t3 = p3.x; matCol = p3.yzw;
    nextLastHit = 10000 + hitIdx;
  } else if (hitType == 3) {
    int base = uCircOff + hitIdx * 4;
    vec4 c0 = fetchTex(base);
    vec4 c1 = fetchTex(base + 1); // d1, r2, t3, 0
    vec4 c2 = fetchTex(base + 2); // cr, cg, cb, 0
    baseIor = c0.w; d1 = c1.x; r2 = c1.y; t3 = c1.z; matCol = c2.xyz;
  } else if (hitType == 2) {
    int base = uLensOff + hitIdx * 6;
    vec4 l3 = fetchTex(base + 3); // frontRimX, ior, d1, r2
    vec4 l4 = fetchTex(base + 4); // t3, cr, cg, cb
    baseIor = l3.y; d1 = l3.z; r2 = l3.w; t3 = l4.x; matCol = l4.yzw;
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
    else if (hitType == 1 && (segFlags & 8) != 0) n2 = (insideType == 3 && insideIdx == prismBodyId) ? bgN : targetN;
    else n2 = entering ? targetN : bgN;

    float fres = (uUseFresnel == 1) ? schlickFresnel(cosI, n1, n2) : 0.0;
    if (uUseFresnel == 1 && rand01(rng) < fres) {
      dir = normalize(dir - 2.0 * dotN * n);
    } else {
      float eta = n1 / n2;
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
        } else if (hitType == 1 && (segFlags & 8) != 0) {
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

  float nudge = (hitType == 1 || hitType == 4) ? 0.001 : 0.002;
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

uniform vec2 uCam;
uniform float uZoom;
uniform float uRot;
uniform vec2 uRes;
uniform float uEnergyScale;

flat out vec3 vCol0;
flat out vec3 vExtDist;
out float vSegT;

vec2 worldToScreenPos(vec2 wp, vec2 halfRes, vec2 worldCenter, float cs, float sn) {
  vec2 d = (wp - worldCenter) * uZoom;
  return halfRes + vec2(d.x * cs - d.y * sn, d.x * sn + d.y * cs);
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
  vec2 worldCenter = uCam + halfRes / uZoom;
  float cs = cos(uRot);
  float sn = sin(uRot);
  vec2 p0s = worldToScreenPos(aSegA.xy, halfRes, worldCenter, cs, sn);
  vec2 p1s = worldToScreenPos(aSegA.zw, halfRes, worldCenter, cs, sn);
  vec2 sp = (gl_VertexID == 0) ? p0s : p1s;
  vec2 ndc = (sp / uRes) * 2.0 - 1.0;
  ndc.y = -ndc.y;
  gl_Position = vec4(ndc, 0.0, 1.0);
  // Hardware gl.LINES steps along the major axis in screen space, hitting
  // max(|dx|,|dy|)/length(d) pixels per unit ray length (0.707x at 45° diagonals).
  // Computing on the rotated screen delta keeps point lights & beams isotropic at any angle.
  vec2 d = p1s - p0s;
  float major = max(abs(d.x), abs(d.y));
  float angleComp = (major > 1e-4) ? (length(d) / major) : 1.0;
  vCol0 = aSegC.rgb * uEnergyScale * angleComp;
  vExtDist = aSegE.xyz;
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
  outCol = vec4(vCol0 * exp(-vExtDist * clamp(vSegT, 0.0, 1.0)), 1.0);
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
uniform int uSmooth;
uniform vec2 uTexSize;
in vec2 vUv;
out vec4 outCol;

vec3 sampleHdr(vec2 uv) {
  ivec2 maxP = ivec2(uTexSize) - 1;
  ivec2 p = clamp(ivec2(uv * uTexSize), ivec2(0), maxP);
  if (uSmooth == 0) return texelFetch(uAccum, p, 0).rgb * uScale;
  vec3 c = texelFetch(uAccum, p, 0).rgb * 4.0;
  c += texelFetch(uAccum, clamp(p + ivec2(-1, 0), ivec2(0), maxP), 0).rgb * 2.0;
  c += texelFetch(uAccum, clamp(p + ivec2(1, 0), ivec2(0), maxP), 0).rgb * 2.0;
  c += texelFetch(uAccum, clamp(p + ivec2(0, -1), ivec2(0), maxP), 0).rgb * 2.0;
  c += texelFetch(uAccum, clamp(p + ivec2(0, 1), ivec2(0), maxP), 0).rgb * 2.0;
  c += texelFetch(uAccum, clamp(p + ivec2(-1, -1), ivec2(0), maxP), 0).rgb;
  c += texelFetch(uAccum, clamp(p + ivec2(1, -1), ivec2(0), maxP), 0).rgb;
  c += texelFetch(uAccum, clamp(p + ivec2(-1, 1), ivec2(0), maxP), 0).rgb;
  c += texelFetch(uAccum, clamp(p + ivec2(1, 1), ivec2(0), maxP), 0).rgb;
  return c * (uScale / 16.0);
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

void main() {
  vec3 sum = texture(uSrc, vUv).rgb * 0.227027;
  sum += texture(uSrc, vUv + uDir * 1.384615).rgb * 0.316216;
  sum += texture(uSrc, vUv - uDir * 1.384615).rgb * 0.316216;
  sum += texture(uSrc, vUv + uDir * 3.230769).rgb * 0.070270;
  sum += texture(uSrc, vUv - uDir * 3.230769).rgb * 0.070270;
  outCol = vec4(sum, 1.0);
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
uniform int uSmooth;
uniform int uFlipY;
uniform vec2 uTexSize;
in vec2 vUv;
out vec4 outCol;

vec3 sampleHdr(vec2 uv) {
  ivec2 maxP = ivec2(uTexSize) - 1;
  ivec2 p = clamp(ivec2(uv * uTexSize), ivec2(0), maxP);
  if (uSmooth == 0) return texelFetch(uAccum, p, 0).rgb * uScale;
  vec3 c = texelFetch(uAccum, p, 0).rgb * 4.0;
  c += texelFetch(uAccum, clamp(p + ivec2(-1, 0), ivec2(0), maxP), 0).rgb * 2.0;
  c += texelFetch(uAccum, clamp(p + ivec2(1, 0), ivec2(0), maxP), 0).rgb * 2.0;
  c += texelFetch(uAccum, clamp(p + ivec2(0, -1), ivec2(0), maxP), 0).rgb * 2.0;
  c += texelFetch(uAccum, clamp(p + ivec2(0, 1), ivec2(0), maxP), 0).rgb * 2.0;
  c += texelFetch(uAccum, clamp(p + ivec2(-1, -1), ivec2(0), maxP), 0).rgb;
  c += texelFetch(uAccum, clamp(p + ivec2(1, -1), ivec2(0), maxP), 0).rgb;
  c += texelFetch(uAccum, clamp(p + ivec2(-1, 1), ivec2(0), maxP), 0).rgb;
  c += texelFetch(uAccum, clamp(p + ivec2(1, 1), ivec2(0), maxP), 0).rgb;
  return c * (uScale / 16.0);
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
        smooth: gl.getUniformLocation(this.brightProg, 'uSmooth'),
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
        smooth: gl.getUniformLocation(this.compProg, 'uSmooth'),
        flipY: gl.getUniformLocation(this.compProg, 'uFlipY'),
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
            lightOff: gl.getUniformLocation(this.traceProg, 'uLightOff'),
            lightCount: gl.getUniformLocation(this.traceProg, 'uLightCount'),
            prismOff: gl.getUniformLocation(this.traceProg, 'uPrismOff'),
            prismCount: gl.getUniformLocation(this.traceProg, 'uPrismCount'),
            totalWeight: gl.getUniformLocation(this.traceProg, 'uTotalWeight'),
            bounce: gl.getUniformLocation(this.traceProg, 'uBounce'),
            frameSeed: gl.getUniformLocation(this.traceProg, 'uFrameSeed'),
            bandCount: gl.getUniformLocation(this.traceProg, 'uBandCount'),
            continuous: gl.getUniformLocation(this.traceProg, 'uContinuous'),
            useFresnel: gl.getUniformLocation(this.traceProg, 'uUseFresnel'),
            dispersionStrength: gl.getUniformLocation(this.traceProg, 'uDispersionStrength'),
            bgIor: gl.getUniformLocation(this.traceProg, 'uBgIor'),
            bgDispersion: gl.getUniformLocation(this.traceProg, 'uBgDispersion'),
            bandOff: gl.getUniformLocation(this.traceProg, 'uBandOff'),
            specNorm: gl.getUniformLocation(this.traceProg, 'uSpecNorm'),
            texW: gl.getUniformLocation(this.traceProg, 'uTexW'),
          };
          this.uLine = {
            cam: gl.getUniformLocation(this.lineProg, 'uCam'),
            zoom: gl.getUniformLocation(this.lineProg, 'uZoom'),
            rot: gl.getUniformLocation(this.lineProg, 'uRot'),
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
    if (this.rayCap >= n) return;
    const gl = this.gl;
    this.rayCap = n;
    const floats = n * 24; // 6 * vec4 per ray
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
    if (this.mode !== 'gpu-trace') return;
    const gl = this.gl;
    const { segments, lenses, circles, parabolas, prisms } = compileScenePrimitives(scene, width, height, bounds);
    const lights = scene.lights || [];
    const bandCount = clamp(Math.round(scene.bandCount || 1), 1, 12);
    const continuous = scene.continuousSpectrum !== false && bandCount > 1;
    const bands = continuous ? [] : buildBands(bandCount, scene.dispersionStrength ?? 0.65, !!scene.accurateDispersion);

    const segOff = 0;
    const segLen = Math.min(4096, segments.length);
    const lensOff = segOff + segLen * 5;
    const lensLen = Math.min(64, lenses.length);
    const circOff = lensOff + lensLen * 6;
    const circLen = Math.min(64, circles.length);
    const paraOff = circOff + circLen * 4;
    const paraLen = Math.min(64, parabolas.length);
    const lightOff = paraOff + paraLen * 4;
    const lightLen = Math.min(64, lights.length);
    const prismOff = lightOff + lightLen * 3;
    const prismLen = Math.min(64, prisms.length);
    const bandOff = prismOff + prismLen;
    const bandLen = bands.length;
    const totalTexels = Math.max(1, bandOff + bandLen);

    const texW = this.dataTexW;
    const texH = Math.ceil(totalTexels / texW);
    const data = new Float32Array(texW * texH * 4);
    const put = (idx, a, b, c, d) => {
      const o = idx * 4;
      data[o] = a; data[o + 1] = b; data[o + 2] = c; data[o + 3] = d;
    };

    const INV_BEER_DIST = 1 / 72;
    for (let i = 0; i < segLen; i++) {
      const s = segments[i];
      const flags =
        (s.isBoundary ? 1 : 0) |
        (s.grating ? 2 : 0) |
        (s.sensor ? 4 : 0) |
        (s.bodyType === 'prism' ? 8 : 0) |
        (s.smoothN ? 16 : 0);
      const base = segOff + i * 5;
      put(base, s.x0, s.y0, s.x1, s.y1);
      put(base + 1, s.xn, s.yn, s.ior ?? 1.5, flags);
      put(base + 2, s.d1 ?? 0, s.r2 ?? 0, s.t3 ?? 0, s.gratingLines ?? 600);
      put(base + 3, s.cr ?? 1, s.cg ?? 1, s.cb ?? 1, s.bodyType === 'prism' ? (s.bodyId ?? 0) : -1);
      put(base + 4, s.nx0 ?? s.xn, s.ny0 ?? s.yn, s.nx1 ?? s.xn, s.ny1 ?? s.yn);
    }

    for (let i = 0; i < lensLen; i++) {
      const l = lenses[i];
      const flags = (l.flat ? 1 : 0) | (l.convex ? 2 : 0) | (l.isPlano ? 4 : 0);
      const base = lensOff + i * 6;
      put(base, l.cx, l.cy, l.cos, l.sin);
      put(base + 1, l.a, l.R, l.frontCx, l.backCx);
      put(base + 2, flags, l.frontX ?? -0.5, l.backX ?? 0.5, l.rimX ?? 0);
      put(base + 3, l.frontRimX ?? l.rimX ?? 0, l.ior ?? 1.5, l.d1 ?? 0, l.r2 ?? 0);
      put(base + 4, l.t3 ?? 1, l.cr ?? 1, l.cg ?? 1, l.cb ?? 1);
      const er = l.cr < 0.999 ? -Math.log(Math.max(0.02, l.cr)) * INV_BEER_DIST : 0;
      const eg = l.cg < 0.999 ? -Math.log(Math.max(0.02, l.cg)) * INV_BEER_DIST : 0;
      const eb = l.cb < 0.999 ? -Math.log(Math.max(0.02, l.cb)) * INV_BEER_DIST : 0;
      put(base + 5, er, eg, eb, 0);
    }

    for (let i = 0; i < circLen; i++) {
      const c = circles[i];
      const base = circOff + i * 4;
      put(base, c.cx, c.cy, c.r2sq, c.ior ?? 1.5);
      put(base + 1, c.d1 ?? 0, c.r2 ?? 0, c.t3 ?? 1, 0);
      put(base + 2, c.cr ?? 1, c.cg ?? 1, c.cb ?? 1, 0);
      const er = c.cr < 0.999 ? -Math.log(Math.max(0.02, c.cr)) * INV_BEER_DIST : 0;
      const eg = c.cg < 0.999 ? -Math.log(Math.max(0.02, c.cg)) * INV_BEER_DIST : 0;
      const eb = c.cb < 0.999 ? -Math.log(Math.max(0.02, c.cb)) * INV_BEER_DIST : 0;
      put(base + 3, er, eg, eb, 0);
    }

    for (let i = 0; i < paraLen; i++) {
      const p = parabolas[i];
      const base = paraOff + i * 4;
      put(base, p.cx, p.cy, p.tx, p.ty);
      put(base + 1, p.nx, p.ny, p.a, p.sag);
      put(base + 2, p.k, p.ior ?? 1.5, p.d1 ?? 0, p.r2 ?? 1);
      put(base + 3, p.t3 ?? 1, p.cr ?? 1, p.cg ?? 1, p.cb ?? 1);
    }

    let totalWeight = 0;
    for (let i = 0; i < lightLen; i++) {
      const l = lights[i];
      const w = Math.max(0.05, l.intensity ?? 1);
      totalWeight += w;
      const typeCode = l.type === 'beam' ? 2 : l.type === 'spot' ? 1 : 0;
      const col = l.color || [1, 1, 1];
      const base = lightOff + i * 3;
      put(base, l.x, l.y, typeCode, ((l.angle ?? 0) * Math.PI) / 180);
      put(base + 1, w, ((l.spread ?? 40) * Math.PI) / 180, l.width ?? 100, 0);
      put(base + 2, clamp(col[0], 0, 1), clamp(col[1], 0, 1), clamp(col[2], 0, 1), 0);
    }

    for (let i = 0; i < prismLen; i++) {
      const p = prisms[i];
      const er = p.cr < 0.999 ? -Math.log(Math.max(0.02, p.cr)) * INV_BEER_DIST : 0;
      const eg = p.cg < 0.999 ? -Math.log(Math.max(0.02, p.cg)) * INV_BEER_DIST : 0;
      const eb = p.cb < 0.999 ? -Math.log(Math.max(0.02, p.cb)) * INV_BEER_DIST : 0;
      put(prismOff + i, er, eg, eb, 0);
    }

    for (let i = 0; i < bandLen; i++) {
      const b = bands[i];
      put(bandOff + i, b.color[0], b.color[1], b.color[2], b.lambda);
    }

    gl.bindTexture(gl.TEXTURE_2D, this.dataTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, texW, texH, 0, gl.RGBA, gl.FLOAT, data);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    this.sceneMeta = {
      segOff, segCount: segLen,
      lensOff, lensCount: lensLen,
      circOff, circCount: circLen,
      paraOff, paraCount: paraLen,
      lightOff, lightCount: lightLen,
      prismOff, prismCount: prismLen,
      bandOff,
      bandCount,
      continuous: continuous ? 1 : 0,
      useFresnel: scene.fresnel ? 1 : 0,
      dispersionStrength: scene.dispersionStrength ?? 0.65,
      bgIor: Math.max(1.0, Math.min(2.5, scene.bgIor ?? 1.0)),
      bgDispersion: Math.max(0.0, Math.min(2.0, scene.bgDispersion ?? 0.0)),
      totalWeight,
    };
  }

  clearAccum(zoom = 1) {
    this.raysTraced = 0;
    this.currentZoom = zoom;
    if (this.mode !== 'gpu-trace') return;
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.accumFbo);
    gl.viewport(0, 0, this.width, this.height);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  traceBatch(numRays, cam) {
    if (this.mode !== 'gpu-trace' || !this.sceneMeta || this.sceneMeta.lightCount <= 0 || numRays <= 0) return;
    const gl = this.gl;
    if (this.accumFmt === gl.RGBA16F && this.raysTraced >= MAX_RAYS_16F) return;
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

    for (let bounce = 0; bounce < MAX_BOUNCES; bounce++) {
      // 1. Transform Feedback bounce step (parallel GPU ray tracing, single interleaved buffer)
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
      gl.uniform1i(this.uTrace.lightOff, m.lightOff);
      gl.uniform1i(this.uTrace.lightCount, m.lightCount);
      gl.uniform1i(this.uTrace.prismOff, m.prismOff);
      gl.uniform1i(this.uTrace.prismCount, m.prismCount);
      gl.uniform1f(this.uTrace.totalWeight, m.totalWeight);
      gl.uniform1i(this.uTrace.bounce, bounce);
      gl.uniform1i(this.uTrace.frameSeed, this.frameSeed);
      gl.uniform1i(this.uTrace.bandCount, m.bandCount);
      gl.uniform1i(this.uTrace.continuous, m.continuous);
      gl.uniform1i(this.uTrace.useFresnel, m.useFresnel);
      gl.uniform1f(this.uTrace.dispersionStrength, m.dispersionStrength);
      gl.uniform1f(this.uTrace.bgIor, m.bgIor);
      gl.uniform1f(this.uTrace.bgDispersion, m.bgDispersion);
      gl.uniform1i(this.uTrace.bandOff, m.bandOff);
      gl.uniform3f(this.uTrace.specNorm, SPECTRUM_NORM[0], SPECTRUM_NORM[1], SPECTRUM_NORM[2]);
      gl.uniform1i(this.uTrace.texW, this.dataTexW);

      gl.bindBuffer(gl.ARRAY_BUFFER, null);
      gl.bindVertexArray(inVao);
      gl.bindTransformFeedback(gl.TRANSFORM_FEEDBACK, this.tf);
      gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 0, outBuf);

      gl.enable(gl.RASTERIZER_DISCARD);
      gl.beginTransformFeedback(gl.POINTS);
      gl.drawArrays(gl.POINTS, 0, numRays);
      gl.endTransformFeedback();
      gl.disable(gl.RASTERIZER_DISCARD);

      gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 0, null);
      gl.bindTransformFeedback(gl.TRANSFORM_FEEDBACK, null);
      gl.bindVertexArray(null);

      // 2. Additive hardware line rasterization directly from interleaved TF output buffer
      gl.enable(gl.BLEND);
      gl.useProgram(this.lineProg);
      gl.uniform2f(this.uLine.cam, cam.x, cam.y);
      gl.uniform1f(this.uLine.zoom, cam.zoom);
      gl.uniform1f(this.uLine.rot, cam.rot || 0);
      gl.uniform2f(this.uLine.res, this.width, this.height);
      gl.uniform1f(this.uLine.energyScale, this.energyScale);

      gl.bindVertexArray(outLineVao);
      gl.drawArraysInstanced(gl.LINES, 0, 2, numRays);
      gl.bindVertexArray(null);
      gl.disable(gl.BLEND);

      // Swap ping-pong buffers & VAOs
      const tv = inVao; inVao = nextInVao; nextInVao = tv;
      const tb = outBuf; outBuf = nextOutBuf; nextOutBuf = tb;
      const tl = outLineVao; outLineVao = nextOutLineVao; nextOutLineVao = tl;
    }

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
  presentRGBA(buffer) {
    if (this.mode !== 'cpu-2d' || !this.ctx2d || !this.imageData) return;
    const pixels = new Uint8ClampedArray(buffer);
    if (pixels.length === this.imageData.data.length) {
      this.imageData.data.set(pixels);
      this.ctx2d.putImageData(this.imageData, 0, 0);
    }
  }

  // Execute GPU smoothing + half-res separable Gaussian bloom + tone mapping + gamma
  composite(scene) {
    if (this.mode === 'cpu-2d') return;
    const gl = this.gl;
    if (this.width <= 0 || this.height <= 0) return;

    const exposure = clamp(scene.exposure ?? 0.56, 0, 1);
    const zoomComp = Math.sqrt(clamp(this.currentZoom || 1, 0.25, 6));
    const rays = Math.max(1, this.raysTraced);
    const invEnergy = this.mode === 'gpu-trace' ? 1 / this.energyScale : 1;
    const scale = this.raysTraced > 0 ? (Math.exp(-1.8 + 8.4 * exposure) * zoomComp * invEnergy) / rays : 0;

    const bloom = clamp(scene.bloom ?? 0.15, 0, 1.5);
    const continuous = scene.continuousSpectrum !== false && (scene.bandCount || 1) > 1;
    const smooth = !continuous && scene.accurateDispersion && (scene.bandCount || 1) > 1 ? 1 : 0;
    const toneMap = scene.toneMap === 'aces' ? 2 : scene.toneMap === 'reinhard' ? 1 : 0;
    const invGamma = 1 / clamp(scene.gamma ?? 2.2, 0.8, 3.2);
    const flipY = this.mode === 'gpu-post' ? 1 : 0;

    gl.bindVertexArray(this.emptyVao);
    gl.disable(gl.BLEND);

    if (bloom > 0.005 && this.raysTraced > 0) {
      // Bright pass -> bloomFboA (half resolution)
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.bloomFboA);
      gl.viewport(0, 0, this.bloomW, this.bloomH);
      gl.useProgram(this.brightProg);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.accumTex);
      gl.uniform1i(this.uBright.accum, 0);
      gl.uniform1f(this.uBright.scale, scale);
      gl.uniform1i(this.uBright.smooth, smooth);
      gl.uniform2f(this.uBright.texSize, this.width, this.height);
      gl.drawArrays(gl.TRIANGLES, 0, 3);

      // Horizontal blur A -> B
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.bloomFboB);
      gl.useProgram(this.blurProg);
      gl.bindTexture(gl.TEXTURE_2D, this.bloomTexA);
      gl.uniform1i(this.uBlur.src, 0);
      gl.uniform2f(this.uBlur.dir, 1.5 / this.bloomW, 0);
      gl.drawArrays(gl.TRIANGLES, 0, 3);

      // Vertical blur B -> A
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.bloomFboA);
      gl.bindTexture(gl.TEXTURE_2D, this.bloomTexB);
      gl.uniform2f(this.uBlur.dir, 0, 1.5 / this.bloomH);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }

    // Final tone-map + bloom composite to screen
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, this.width, this.height);
    gl.useProgram(this.compProg);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.accumTex);
    gl.uniform1i(this.uComp.accum, 0);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.bloomTexA);
    gl.uniform1i(this.uComp.bloom, 1);
    gl.uniform1f(this.uComp.scale, scale);
    gl.uniform1f(this.uComp.bloomStrength, bloom > 0.005 ? bloom * 1.45 : 0);
    gl.uniform1f(this.uComp.invGamma, invGamma);
    gl.uniform1i(this.uComp.toneMap, toneMap);
    gl.uniform1i(this.uComp.smooth, smooth);
    gl.uniform1i(this.uComp.flipY, flipY);
    gl.uniform2f(this.uComp.texSize, this.width, this.height);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindVertexArray(null);
  }

  toDataURL(overlayCanvas, scale = 1) {
    const out = document.createElement('canvas');
    out.width = Math.round(this.width * scale);
    out.height = Math.round(this.height * scale);
    const ctx = out.getContext('2d');
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(this.canvas, 0, 0, out.width, out.height);
    if (overlayCanvas) ctx.drawImage(overlayCanvas, 0, 0, out.width, out.height);
    return out.toDataURL('image/png');
  }
}
