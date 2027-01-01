// Photon Lab — Modernized interactive controller (zero jQuery / zero CoffeeScript).

import {
  MATERIAL_PRESETS,
  clamp,
  hexToRgb,
  rgbToHex,
  prismVertices,
  parabolicMirrorPoints,
  circlePerimeterPoints,
  segmentWavyPoints,
  mirrorWavyPoints,
  prismWavyPoints,
  lensWavyPoints,
  shapeWavyData,
  traceInspectorRays,
  compileApertureSegments,
  flattenShapePolyline,
  pointInPoly,
  traceSingleProbeRay,
  encodeSceneHash,
  decodeSceneHash,
} from './optics.js';
import { PRESET_LIST, buildPreset, nextId } from './presets.js';
import { PhotonGPURenderer } from './gpurenderer.js';

// ---- Reusable Bar Slider (strict dragging guard) ----
class BarSlider {
  constructor(el, { min = 0, max = 1, step = 0, value = 0, format = (v) => v.toFixed(2), onBegin, onChange, onEnd } = {}) {
    this.el = el;
    this.fillEl = el.querySelector('.fill');
    this.valEl = el.querySelector('.s-val');
    this.min = min;
    this.max = max;
    this.step = step;
    this.format = format;
    this.onBegin = onBegin || (() => {});
    this.onChange = onChange || (() => {});
    this.onEnd = onEnd || (() => {});
    this.value = value;
    this.dragging = false;

    this.el.title = this.el.title || 'Drag to adjust · Scroll to nudge · Click value to type';
    this.editing = false;

    const updateFromClientX = (clientX) => {
      const rect = this.el.getBoundingClientRect();
      if (rect.width <= 0) return;
      const t = clamp((clientX - rect.left) / rect.width, 0, 1);
      let v = this.min + t * (this.max - this.min);
      if (this.step > 0) v = Math.round(v / this.step) * this.step;
      v = clamp(v, this.min, this.max);
      this.setValue(v);
      this.onChange(v);
    };

    this.el.addEventListener('pointerdown', (e) => {
      if (this.editing) return;
      if (e.button !== 0 && e.pointerType === 'mouse') return;
      e.preventDefault();
      this.dragging = true;
      this.el.classList.add('dragging');
      this.el.setPointerCapture?.(e.pointerId);
      this.onBegin();
      updateFromClientX(e.clientX);
    });
    window.addEventListener('pointermove', (e) => {
      if (!this.dragging) return;
      e.preventDefault();
      updateFromClientX(e.clientX);
    });
    window.addEventListener('pointerup', () => {
      if (!this.dragging) return;
      this.dragging = false;
      this.el.classList.remove('dragging');
      this.onEnd();
    });

    // Wheel micro-stepping on hover (Shift = 10x step)
    this.el.addEventListener('wheel', (e) => {
      if (this.editing) return;
      e.preventDefault();
      e.stopPropagation();
      const baseStep = this.step > 0 ? this.step : (this.max - this.min) / 100;
      const dir = e.deltaY < 0 ? 1 : -1;
      const delta = dir * baseStep * (e.shiftKey ? 10 : 1);
      let v = clamp(this.value + delta, this.min, this.max);
      if (this.step > 0) v = Math.round(v / this.step) * this.step;
      v = clamp(v, this.min, this.max);
      if (Math.abs(v - this.value) < 1e-9) return;
      clearTimeout(this._wheelEndTimer);
      if (!this._wheelStarted) {
        this._wheelStarted = true;
        this.onBegin();
      }
      this.setValue(v);
      this.onChange(v);
      this._wheelEndTimer = setTimeout(() => {
        this._wheelStarted = false;
        this.onEnd();
      }, 260);
    }, { passive: false });

    const openInlineEditor = () => {
      if (this.editing) return;
      this.editing = true;
      this.el.classList.add('editing');
      const input = document.createElement('input');
      input.type = 'text';
      input.inputMode = 'decimal';
      input.className = 'slider-inline-input';
      const decimals = this.step > 0 ? Math.max(0, (String(this.step).split('.')[1] || '').length) : 2;
      input.value = Number(this.value.toFixed(Math.min(4, decimals)));
      this.el.appendChild(input);
      input.focus();
      input.select();
      let done = false;
      const finish = (commit) => {
        if (done) return;
        done = true;
        if (commit) {
          const parsed = parseFloat(input.value);
          if (Number.isFinite(parsed)) {
            let v = clamp(parsed, this.min, this.max);
            if (this.step > 0) v = clamp(Math.round(v / this.step) * this.step, this.min, this.max);
            if (Math.abs(v - this.value) > 1e-9) {
              this.onBegin();
              this.setValue(v);
              this.onChange(v);
              this.onEnd();
            }
          }
        }
        input.remove();
        this.el.classList.remove('editing');
        this.editing = false;
      };
      input.addEventListener('keydown', (ke) => {
        ke.stopPropagation();
        if (ke.key === 'Enter') { ke.preventDefault(); finish(true); }
        else if (ke.key === 'Escape') { ke.preventDefault(); finish(false); }
      });
      input.addEventListener('blur', () => finish(true));
    };

    // Single-click readout to type an exact value
    if (this.valEl) {
      this.valEl.title = 'Click to type exact value';
      this.valEl.addEventListener('pointerdown', (e) => {
        e.stopPropagation();
      });
      this.valEl.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        openInlineEditor();
      });
    }

    // Double-click anywhere on the slider to type an exact value
    this.el.addEventListener('dblclick', (e) => {
      e.preventDefault();
      e.stopPropagation();
      openInlineEditor();
    });

    this.setValue(value);
  }

  setValue(v) {
    this.value = clamp(v, this.min, this.max);
    const t = this.max > this.min ? (this.value - this.min) / (this.max - this.min) : 0;
    this.fillEl.style.width = `${(t * 100).toFixed(2)}%`;
    this.valEl.textContent = this.format(this.value);
  }
}

// Display & GPU raytracing engine lives in ./gpurenderer.js (PhotonGPURenderer)

const SETTINGS_KEY = 'photonlab-settings-v1';
const LAYOUT_KEY = 'photonlab-ui-layout-v1';
const QUALITY_FACTORS = [0.35, 1.0, 2.5];
const BASE_GRID_STEP = 24;
const MIN_ZOOM = 0.15;
const MAX_ZOOM = 8.0;

class PhotonLabApp {
  constructor() {
    this.canvas = document.getElementById('histogramImage');
    this.overlay = document.getElementById('overlayCanvas');
    this.oCtx = this.overlay.getContext('2d');
    this.display = new PhotonGPURenderer(this.canvas);
    this.display.onFallback = () => {
      this.forceCPU = true;
      this.clearBusyStatus();
      this.updateRendererBadge();
      this.restartTrace();
    };
    this.display.onContextLost = () => {
      this.setBusyStatus('WebGL context lost — restoring…');
    };
    this.display.onContextRestored = () => {
      this.clearBusyStatus();
      this.gpuSceneDirty = true;
      this.gpuResetDirty = true;
      this.gpuRenderDirty = true;
      this.updateRendererBadge();
      this.restartTrace();
    };
    this.tooltip = document.getElementById('inspectorTooltip');
    this.hintEl = document.getElementById('canvasHint');
    this.coordsEl = document.getElementById('canvasCoords');
    this.toastEl = document.getElementById('toastBanner');
    this.ctxMenuEl = document.getElementById('canvasCtxMenu');
    this.dropOverlayEl = document.getElementById('dropOverlay');
    this.statusOverlayEl = document.getElementById('canvasStatusOverlay');
    this.statusTextEl = document.getElementById('canvasStatusText');
    this.sensorCard = document.getElementById('sensorPlotCard');
    this.sensorCanvas = document.getElementById('sensorPlotCanvas');
    this.sensorCtx = this.sensorCanvas.getContext('2d');
    this.sensorMeta = document.getElementById('sensorPlotMeta');
    this._toastTimer = null;
    this._exporting = false;

    const cores = navigator.hardwareConcurrency || 4;
    this.numBatchWorkers = Math.min(6, Math.max(2, cores - 1));
    this.forceCPU = false;
    this.gpuFrameActive = false;
    this.lastSensorSampleTs = 0;
    this.sensorPending = false;
    this.gpuSceneDirty = true;
    this.gpuResetDirty = true;
    this.gpuRenderDirty = true;
    this.updateRendererBadge();

    this.settings = {
      theme: 'midnight',
      uiStyle: 'default',
      showStats: true,
      showOutlines: true,
      showGrid: true,
      snapToGrid: false,
      showRayInspector: false,
      multiOrderInspector: false,
      defaultQuality: 2,
    };
    this.loadSettings();

    // Infinite optical bench camera (world coordinates at top-left corner + zoom + rotation in rad)
    this.cam = { x: 0, y: 0, zoom: 1, rot: 0 };

    this.tool = 'segment';
    this.brush = {
      diffuse: 0.0,
      reflective: 0.0,
      transmissive: 1.0,
      ior: 1.517,
      f: 900,
      color: [1, 1, 1],
      gratingLines: 750,
      slits: 2,
      slitWidth: 18,
      slitSpacing: 48,
      probeLambda: 550,
      rippleAmp: 0,
      rippleFreq: 6,
    };

    this.scene = null;
    this.selected = null;
    this.multiSelected = [];
    this.selectedLightId = null;
    this.hoverLightId = null;
    this.hoverEyedropper = null;
    this.probeHover = null;
    this._prevToolBeforeEyedropper = 'segment';
    this.boxSelect = null; // world-space { x0, y0, x1, y1 }
    this.penDraft = null; // { nodes: [{x,y,ix,iy,ox,oy}], hoverStart: false, dragNodeIdx: -1, cursorX, cursorY }
    this.undoStack = [];
    this.redoStack = [];
    this.dragState = null;
    this.inspectorCache = { rays: [], hits: [] };
    this.probeCache = null;
    this.lastSensorData = null;

    this.latestCookie = 1;
    this.speedEstimate = 12000;
    this.raysTraced = 0;
    this.startTime = performance.now();
    this.lastRenderTs = 0;
    this.lastRenderMs = 0;
    this.lastFPS = 0;
    this.needAsyncRender = false;
    this.paused = false;

    this._workerScriptUrl = new URL('./rayworker.js', import.meta.url).href;
    this._opticsScriptUrl = new URL('./optics.js', import.meta.url).href;
    this._classicWorkerUrl = null;
    this._workerFallbackPromise = null;
    this._useClassicWorker = false;
    this._workerFailed = false;
    this.interactive = null;
    this.batchWorkers = [];
    this.panelMode = 'draw';
    this.lastDrawTool = 'segment';
    this._sidebarAnimating = false;
    this._sidebarTimer = null;
    this.uiLayout = this.createDefaultUILayout();
    this.loadUILayout();

    this.initUI();
    this.initDraggableLayout();
    this.applySettings();
    this.applyUILayout();
    this.resize(false);
    this.updateRendererBadge();

    const fromHash = decodeSceneHash(document.location.hash);
    if (fromHash) {
      this.scene = this.normalizeScene(fromHash);
      this.selectFirstLight();
    } else {
      this.scene = buildPreset('blank', this.width, this.height);
      this.scene.quality = this.settings.defaultQuality || 2;
      this.selectFirstLight();
      document.getElementById('presetSelect').value = 'blank';
    }

    this.syncZoomUI();
    this.syncAllControls();
    this.restartTrace();
    this.drawOverlay();

    window.addEventListener('resize', () => {
      this.clampUILayout();
      this.resize(true);
    });
    document.addEventListener('fullscreenchange', () => requestAnimationFrame(() => {
      const fsBtn = document.getElementById('fitHudBtn');
      const isFs = !!document.fullscreenElement;
      if (fsBtn) {
        fsBtn.classList.toggle('active', isFs);
        fsBtn.title = isFs ? 'Exit fullscreen' : 'Toggle fullscreen';
        fsBtn.setAttribute('aria-label', isFs ? 'Exit fullscreen' : 'Toggle fullscreen');
      }
      this.clampUILayout();
      this.resize(true);
    }));
    const workspace = document.getElementById('workspace');
    if (typeof ResizeObserver !== 'undefined') {
      this._resizeObs = new ResizeObserver(() => {
        if (this._sidebarAnimating) return;
        this.clampFloatingOverlays();
        this.resize(true);
      });
      this._resizeObs.observe(workspace);
    }
    this.startGPULoop();
  }

  usingGPUTrace() {
    return !this.forceCPU && this.display.mode === 'gpu-trace';
  }

  updateRendererBadge() {
    const badge = document.getElementById('workerBadge');
    if (!badge) return;
    if (this.usingGPUTrace()) {
      badge.textContent = 'GPU · GL2';
      badge.title = 'Running full WebGL2 GPU raytracer (click to switch to CPU workers)';
    } else if (this.display.mode === 'gpu-post' || (this.forceCPU && this.display.mode !== 'cpu-2d')) {
      badge.textContent = `CPU ${this.numBatchWorkers + 1}t · GL`;
      badge.title = 'CPU workers + GPU post-processing (click to switch)';
    } else {
      badge.textContent = `CPU ${this.numBatchWorkers + 1}t`;
      badge.title = 'Running CPU workers';
    }
  }

  escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  formatCompactCount(n) {
    const v = Number(n);
    if (!Number.isFinite(v) || v < 0) return '0';
    if (v >= 1_000_000_000) return `${(v / 1_000_000_000).toFixed(2)}B`;
    if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
    if (v >= 100_000) return `${Math.round(v / 1_000)}K`;
    if (v >= 10_000) return `${(v / 1_000).toFixed(1)}K`;
    return Math.round(v).toLocaleString();
  }

  setBusyStatus(msg) {
    if (!this.statusOverlayEl) return;
    if (this.statusTextEl) this.statusTextEl.textContent = msg || 'Working…';
    this.statusOverlayEl.hidden = false;
  }

  clearBusyStatus() {
    if (!this.statusOverlayEl) return;
    this.statusOverlayEl.hidden = true;
  }

  syncHistoryButtons() {
    const undoBtn = document.getElementById('undoBtn');
    const redoBtn = document.getElementById('redoBtn');
    if (undoBtn) undoBtn.disabled = !(this.undoStack?.length > 0);
    if (redoBtn) redoBtn.disabled = !(this.redoStack?.length > 0);
  }

  showToast(msg, duration = 1600) {
    if (!this.toastEl) return;
    this.toastEl.textContent = msg;
    this.toastEl.classList.add('visible');
    clearTimeout(this._toastTimer);
    this._toastTimer = setTimeout(() => this.toastEl.classList.remove('visible'), duration);
  }

  toggleRenderer() {
    if (this.display.mode !== 'gpu-trace') return;
    this.forceCPU = !this.forceCPU;
    this.updateRendererBadge();
    this.restartTrace();
    this.showToast(`Renderer: ${this.forceCPU ? 'CPU Workers' : 'WebGL2 GPU'}`);
  }

  startGPULoop() {
    let batchScale = 1.0;
    let lastTraceNow = 0;
    const tick = (now) => {
      if (this.usingGPUTrace() && this.scene && this.width > 0 && this.height > 0) {
        let didWork = false;
        if (this.gpuSceneDirty) {
          this.display.uploadScene(this.scene, this.width, this.height, this.getWorldBounds());
          if (this.display.sceneOverflow?.truncated && !this._warnedSceneOverflow) {
            this._warnedSceneOverflow = true;
            this.showToast('Scene exceeds GPU limit; extra objects skipped', 3200);
          } else if (!this.display.sceneOverflow?.truncated) {
            this._warnedSceneOverflow = false;
          }
          batchScale = 1.0;
          lastTraceNow = 0;
          this.gpuSceneDirty = false;
          this.gpuResetDirty = true;
        }
        if (this.gpuResetDirty) {
          this.display.clearAccum(this.cam.zoom);
          this.raysTraced = 0;
          this.startTime = now;
          this.gpuResetDirty = false;
          this.gpuRenderDirty = true;
        }
        if (!this.paused && !this.reachedRayTarget()) {
          if (lastTraceNow > 0) {
            const dt = now - lastTraceNow;
            if (dt > 36) batchScale = Math.max(0.25, batchScale * 0.78);
            else if (dt < 20) batchScale = Math.min(1.0, batchScale * 1.12);
          }
          const q = this.scene.quality || 2;
          const baseBatch = q === 1 ? 8192 : q === 2 ? 16384 : 32768;
          const batch = Math.max(1024, Math.round(baseBatch * batchScale));
          this.display.traceBatch(batch, this.cam);
          lastTraceNow = now;
          this.raysTraced = this.display.raysTraced;
          this.gpuRenderDirty = true;
          didWork = true;
        } else {
          lastTraceNow = 0;
        }
        if (this.gpuRenderDirty) {
          this.display.composite(this.scene);
          this.gpuRenderDirty = false;
          if (this.lastRenderTs) {
            this.lastRenderMs = Math.round(now - this.lastRenderTs);
            if (this.lastRenderMs > 0) this.lastFPS = Math.round(1000 / this.lastRenderMs);
          }
          this.lastRenderTs = now;
          this.updateStats();
        }
        // Lightweight live Sensor Screen spectrum sampling without slowing down GPU
        if (!this.sensorPending && !this._workerFailed && (didWork || !this.lastSensorData) && now - this.lastSensorSampleTs > 140) {
          const hasSensor = this.scene.segments?.some((s) => s.sensor);
          if (hasSensor) {
            const iw = this.ensureInteractiveWorker();
            if (iw && iw._pending === 0) {
              this.lastSensorSampleTs = now;
              this.sensorPending = true;
              iw._pending++;
              iw.postMessage({
                job: 'sensorOnly',
                cookie: this.latestCookie,
                width: this.width,
                height: this.height,
                numRays: 1200,
                scene: this.scene,
                view: { ...this.cam },
                bounds: this.getWorldBounds(),
              });
            }
          }
        }
      }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }

  // ---- Camera Helpers ----
  screenToWorld(sx, sy) {
    const z = this.cam.zoom;
    const rot = this.cam.rot || 0;
    if (rot === 0) return [this.cam.x + sx / z, this.cam.y + sy / z];
    const hw = this.width * 0.5;
    const hh = this.height * 0.5;
    const wcx = this.cam.x + hw / z;
    const wcy = this.cam.y + hh / z;
    const dx = sx - hw;
    const dy = sy - hh;
    const cs = Math.cos(rot);
    const sn = Math.sin(rot);
    return [wcx + (dx * cs + dy * sn) / z, wcy + (-dx * sn + dy * cs) / z];
  }

  worldToScreen(wx, wy) {
    const z = this.cam.zoom;
    const rot = this.cam.rot || 0;
    if (rot === 0) return [(wx - this.cam.x) * z, (wy - this.cam.y) * z];
    const hw = this.width * 0.5;
    const hh = this.height * 0.5;
    const wcx = this.cam.x + hw / z;
    const wcy = this.cam.y + hh / z;
    const dx = (wx - wcx) * z;
    const dy = (wy - wcy) * z;
    const cs = Math.cos(rot);
    const sn = Math.sin(rot);
    return [hw + dx * cs - dy * sn, hh + dx * sn + dy * cs];
  }

  gridStep() {
    let step = BASE_GRID_STEP;
    while (step * this.cam.zoom < 18) step *= 2;
    while (step * this.cam.zoom > 84) step *= 0.5;
    return step;
  }

  getVisibleWorldRect() {
    const c0 = this.screenToWorld(0, 0);
    const c1 = this.screenToWorld(this.width, 0);
    const c2 = this.screenToWorld(this.width, this.height);
    const c3 = this.screenToWorld(0, this.height);
    return {
      minX: Math.min(c0[0], c1[0], c2[0], c3[0]),
      minY: Math.min(c0[1], c1[1], c2[1], c3[1]),
      maxX: Math.max(c0[0], c1[0], c2[0], c3[0]),
      maxY: Math.max(c0[1], c1[1], c2[1], c3[1]),
    };
  }

  getWorldBounds() {
    const vr = this.getVisibleWorldRect();
    let minX = vr.minX;
    let minY = vr.minY;
    let maxX = vr.maxX;
    let maxY = vr.maxY;
    if (this.scene) {
      for (const l of this.scene.lights) {
        if (l.x < minX) minX = l.x;
        if (l.x > maxX) maxX = l.x;
        if (l.y < minY) minY = l.y;
        if (l.y > maxY) maxY = l.y;
      }
      const expand = (x, y) => {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      };
      for (const s of this.scene.segments) { expand(s.x0, s.y0); expand(s.x1, s.y1); }
      for (const l of this.scene.lenses) { expand(l.x0, l.y0); expand(l.x1, l.y1); }
      for (const p of this.scene.prisms) { expand(p.x0, p.y0); expand(p.x1, p.y1); }
      for (const m of this.scene.mirrors) { expand(m.x0, m.y0); expand(m.x1, m.y1); }
      for (const c of this.scene.circles) { expand(c.cx - c.r, c.cy - c.r); expand(c.cx + c.r, c.cy + c.r); }
      for (const ap of this.scene.apertures || []) { expand(ap.x0, ap.y0); expand(ap.x1, ap.y1); }
      for (const sh of this.scene.shapes || []) {
        for (const n of sh.nodes || []) expand(n.x, n.y);
      }
      if (this.scene.probe?.enabled) expand(this.scene.probe.x, this.scene.probe.y);
    }
    const pad = Math.max(600, Math.max(this.width, this.height) / Math.max(0.2, this.cam.zoom) * 0.5);
    return { minX: minX - pad, minY: minY - pad, maxX: maxX + pad, maxY: maxY + pad };
  }

  zoomAt(sx, sy, nextZoom) {
    const z = clamp(nextZoom, MIN_ZOOM, MAX_ZOOM);
    if (Math.abs(z - this.cam.zoom) < 1e-4) return;
    const [wx, wy] = this.screenToWorld(sx, sy);
    this.cam.zoom = z;
    const rot = this.cam.rot || 0;
    if (rot === 0) {
      this.cam.x = wx - sx / z;
      this.cam.y = wy - sy / z;
    } else {
      const hw = this.width * 0.5;
      const hh = this.height * 0.5;
      const dx = sx - hw;
      const dy = sy - hh;
      const cs = Math.cos(rot);
      const sn = Math.sin(rot);
      const wcx = wx - (dx * cs + dy * sn) / z;
      const wcy = wy - (-dx * sn + dy * cs) / z;
      this.cam.x = wcx - hw / z;
      this.cam.y = wcy - hh / z;
    }
    this.syncZoomUI();
    this.restartTrace();
  }

  setRotation(nextRad) {
    let r = nextRad % (Math.PI * 2);
    if (r > Math.PI) r -= Math.PI * 2;
    if (r <= -Math.PI) r += Math.PI * 2;
    if (Math.abs(r) < 1e-4) r = 0;
    this.cam.rot = r;
    this.syncZoomUI();
    this.restartTrace();
  }

  rotateBy(deltaDeg) {
    this.setRotation((this.cam.rot || 0) + (deltaDeg * Math.PI) / 180);
  }

  resetView({ notify = false } = {}) {
    this.cam.x = 0;
    this.cam.y = 0;
    this.cam.zoom = 1;
    this.cam.rot = 0;
    this.syncZoomUI();
    this.restartTrace();
    if (notify) this.showToast('View reset');
  }

  fitSceneToView() {
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    const expand = (x, y, pad = 0) => {
      if (!Number.isFinite(x) || !Number.isFinite(y)) return;
      if (x - pad < minX) minX = x - pad;
      if (x + pad > maxX) maxX = x + pad;
      if (y - pad < minY) minY = y - pad;
      if (y + pad > maxY) maxY = y + pad;
    };
    const s = this.scene;
    for (const l of s.lights || []) expand(l.x, l.y, Math.max(36, (l.width || 0) * 0.5));
    for (const seg of s.segments || []) { expand(seg.x0, seg.y0, 12); expand(seg.x1, seg.y1, 12); }
    for (const ln of s.lenses || []) { expand(ln.x0, ln.y0, 24); expand(ln.x1, ln.y1, 24); }
    for (const m of s.mirrors || []) { expand(m.x0, m.y0, 24); expand(m.x1, m.y1, 24); }
    for (const ap of s.apertures || []) { expand(ap.x0, ap.y0, 16); expand(ap.x1, ap.y1, 16); }
    for (const c of s.circles || []) expand(c.cx, c.cy, (c.r || 20) + 12);
    for (const p of s.prisms || []) {
      const verts = prismVertices(p);
      if (verts) for (const v of verts) expand(v.x, v.y, 14);
      else { expand(p.x0, p.y0, 14); expand(p.x1, p.y1, 14); }
    }
    for (const sh of s.shapes || []) {
      for (const n of sh.nodes || []) expand(n.x, n.y, 16);
    }
    if (s.probe?.enabled) expand(s.probe.x, s.probe.y, 48);
    if (!Number.isFinite(minX)) { this.resetView({ notify: true }); return; }
    const cx = (minX + maxX) * 0.5;
    const cy = (minY + maxY) * 0.5;
    const bw = Math.max(120, maxX - minX);
    const bh = Math.max(120, maxY - minY);
    const pad = 0.78;
    const z = clamp(Math.min((this.width * pad) / bw, (this.height * pad) / bh), MIN_ZOOM, 3.0);
    this.cam.zoom = z;
    this.cam.x = cx - (this.width * 0.5) / z;
    this.cam.y = cy - (this.height * 0.5) / z;
    this.cam.rot = 0;
    this.syncZoomUI();
    this.restartTrace();
    this.showToast(`Fitted to view (${Math.round(z * 100)}%)`);
  }

  syncZoomUI() {
    document.getElementById('zoomResetBtn').textContent = `${Math.round(this.cam.zoom * 100)}%`;
    const rotBtn = document.getElementById('rotResetBtn');
    if (rotBtn) {
      const deg = ((this.cam.rot || 0) * 180) / Math.PI;
      const label = Math.abs(deg) < 0.05 ? '0°' : `${deg.toFixed(1).replace(/\.0$/, '')}°`;
      rotBtn.textContent = label;
    }
  }

  buildClassicWorkerUrl() {
    if (this._classicWorkerUrl) return Promise.resolve(this._classicWorkerUrl);
    if (this._workerFallbackPromise) return this._workerFallbackPromise;
    this._workerFallbackPromise = (async () => {
      const [opticsRes, workerRes] = await Promise.all([
        fetch(this._opticsScriptUrl, { credentials: 'same-origin' }),
        fetch(this._workerScriptUrl, { credentials: 'same-origin' }),
      ]);
      if (!opticsRes.ok || !workerRes.ok) {
        throw new Error(`HTTP ${opticsRes.status}/${workerRes.status}`);
      }
      const opticsSrc = (await opticsRes.text())
        .replace(/^export\s+(?=(?:const|let|var|function|class)\b)/gm, '');
      const workerSrc = (await workerRes.text())
        .replace(/^import\s+\{[\s\S]*?\}\s+from\s+['"]\.\/optics\.js['"];?\s*/m, '');
      const combined = `'use strict';\n${opticsSrc}\n\n${workerSrc}\n`;
      const blob = new Blob([combined], { type: 'text/javascript' });
      this._classicWorkerUrl = URL.createObjectURL(blob);
      return this._classicWorkerUrl;
    })();
    return this._workerFallbackPromise;
  }

  activateClassicWorkerFallback() {
    if (this._workerFallbackPromise || this._workerFailed) return;
    this._useClassicWorker = true;
    this.buildClassicWorkerUrl()
      .then(() => {
        if (this.interactive && this.interactive._dead) this.interactive = null;
        this.batchWorkers = this.batchWorkers.filter((bw) => !bw._dead);
        this.sensorPending = false;
        if (!this.usingGPUTrace()) {
          const iw = this.ensureInteractiveWorker();
          if (iw && iw._pending === 0) this.sendFirstTrace();
        }
      })
      .catch((err) => {
        this._workerFailed = true;
        this.sensorPending = false;
        console.error('[Worker Fallback Failed]', err?.message || String(err));
        if (!this._warnedWorkerFail) {
          this._warnedWorkerFail = true;
          this.showToast(
            this.usingGPUTrace()
              ? 'Sensor worker unavailable; GPU view continues'
              : 'Background raytracing workers unavailable',
            3600
          );
        }
        this.drawSensorPlot();
      });
  }

  spawnWorker(role = 'batch') {
    if (this._workerFailed) return null;
    const isClassic = this._useClassicWorker && !!this._classicWorkerUrl;
    const w = isClassic
      ? new Worker(this._classicWorkerUrl)
      : new Worker(this._workerScriptUrl, { type: 'module' });
    w._role = role;
    w._pending = 0;
    w._cookie = 0;
    w._alive = false;
    w._dead = false;
    w.addEventListener('error', (e) => {
      e.preventDefault?.();
      w._pending = 0;
      if (role === 'interactive') this.sensorPending = false;
      const detail =
        e?.message ||
        e?.error?.message ||
        (e?.filename ? `${e.filename}:${e.lineno || 0}` : '') ||
        '';
      if (!w._alive && !isClassic) {
        // Module workers can fail under strict iframe/proxy policies or transient load errors;
        // switch cleanly to a self-contained classic Blob worker instead of logging "undefined".
        w._dead = true;
        try { w.terminate(); } catch { /* ignore */ }
        if (this.interactive === w) this.interactive = null;
        this.batchWorkers = this.batchWorkers.filter((bw) => bw !== w);
        this.activateClassicWorkerFallback();
        return;
      }
      console.error('[Worker Error]', detail || `${isClassic ? 'Classic' : 'Module'} worker failed to run`);
      w._dead = true;
      try { w.terminate(); } catch { /* ignore */ }
      if (this.interactive === w) this.interactive = null;
      this.batchWorkers = this.batchWorkers.filter((bw) => bw !== w);
      if (role === 'interactive' && !this.batchWorkers.length && isClassic) {
        this._workerFailed = true;
      }
      if (!this._warnedWorkerError) {
        this._warnedWorkerError = true;
        this.showToast('A background raytracing worker stopped', 3000);
      }
      if (role === 'interactive') this.drawSensorPlot();
    });
    w.addEventListener('message', (e) => this.onWorkerMessage(w, e.data));
    return w;
  }

  ensureInteractiveWorker() {
    if (this._workerFailed) return null;
    if (this._useClassicWorker && !this._classicWorkerUrl) return null;
    if (!this.interactive || this.interactive._dead) {
      this.interactive = this.spawnWorker('interactive');
    }
    return this.interactive;
  }

  ensureBatchWorkers() {
    if (this._workerFailed) return [];
    if (this._useClassicWorker && !this._classicWorkerUrl) return [];
    this.batchWorkers = this.batchWorkers.filter((bw) => bw && !bw._dead);
    while (this.batchWorkers.length < this.numBatchWorkers) {
      const bw = this.spawnWorker('batch');
      if (!bw) break;
      this.batchWorkers.push(bw);
    }
    return this.batchWorkers;
  }

  reachedRayTarget() {
    const target = this.scene?.maxRays || 0;
    return target > 0 && this.raysTraced >= target;
  }

  onWorkerMessage(w, msg) {
    w._alive = true;
    if (msg.job === 'error') {
      console.error('[Worker Job Error]', msg.error, msg.stack);
      w._pending = Math.max(0, w._pending - 1);
      if (w === this.interactive) this.sensorPending = false;
      if (!this._warnedWorkerJobError) {
        this._warnedWorkerJobError = true;
        this.showToast('Background raytracing error — try reloading preset', 3000);
      }
      if (w === this.interactive) this.drawSensorPlot();
      return;
    }
    w._pending = Math.max(0, w._pending - 1);
    w._cookie = msg.cookie;

    if (msg.job === 'sensorOnly') {
      this.sensorPending = false;
      if (msg.cookie === this.latestCookie && msg.sensors !== undefined) {
        this.lastSensorData = msg.sensors;
        this.drawSensorPlot();
      }
      return;
    }

    if (msg.job === 'firstTrace' || msg.job === 'render') {
      if (msg.cookie === this.latestCookie && !this.usingGPUTrace()) {
        this.raysTraced = msg.raysTraced;
        if (msg.rawHDR && msg.rgbBuf && this.display.mode === 'gpu-post') {
          this.display.uploadLinearRGB(new Float32Array(msg.rgbBuf), this.width, this.height, msg.raysTraced, msg.zoom || this.cam.zoom);
          this.display.composite(this.scene);
        } else if (msg.pixels) {
          this.display.presentRGBA(msg.pixels, !!this.scene.invertColors);
        }
        if (msg.sensors !== undefined) {
          this.lastSensorData = msg.sensors;
          this.drawSensorPlot();
        }
        const now = performance.now();
        if (this.lastRenderTs) {
          this.lastRenderMs = Math.round(now - this.lastRenderTs);
          if (this.lastRenderMs > 0) this.lastFPS = Math.round(1000 / this.lastRenderMs);
        }
        this.lastRenderTs = now;
        const elapsed = (now - this.startTime) * 1e-3;
        if (elapsed > 0.6 && this.raysTraced > 0) {
          const speed = this.raysTraced / elapsed;
          this.speedEstimate += (speed - this.speedEstimate) * 0.15;
        }
        this.updateStats();
      }
    } else if (msg.job === 'trace') {
      if (msg.cookie === this.latestCookie && !this.usingGPUTrace()) {
        const iw = this.ensureInteractiveWorker();
        if (iw) {
          const transfers = [msg.rgbBuf];
          for (const item of msg.sensorArr || []) transfers.push(item.buf);
          iw.postMessage(
            {
              job: 'accumulate',
              cookie: msg.cookie,
              numRays: msg.numRays,
              rgbBuf: msg.rgbBuf,
              sensorArr: msg.sensorArr,
              width: msg.width,
              height: msg.height,
              zoom: msg.zoom,
            },
            transfers
          );
          this.requestRender();
        }
      }
    }

    if (this.usingGPUTrace()) return;
    const iw = this.ensureInteractiveWorker();
    if (!iw) return;
    if (iw._pending === 0 && iw._cookie < this.latestCookie) {
      this.sendFirstTrace();
    } else if (iw._pending === 0 && this.needAsyncRender) {
      this.requestRender();
    } else if (iw._pending === 0 && !this.paused && !this.reachedRayTarget()) {
      this.startBatchJobs();
    }
  }

  restartTrace() {
    if (!this.scene || this.width <= 0 || this.height <= 0) return;
    this.latestCookie++;
    this.startTime = performance.now();
    this.raysTraced = 0;
    this.lastSensorData = null;
    this.sensorPending = false;
    this.gpuSceneDirty = true;
    this.gpuResetDirty = true;
    this.gpuRenderDirty = true;
    this.updateInspectorCache();
    this.drawOverlay();
    this.drawSensorPlot();
    if (!this.usingGPUTrace()) {
      const iw = this.ensureInteractiveWorker();
      if (iw && iw._pending === 0) {
        this.sendFirstTrace();
      }
    }
  }

  sendFirstTrace() {
    if (this.usingGPUTrace()) return;
    const iw = this.ensureInteractiveWorker();
    if (!iw) return;
    const qf = QUALITY_FACTORS[(this.scene.quality || 2) - 1] || 1;
    const numRays = Math.max(160, Math.round((this.speedEstimate / 26) * qf));
    iw._pending++;
    iw.postMessage({
      job: 'firstTrace',
      cookie: this.latestCookie,
      width: this.width,
      height: this.height,
      numRays,
      scene: this.scene,
      view: { ...this.cam },
      bounds: this.getWorldBounds(),
      rawHDR: this.display.mode === 'gpu-post',
    });
  }

  requestRender() {
    if (!this.scene || this.width <= 0 || this.height <= 0) return;
    if (this.usingGPUTrace()) {
      this.gpuRenderDirty = true;
      return;
    }
    if (this.display.mode === 'cpu-2d') {
      this.display.presentRGBA(null, !!this.scene.invertColors);
    }
    const iw = this.ensureInteractiveWorker();
    if (!iw) return;
    if (iw._pending === 0) {
      iw._pending++;
      this.needAsyncRender = false;
      iw.postMessage({
        job: 'render',
        cookie: this.latestCookie,
        scene: this.scene,
        rawHDR: this.display.mode === 'gpu-post',
      });
    } else {
      this.needAsyncRender = true;
    }
  }

  startBatchJobs() {
    if (this.usingGPUTrace() || this.paused || this.reachedRayTarget()) return;
    const qf = QUALITY_FACTORS[(this.scene.quality || 2) - 1] || 1;
    const numRays = Math.round(
      clamp((this.raysTraced * 0.14 + this.speedEstimate * 0.12) * qf, 250 * qf, 18000 * qf)
    );
    const bounds = this.getWorldBounds();
    const view = { ...this.cam };
    for (const w of this.ensureBatchWorkers()) {
      if (w._pending > 0) continue;
      w._pending++;
      w.postMessage({
        job: 'trace',
        cookie: this.latestCookie,
        width: this.width,
        height: this.height,
        numRays,
        scene: this.scene,
        view,
        bounds,
      });
    }
  }

  resize(retrace = true) {
    const rect = document.getElementById('workspace').getBoundingClientRect();
    const w = Math.max(100, Math.floor(rect.width));
    const h = Math.max(100, Math.floor(rect.height));
    if (w === this.width && h === this.height) return;
    this.width = w;
    this.height = h;
    this.display.resize(w, h);
    this.overlay.width = w;
    this.overlay.height = h;
    if (this.scene && retrace) {
      this.restartTrace();
    }
  }

  normalizeLight(l, i = 0) {
    const fin = (v, fb = 0) => (Number.isFinite(Number(v)) ? Number(v) : fb);
    const col = Array.isArray(l?.color) ? l.color : [1, 1, 1];
    return {
      id: typeof l?.id === 'string' && l.id ? l.id.slice(0, 64) : nextId('light' + i),
      type: l?.type === 'beam' || l?.type === 'spot' ? l.type : 'point',
      x: clamp(fin(l?.x, this.cam.x + (this.width * 0.5) / this.cam.zoom), -1e5, 1e5),
      y: clamp(fin(l?.y, this.cam.y + (this.height * 0.5) / this.cam.zoom), -1e5, 1e5),
      angle: clamp(fin(l?.angle, 0), -3600, 3600),
      spread: clamp(fin(l?.spread, 40), 0, 360),
      width: clamp(fin(l?.width, 100), 0, 10000),
      color: [clamp(col[0] ?? 1, 0, 1), clamp(col[1] ?? 1, 0, 1), clamp(col[2] ?? 1, 0, 1)],
      intensity: clamp(fin(l?.intensity, 1), 0.05, 20),
    };
  }

  normalizeScene(s) {
    const safe = s && typeof s === 'object' ? s : {};
    const fin = (v, fb = 0) => (Number.isFinite(Number(v)) ? Number(v) : fb);
    const arr = (a, max) => (Array.isArray(a) ? a.slice(0, max) : []);
    const col3 = (c) => (Array.isArray(c) ? [clamp(c[0] ?? 1, 0, 1), clamp(c[1] ?? 1, 0, 1), clamp(c[2] ?? 1, 0, 1)] : [1, 1, 1]);
    const safeId = (id, prefix) => (typeof id === 'string' && id ? id.slice(0, 64) : nextId(prefix));
    const safeCoord = (v, fb = 0) => clamp(fin(v, fb), -1e5, 1e5);
    const segObj = (o, prefix) => ({
      ...o,
      id: safeId(o.id, prefix),
      x0: safeCoord(o.x0), y0: safeCoord(o.y0),
      x1: safeCoord(o.x1), y1: safeCoord(o.y1),
      diffuse: clamp(o.diffuse ?? 0, 0, 1),
      reflective: clamp(o.reflective ?? 0, 0, 1),
      transmissive: clamp(o.transmissive ?? 0, 0, 1),
      ior: clamp(o.ior ?? 1.5, 1.0, 2.5),
      gratingLines: clamp(fin(o.gratingLines, 600), 50, 2400),
      color: col3(o.color),
      rippleAmp: clamp(o.rippleAmp ?? 0, 0, 1),
      rippleFreq: clamp(o.rippleFreq ?? 6, 0.01, 25),
    });
    return {
      lights: arr(safe.lights, 64).map((l, i) => this.normalizeLight(l, i)),
      segments: arr(safe.segments, 2000).map((o) => segObj(o || {}, 'seg')),
      lenses: arr(safe.lenses, 64).map((o) => ({
        ...segObj(o || {}, 'lens'),
        shape: o?.shape === 'plano' ? 'plano' : 'bi',
        r: clamp(fin(o?.r, 16), 2, 1000),
        f: clamp(fin(o?.f, 800), -5000, 5000),
      })),
      prisms: arr(safe.prisms, 64).map((o) => segObj(o || {}, 'prism')),
      mirrors: arr(safe.mirrors, 64).map((o) => ({
        ...segObj(o || {}, 'mirror'),
        f: clamp(fin(o?.f, 600), -5000, 5000),
      })),
      circles: arr(safe.circles, 64).map((o) => ({
        ...(o || {}),
        id: safeId(o?.id, 'circle'),
        cx: safeCoord(o?.cx), cy: safeCoord(o?.cy),
        r: clamp(fin(o?.r, 40), 2, 5000),
        diffuse: clamp(o?.diffuse ?? 0, 0, 1),
        reflective: clamp(o?.reflective ?? 0, 0, 1),
        transmissive: clamp(o?.transmissive ?? 1, 0, 1),
        ior: clamp(o?.ior ?? 1.52, 1.0, 2.5),
        color: col3(o?.color),
        rippleAmp: clamp(o?.rippleAmp ?? 0, 0, 1),
        rippleFreq: clamp(o?.rippleFreq ?? 6, 0.01, 25),
      })),
      apertures: arr(safe.apertures, 32).map((o) => ({
        ...(o || {}),
        id: safeId(o?.id, 'ap'),
        x0: safeCoord(o?.x0), y0: safeCoord(o?.y0),
        x1: safeCoord(o?.x1), y1: safeCoord(o?.y1),
        slits: clamp(Math.round(fin(o?.slits, 2)), 1, 12),
        slitWidth: clamp(fin(o?.slitWidth, 18), 2, 400),
        slitSpacing: clamp(fin(o?.slitSpacing, 48), 4, 600),
        color: col3(o?.color),
      })),
      shapes: arr(safe.shapes, 128).map((o) => ({
        ...(o || {}),
        id: safeId(o?.id, 'shape'),
        closed: !!o?.closed,
        ior: clamp(o?.ior ?? 1.517, 1.0, 2.5),
        diffuse: clamp(o?.diffuse ?? 0, 0, 1),
        reflective: clamp(o?.reflective ?? 0, 0, 1),
        transmissive: clamp(o?.transmissive ?? 1, 0, 1),
        rippleAmp: clamp(o?.rippleAmp ?? 0, 0, 1),
        rippleFreq: clamp(o?.rippleFreq ?? 6, 0.01, 25),
        color: col3(o?.color),
        nodes: arr(o?.nodes, 512).map((n) => ({
          x: safeCoord(n?.x), y: safeCoord(n?.y),
          ix: clamp(fin(n?.ix, 0), -1e4, 1e4), iy: clamp(fin(n?.iy, 0), -1e4, 1e4),
          ox: clamp(fin(n?.ox, 0), -1e4, 1e4), oy: clamp(fin(n?.oy, 0), -1e4, 1e4),
        })),
      })),
      probe: safe.probe && safe.probe.enabled ? {
        enabled: true,
        x: safeCoord(safe.probe.x),
        y: safeCoord(safe.probe.y),
        angle: clamp(fin(safe.probe.angle, 0), -3600, 3600),
        lambda: clamp(safe.probe.lambda ?? 550, 400, 700),
      } : null,
      exposure: clamp(safe.exposure ?? 0.62, 0, 1),
      bgIor: clamp(safe.bgIor ?? 1.0, 1.0, 2.5),
      bgDispersion: clamp(safe.bgDispersion ?? 0.0, 0.0, 2.0),
      colorSplitting: safe.colorSplitting !== undefined ? !!safe.colorSplitting : (safe.bandCount ?? 10) > 1,
      dispersionStrength: clamp(safe.dispersionStrength ?? 0.9, 0, 2),
      spectrumBlend: clamp(safe.spectrumBlend ?? 0.5, 0, 1),
      fresnel: safe.fresnel !== undefined ? !!safe.fresnel : true,
      toneMap: safe.toneMap === 'linear' || safe.toneMap === 'reinhard' || safe.toneMap === 'aces' ? safe.toneMap : 'aces',
      gamma: clamp(safe.gamma ?? 2.2, 0.8, 3.2),
      bloom: clamp(safe.bloom ?? 0.25, 0, 1.5),
      quality: clamp(Math.round(fin(safe.quality, 2)), 1, 3),
      maxRays: clamp(Math.round(fin(safe.maxRays, 0)), 0, 2000000),
      maxBounces: clamp(Math.round(fin(safe.maxBounces, 64)), 8, 128),
      invertColors: !!safe.invertColors,
    };
  }

  selectFirstLight() {
    this.selectedLightId = this.scene.lights[0]?.id ?? null;
  }

  getSelectedLight() {
    return this.scene.lights.find((l) => l.id === this.selectedLightId) || this.scene.lights[0] || null;
  }

  findObject(ref) {
    if (!ref) return null;
    if (ref.kind === 'probe') return this.scene.probe?.enabled ? this.scene.probe : null;
    const map = {
      light: this.scene.lights,
      segment: this.scene.segments,
      lens: this.scene.lenses,
      prism: this.scene.prisms,
      mirror: this.scene.mirrors,
      circle: this.scene.circles,
      aperture: this.scene.apertures,
      shape: this.scene.shapes,
    };
    return (map[ref.kind] || []).find((o) => o.id === ref.id) || null;
  }

  getSelectedObject() {
    return this.findObject(this.selected);
  }

  isRefSelected(kind, id) {
    if (this.selected?.kind === kind && this.selected.id === id) return true;
    return this.multiSelected.some((r) => r.kind === kind && r.id === id);
  }

  clearSelection() {
    this.selected = null;
    this.multiSelected = [];
    this.syncLightControls();
    this.syncSelectionUI();
    this.drawOverlay();
  }

  checkpoint() {
    this.redoStack.length = 0;
    try {
      const snap = structuredClone(this.scene);
      const size = JSON.stringify(snap).length;
      this.undoStack.push(snap);
      if (!this._undoSizes) this._undoSizes = [];
      this._undoSizes.push(size);
      let total = this._undoSizes.reduce((a, b) => a + b, 0);
      while (this.undoStack.length > 60 || (total > 4_000_000 && this.undoStack.length > 1)) {
        this.undoStack.shift();
        total -= this._undoSizes.shift() || 0;
      }
    } catch { /* ignore out-of-memory clone */ }
    this.syncHistoryButtons();
  }

  undo() {
    if (!this.undoStack.length) { this.showToast('Nothing to undo'); this.syncHistoryButtons(); return; }
    this.redoStack.push(structuredClone(this.scene));
    this.scene = this.undoStack.pop();
    if (this._undoSizes?.length) this._undoSizes.pop();
    if (!this.getSelectedObject()) this.selected = null;
    this.multiSelected = this.multiSelected.filter((r) => this.findObject(r));
    if (!this.getSelectedLight()) this.selectFirstLight();
    this.syncAllControls();
    this.updateHash();
    this.restartTrace();
    this.showToast('Undid last change');
  }

  redo() {
    if (!this.redoStack.length) { this.showToast('Nothing to redo'); this.syncHistoryButtons(); return; }
    this.undoStack.push(structuredClone(this.scene));
    if (this._undoSizes) this._undoSizes.push(JSON.stringify(this.scene).length);
    this.scene = this.redoStack.pop();
    if (!this.getSelectedObject()) this.selected = null;
    this.multiSelected = this.multiSelected.filter((r) => this.findObject(r));
    if (!this.getSelectedLight()) this.selectFirstLight();
    this.syncAllControls();
    this.updateHash();
    this.restartTrace();
    this.showToast('Redid change');
  }

  updateHash() {
    try {
      const h = encodeSceneHash(this.scene);
      if (h && h.length < 18000) history.replaceState(null, '', '#' + h);
    } catch { /* ignore */ }
  }

  loadSettings() {
    try {
      const raw = localStorage.getItem(SETTINGS_KEY);
      if (raw) Object.assign(this.settings, JSON.parse(raw));
    } catch { /* ignore */ }
    const allowedThemes = ['midnight', 'dark', 'sunset', 'ocean', 'forest'];
    if (!allowedThemes.includes(this.settings.theme)) {
      this.settings.theme = 'midnight';
    }
  }

  saveSettings() {
    try {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify(this.settings));
    } catch { /* ignore */ }
  }

  applySettings() {
    const allowedThemes = ['midnight', 'dark', 'sunset', 'ocean', 'forest'];
    if (!allowedThemes.includes(this.settings.theme)) this.settings.theme = 'midnight';
    document.body.className = `theme-${this.settings.theme} ui-${this.settings.uiStyle}`;
    document.getElementById('themeSelect').value = this.settings.theme;
    document.getElementById('uiStyleSelect').value = this.settings.uiStyle;
    document.getElementById('defaultQualitySelect').value = String(this.settings.defaultQuality);
    document.getElementById('toggleStats').checked = this.settings.showStats;
    document.getElementById('toggleOutlines').checked = this.settings.showOutlines;
    document.getElementById('toggleGrid').checked = this.settings.showGrid;
    document.getElementById('toggleSnap').checked = !!this.settings.snapToGrid;
    document.getElementById('toggleRayInspector').checked = this.settings.showRayInspector;
    document.getElementById('inspectorHudBtn').classList.toggle('active', this.settings.showRayInspector);
    const moChk = document.getElementById('toggleMultiOrder');
    const moLbl = document.getElementById('multiOrderLabel');
    if (moChk) {
      moChk.checked = !!this.settings.multiOrderInspector;
      moChk.disabled = !this.settings.showRayInspector;
    }
    if (moLbl) moLbl.classList.toggle('controls-disabled', !this.settings.showRayInspector);
    document.getElementById('statsBar').style.display = this.settings.showStats ? 'flex' : 'none';
    requestAnimationFrame(() => this.resize(true));
  }

  setPanelMode(mode, { openSidebar = true, syncTool = true } = {}) {
    this.panelMode = mode;
    if (openSidebar) this.toggleSidebar(true);
    if (syncTool) {
      if (mode === 'select' && this.tool !== 'select') {
        this.setTool('select', { skipModeSwitch: true });
      } else if (mode === 'draw' && (this.tool === 'select' || this.tool === 'light' || this.tool === 'laser')) {
        this.setTool(this.lastDrawTool || 'segment', { skipModeSwitch: true });
      }
    }
    this.syncModeTabs();
    this.syncContextPanel();
  }

  syncModeTabs() {
    document.querySelectorAll('.mode-btn').forEach((btn) => {
      const active = btn.dataset.mode === this.panelMode;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', String(active));
    });
  }

  setTool(t, { skipModeSwitch = false } = {}) {
    if (this.tool === 'shape' && t !== 'shape' && this.penDraft) {
      this.penDraft = null;
    }
    if (t === 'eyedropper' && this.tool !== 'eyedropper') {
      this._prevToolBeforeEyedropper = this.tool || 'segment';
    }
    if (t !== 'eyedropper' && this.hoverEyedropper) {
      this.hoverEyedropper = null;
      this.tooltip.style.display = 'none';
    }
    this.tool = t;
    const isDrawTool =
      t === 'segment' || t === 'lens' || t === 'plano' || t === 'prism' ||
      t === 'mirror' || t === 'circle' || t === 'shape' || t === 'grating' ||
      t === 'aperture' || t === 'sensor';
    if (isDrawTool) this.lastDrawTool = t;
    if (!skipModeSwitch && t !== 'eyedropper') {
      if (t === 'select') this.panelMode = 'select';
      else if (t === 'light' || t === 'laser') this.panelMode = 'lights';
      else if (isDrawTool) this.panelMode = 'draw';
      this.syncModeTabs();
    }
    document.querySelectorAll('[data-tool]').forEach((b) => {
      b.classList.toggle('active', b.dataset.tool === t);
    });
    const eyeBtn = document.getElementById('eyedropperBtn');
    if (eyeBtn) eyeBtn.classList.toggle('active', t === 'eyedropper');
    const hints = {
      select: 'Select: click/box-select · drag handles, Bezier nodes & laser · Wheel zooms · R-drag pans',
      segment: 'Line: drag wall/mirror/filter · Shift snaps 5° · R-drag pans',
      lens: 'Bi-Lens: drag aperture · drag focus ♦ to bend curvature · R-drag pans',
      plano: 'Plano Lens: drag aperture · R flips flat/curved face · R-drag pans',
      prism: 'Prism: drag base edge to place equilateral glass prism',
      mirror: 'Parabolic Mirror: drag aperture · drag focus ♦ for focal length',
      circle: 'Circle: drag outward from center to place glass bubble',
      grating: 'Grating: drag diffraction grating · tune Lines/mm in Draw',
      sensor: 'Sensor Screen: drag to place & plot live RGB spectrum graph',
      aperture: 'Aperture: drag multi-slit blocker · tune Slits/Width/Spacing in Draw',
      shape: 'Pen: click corner · drag Bezier curve · click start node to close · Enter finish · Backspace undo · Esc cancel',
      laser: 'Laser Probe: drag to place & aim precision ray · Shift snaps 5°',
      light: 'Light: click anywhere to place a light source (point/spot/beam)',
      eyedropper: 'Eyedropper: Click an optic to apply its material to selected (or sample if none selected) · Esc cancels',
    };
    this.hintEl.textContent = hints[t] || '';
    this.overlay.parentElement.style.cursor = t === 'select' ? 'default' : 'crosshair';
    this.syncSelectionUI();
    this.drawOverlay();
  }

  // ---- UI Wiring ----
  initUI() {
    document.querySelectorAll('.section-header').forEach((hdr) => {
      hdr.addEventListener('click', () => hdr.closest('.section').classList.toggle('collapsed'));
    });

    const presetSel = document.getElementById('presetSelect');
    const presetGroups = [];
    const presetMap = new Map();
    for (const p of PRESET_LIST) {
      const g = p.group || '';
      if (!presetMap.has(g)) {
        const arr = [];
        presetMap.set(g, arr);
        presetGroups.push([g, arr]);
      }
      presetMap.get(g).push(p);
    }
    presetSel.innerHTML = presetGroups.map(([g, items]) => {
      const opts = items.map((p) => `<option value="${p.id}">${p.label}</option>`).join('');
      return g ? `<optgroup label="${g}">${opts}</optgroup>` : opts;
    }).join('');
    presetSel.addEventListener('change', () => {
      this.checkpoint();
      this.cam = { x: 0, y: 0, zoom: 1, rot: 0 };
      this.syncZoomUI();
      this.penDraft = null;
      this.scene = this.normalizeScene(buildPreset(presetSel.value, this.width, this.height));
      this.selected = null;
      this.multiSelected = [];
      this.probeCache = null;
      this.probeHover = null;
      this.tooltip.style.display = 'none';
      this.selectFirstLight();
      this.syncAllControls();
      this.updateHash();
      this.restartTrace();
    });

    document.getElementById('undoBtn').addEventListener('click', () => this.undo());
    document.getElementById('redoBtn').addEventListener('click', () => this.redo());
    document.getElementById('clearBtn').addEventListener('click', () => {
      this.checkpoint();
      this.penDraft = null;
      this.scene.segments = [];
      this.scene.lenses = [];
      this.scene.prisms = [];
      this.scene.mirrors = [];
      this.scene.circles = [];
      this.scene.apertures = [];
      this.scene.shapes = [];
      this.scene.probe = null;
      this.probeCache = null;
      this.probeHover = null;
      this.tooltip.style.display = 'none';
      this.scene.lights = [this.normalizeLight({ type: 'point' })];
      this.selected = null;
      this.multiSelected = [];
      this.selectFirstLight();
      document.getElementById('presetSelect').value = 'blank';
      this.syncAllControls();
      this.updateHash();
      this.restartTrace();
      this.showToast('Scene cleared');
    });

    document.getElementById('workerBadge').addEventListener('click', () => this.toggleRenderer());

    const exportMenuBtn = document.getElementById('exportMenuBtn');
    const exportMenu = document.getElementById('exportMenu');
    const closeExportMenu = () => {
      exportMenu.classList.remove('open');
      exportMenuBtn.setAttribute('aria-expanded', 'false');
    };
    const positionExportMenu = () => {
      const r = exportMenuBtn.getBoundingClientRect();
      const menuW = 212;
      const left = Math.max(8, Math.min(window.innerWidth - menuW - 8, r.left));
      exportMenu.style.top = `${r.bottom + 5}px`;
      exportMenu.style.left = `${left}px`;
    };
    exportMenuBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const willOpen = !exportMenu.classList.contains('open');
      if (willOpen) positionExportMenu();
      const hasSensor = !!this.scene?.segments?.some((s) => s.sensor);
      document.getElementById('expCsvBtn').disabled = !hasSensor;
      exportMenu.classList.toggle('open', willOpen);
      exportMenuBtn.setAttribute('aria-expanded', String(willOpen));
    });
    window.addEventListener('resize', closeExportMenu);
    document.querySelector('.tb-scroll')?.addEventListener('scroll', closeExportMenu);
    document.addEventListener('click', (e) => {
      if (!exportMenu.contains(e.target) && e.target !== exportMenuBtn) closeExportMenu();
    });
    document.getElementById('expPng1Btn').addEventListener('click', () => { this.exportPNG(1); closeExportMenu(); });
    document.getElementById('expPng2Btn').addEventListener('click', () => { this.exportPNG(2); closeExportMenu(); });
    document.getElementById('expPng4Btn')?.addEventListener('click', () => { this.exportPNG(4); closeExportMenu(); });
    document.getElementById('expSvgBtn').addEventListener('click', () => { this.exportSVG(); closeExportMenu(); });
    document.getElementById('expJsonBtn').addEventListener('click', () => { this.exportJSON(); closeExportMenu(); });
    document.getElementById('expCsvBtn').addEventListener('click', () => { this.exportSensorCSV(); closeExportMenu(); });
    document.getElementById('expLinkBtn').addEventListener('click', async () => {
      const btn = document.getElementById('expLinkBtn');
      const ok = await this.copyShareLink();
      const orig = btn.innerHTML;
      btn.innerHTML = ok ? '<span>Copied link!</span><kbd>OK</kbd>' : '<span>Hash updated</span><kbd>URL</kbd>';
      setTimeout(() => { btn.innerHTML = orig; closeExportMenu(); }, 700);
    });
    const importSceneText = (text) => {
      try {
        if (typeof text !== 'string' || text.length > 5_000_000) {
          this.showToast('Scene file too large (max 5 MB)');
          return;
        }
        const parsed = JSON.parse(text);
        if (!parsed || typeof parsed !== 'object') {
          this.showToast('Invalid scene JSON');
          return;
        }
        this.checkpoint();
        this.cam = { x: 0, y: 0, zoom: 1, rot: 0 };
        this.syncZoomUI();
        this.scene = this.normalizeScene(parsed.scene || parsed);
        this.selected = null;
        this.multiSelected = [];
        this.probeCache = null;
        this.tooltip.style.display = 'none';
        this.selectFirstLight();
        this.syncAllControls();
        this.updateHash();
        this.restartTrace();
        this.showToast('Imported scene');
      } catch (err) {
        console.error('Failed to import scene JSON:', err);
        this.showToast('Invalid scene JSON');
      }
    };
    this._importSceneText = importSceneText;
    const fileInput = document.getElementById('importJsonInput');
    document.getElementById('importJsonBtn').addEventListener('click', () => fileInput.click());
    fileInput.addEventListener('change', async () => {
      const file = fileInput.files?.[0];
      if (!file) return;
      if (file.size > 5_000_000) {
        this.showToast('Scene file too large (max 5 MB)');
        fileInput.value = '';
        return;
      }
      try {
        importSceneText(await file.text());
      } catch {
        this.showToast('Could not read scene file');
      } finally {
        fileInput.value = '';
      }
    });

    document.querySelectorAll('[data-tool]').forEach((btn) => {
      btn.addEventListener('click', () => this.setTool(btn.dataset.tool));
    });
    document.querySelectorAll('.mode-btn').forEach((btn) => {
      btn.addEventListener('click', () => this.setPanelMode(btn.dataset.mode));
    });
    document.getElementById('jumpDrawBtn')?.addEventListener('click', () => this.setPanelMode('draw'));
    document.getElementById('jumpLightsBtn')?.addEventListener('click', () => this.setPanelMode('lights'));
    document.getElementById('jumpDisplayBtn')?.addEventListener('click', () => this.setPanelMode('display'));
    document.getElementById('flipBtn').addEventListener('click', () => this.flipSelected());
    document.getElementById('duplicateBtn').addEventListener('click', () => this.duplicateSelected());
    document.getElementById('deleteBtn').addEventListener('click', () => this.deleteSelected());
    document.getElementById('toggleSelectedSensor').addEventListener('change', (e) => {
      const obj = this.getSelectedObject();
      if (!obj || this.selected?.kind !== 'segment') return;
      this.checkpoint();
      obj.sensor = e.target.checked;
      this.syncSelectionUI();
      this.updateHash();
      this.restartTrace();
    });

    const matGrid = document.getElementById('materialPresetGrid');
    matGrid.innerHTML = MATERIAL_PRESETS.map(
      (p) => `<button class="btn" data-ior="${p.ior}" data-disp="${p.dispersion}" title="n=${p.ior.toFixed(3)}${p.abbe ? ` · Vd=${p.abbe}` : ''}">${p.label}</button>`
    ).join('');
    matGrid.querySelectorAll('button').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.checkpoint();
        const ior = parseFloat(btn.dataset.ior);
        const disp = parseFloat(btn.dataset.disp);
        this.brush.ior = ior;
        this.scene.dispersionStrength = disp;
        const obj = this.getSelectedObject();
        if (obj && 'ior' in obj) obj.ior = ior;
        this.syncAllControls();
        this.updateHash();
        this.restartTrace();
      });
    });

    const bgMatSelect = document.getElementById('bgMaterialSelect');
    bgMatSelect.innerHTML =
      MATERIAL_PRESETS.map(
        (p) => `<option value="${p.id}">${p.label} (${p.ior.toFixed(3)})</option>`
      ).join('') + '<option value="custom">Custom</option>';
    bgMatSelect.addEventListener('change', (e) => {
      const preset = MATERIAL_PRESETS.find((p) => p.id === e.target.value);
      if (!preset) return;
      this.checkpoint();
      this.scene.bgIor = preset.ior;
      this.scene.bgDispersion = preset.dispersion;
      this.syncBgControls();
      this.updateHash();
      this.restartTrace();
    });

    // Lights controls
    document.getElementById('addLightBtn').addEventListener('click', () => {
      this.checkpoint();
      const [wx, wy] = this.screenToWorld(
        this.width * (0.2 + Math.random() * 0.25),
        this.height * (0.3 + Math.random() * 0.4)
      );
      const nl = this.normalizeLight({ type: 'beam', x: wx, y: wy, angle: 0, spread: 35, width: 56, color: [1, 1, 1], intensity: 1.0 });
      this.scene.lights.push(nl);
      this.selectedLightId = nl.id;
      this.selected = { kind: 'light', id: nl.id };
      this.multiSelected = [];
      this.syncAllControls();
      this.updateHash();
      this.restartTrace();
    });
    document.getElementById('removeLightBtn').addEventListener('click', () => {
      if (this.scene.lights.length <= 1) return;
      this.checkpoint();
      this.scene.lights = this.scene.lights.filter((l) => l.id !== this.selectedLightId);
      if (this.selected?.kind === 'light') this.selected = null;
      this.selectFirstLight();
      this.syncAllControls();
      this.updateHash();
      this.restartTrace();
    });
    document.getElementById('lightTypeSelect').addEventListener('change', (e) => {
      const l = this.getSelectedLight();
      if (!l) return;
      this.checkpoint();
      l.type = e.target.value;
      this.syncLightControls();
      this.updateHash();
      this.restartTrace();
    });

    const syncLightColor = (hex) => {
      const rgb = hexToRgb(hex);
      const l = this.getSelectedLight();
      if (!rgb || !l) return;
      const now = performance.now();
      const targetKey = `light:${l.id}`;
      if (this._lastColorTarget !== targetKey || now - (this._lastColorChk || 0) > 500) {
        this.checkpoint();
        this._lastColorTarget = targetKey;
      }
      this._lastColorChk = now;
      l.color = rgb;
      this.syncLightControls();
      this.updateHash();
      this.restartTrace();
    };
    document.getElementById('lightColorPicker').addEventListener('input', (e) => syncLightColor(e.target.value));
    document.getElementById('lightColorInput').addEventListener('change', (e) => syncLightColor(e.target.value));
    document.querySelectorAll('#lightSwatches .swatch-btn').forEach((btn) => {
      btn.addEventListener('click', () => syncLightColor(btn.dataset.hex));
    });

    this.sliders = {
      lightIntensity: new BarSlider(document.getElementById('lightIntensitySlider'), {
        min: 0.1, max: 3.0, step: 0.05, value: 1,
        onBegin: () => this.checkpoint(),
        onChange: (v) => { const l = this.getSelectedLight(); if (l) { l.intensity = v; this.restartTrace(); } },
        onEnd: () => this.updateHash(),
      }),
      lightAngle: new BarSlider(document.getElementById('lightAngleSlider'), {
        min: -180, max: 180, step: 0.1, value: 0, format: (v) => `${v.toFixed(1).replace(/\.0$/, '')}°`,
        onBegin: () => this.checkpoint(),
        onChange: (v) => { const l = this.getSelectedLight(); if (l) { l.angle = v; this.restartTrace(); } },
        onEnd: () => this.updateHash(),
      }),
      lightSpread: new BarSlider(document.getElementById('lightSpreadSlider'), {
        min: 2, max: 180, step: 0.5, value: 40, format: (v) => `${v.toFixed(1).replace(/\.0$/, '')}°`,
        onBegin: () => this.checkpoint(),
        onChange: (v) => { const l = this.getSelectedLight(); if (l) { l.spread = v; this.restartTrace(); } },
        onEnd: () => this.updateHash(),
      }),
      lightWidth: new BarSlider(document.getElementById('lightWidthSlider'), {
        min: 4, max: 400, step: 2, value: 80, format: (v) => `${Math.round(v)}px`,
        onBegin: () => this.checkpoint(),
        onChange: (v) => { const l = this.getSelectedLight(); if (l) { l.width = v; this.restartTrace(); } },
        onEnd: () => this.updateHash(),
      }),
      diffuse: this.makeMaterialSlider('diffuseSlider', 'diffuse'),
      reflective: this.makeMaterialSlider('reflectiveSlider', 'reflective'),
      transmissive: this.makeMaterialSlider('transmissiveSlider', 'transmissive'),
      rippleAmp: new BarSlider(document.getElementById('rippleAmpSlider'), {
        min: 0, max: 1, step: 0.01, value: 0, format: (v) => `${Math.round(v * 100)}%`,
        onBegin: () => this.checkpoint(),
        onChange: (v) => {
          this.brush.rippleAmp = v;
          const freqEl = document.getElementById('rippleFreqSlider');
          if (freqEl) freqEl.style.display = v > 0.005 ? 'flex' : 'none';
          const obj = this.getSelectedObject();
          if (obj && this.selected?.kind !== 'light' && this.selected?.kind !== 'probe' && this.selected?.kind !== 'aperture' && !obj.sensor && !obj.grating) {
            obj.rippleAmp = v;
            obj.rippleFreq = obj.rippleFreq ?? this.brush.rippleFreq;
            this.restartTrace();
          }
        },
        onEnd: () => this.updateHash(),
      }),
      rippleFreq: new BarSlider(document.getElementById('rippleFreqSlider'), {
        min: 0.01, max: 25, step: 0.01, value: 6, format: (v) => `${v.toFixed(2).replace(/\.?0+$/, '')}×`,
        onBegin: () => this.checkpoint(),
        onChange: (v) => {
          this.brush.rippleFreq = v;
          const obj = this.getSelectedObject();
          if (obj && this.selected?.kind !== 'light' && this.selected?.kind !== 'probe' && this.selected?.kind !== 'aperture' && !obj.sensor && !obj.grating) {
            obj.rippleFreq = v;
            this.restartTrace();
          }
        },
        onEnd: () => this.updateHash(),
      }),
      gratingLines: new BarSlider(document.getElementById('gratingLinesSlider'), {
        min: 100, max: 1600, step: 10, value: 750, format: (v) => `${Math.round(v)}`,
        onBegin: () => this.checkpoint(),
        onChange: (v) => {
          this.brush.gratingLines = v;
          const obj = this.getSelectedObject();
          if (obj && obj.grating) { obj.gratingLines = v; this.restartTrace(); }
        },
        onEnd: () => this.updateHash(),
      }),
      ior: new BarSlider(document.getElementById('iorSlider'), {
        min: 1.0, max: 2.5, step: 0.01, value: 1.517, format: (v) => v.toFixed(2),
        onBegin: () => this.checkpoint(),
        onChange: (v) => {
          this.brush.ior = v;
          const obj = this.getSelectedObject();
          if (obj && 'ior' in obj) { obj.ior = v; this.restartTrace(); }
        },
        onEnd: () => this.updateHash(),
      }),
      objAngle: new BarSlider(document.getElementById('objAngleSlider'), {
        min: -180, max: 180, step: 0.1, value: 0, format: (v) => `${v.toFixed(1).replace(/\.0$/, '')}°`,
        onBegin: () => this.checkpoint(),
        onChange: (v) => {
          const obj = this.getSelectedObject();
          if (obj && 'x0' in obj) {
            this.setObjAngle(obj, v);
            this.restartTrace();
          }
        },
        onEnd: () => this.updateHash(),
      }),
      curvature: new BarSlider(document.getElementById('curvatureSlider'), {
        min: -2500, max: 2500, step: 10, value: 900, format: (v) => `${Math.round(v)}`,
        onBegin: () => this.checkpoint(),
        onChange: (v) => {
          this.brush.f = v;
          const obj = this.getSelectedObject();
          if (obj && (this.selected?.kind === 'lens' || this.selected?.kind === 'mirror')) {
            obj.f = v;
            this.restartTrace();
          }
        },
        onEnd: () => this.updateHash(),
      }),
      dispersionStrength: new BarSlider(document.getElementById('dispersionStrengthSlider'), {
        min: 0, max: 2.0, step: 0.05, value: 0.9,
        onBegin: () => this.checkpoint(),
        onChange: (v) => { this.scene.dispersionStrength = v; this.restartTrace(); },
        onEnd: () => this.updateHash(),
      }),
      blend: new BarSlider(document.getElementById('blendSlider'), {
        min: 0, max: 1, step: 0.01, value: 0.5, format: (v) => `${Math.round(v * 100)}%`,
        onBegin: () => this.checkpoint(),
        onChange: (v) => { this.scene.spectrumBlend = v; this.requestRender(); },
        onEnd: () => this.updateHash(),
      }),
      apSlits: new BarSlider(document.getElementById('apSlitsSlider'), {
        min: 1, max: 12, step: 1, value: 2, format: (v) => `${Math.round(v)}`,
        onBegin: () => this.checkpoint(),
        onChange: (v) => {
          this.brush.slits = Math.round(v);
          const obj = this.getSelectedObject();
          if (obj && this.selected?.kind === 'aperture') { obj.slits = this.brush.slits; this.restartTrace(); }
        },
        onEnd: () => this.updateHash(),
      }),
      apWidth: new BarSlider(document.getElementById('apWidthSlider'), {
        min: 2, max: 120, step: 1, value: 18, format: (v) => `${Math.round(v)}px`,
        onBegin: () => this.checkpoint(),
        onChange: (v) => {
          this.brush.slitWidth = v;
          const obj = this.getSelectedObject();
          if (obj && this.selected?.kind === 'aperture') { obj.slitWidth = v; this.restartTrace(); }
        },
        onEnd: () => this.updateHash(),
      }),
      apSpacing: new BarSlider(document.getElementById('apSpacingSlider'), {
        min: 8, max: 240, step: 2, value: 48, format: (v) => `${Math.round(v)}px`,
        onBegin: () => this.checkpoint(),
        onChange: (v) => {
          this.brush.slitSpacing = v;
          const obj = this.getSelectedObject();
          if (obj && this.selected?.kind === 'aperture') { obj.slitSpacing = v; this.restartTrace(); }
        },
        onEnd: () => this.updateHash(),
      }),
      probeLambda: new BarSlider(document.getElementById('probeLambdaSlider'), {
        min: 400, max: 700, step: 2, value: 550, format: (v) => `${Math.round(v)}nm`,
        onBegin: () => this.checkpoint(),
        onChange: (v) => {
          this.brush.probeLambda = Math.round(v);
          if (this.scene.probe?.enabled) {
            this.scene.probe.lambda = this.brush.probeLambda;
            this.updateInspectorCache();
            this.drawOverlay();
          }
        },
        onEnd: () => this.updateHash(),
      }),
      bgIor: new BarSlider(document.getElementById('bgIorSlider'), {
        min: 1.0, max: 2.5, step: 0.005, value: 1.0, format: (v) => v.toFixed(3),
        onBegin: () => this.checkpoint(),
        onChange: (v) => {
          this.scene.bgIor = v;
          this.syncBgMaterialSelect();
          this.restartTrace();
        },
        onEnd: () => this.updateHash(),
      }),
      exposure: new BarSlider(document.getElementById('exposureSlider'), {
        min: 0, max: 1, step: 0.01, value: 0.62,
        onBegin: () => this.checkpoint(),
        onChange: (v) => { this.scene.exposure = v; this.requestRender(); },
        onEnd: () => this.updateHash(),
      }),
      gamma: new BarSlider(document.getElementById('gammaSlider'), {
        min: 0.8, max: 3.2, step: 0.05, value: 2.2,
        onBegin: () => this.checkpoint(),
        onChange: (v) => { this.scene.gamma = v; this.requestRender(); },
        onEnd: () => this.updateHash(),
      }),
      bloom: new BarSlider(document.getElementById('bloomSlider'), {
        min: 0, max: 1.5, step: 0.05, value: 0.25,
        onBegin: () => this.checkpoint(),
        onChange: (v) => { this.scene.bloom = v; this.requestRender(); },
        onEnd: () => this.updateHash(),
      }),
      maxBounces: new BarSlider(document.getElementById('maxBouncesSlider'), {
        min: 8, max: 128, step: 1, value: 64,
        format: (v) => `${Math.round(v)}`,
        onBegin: () => this.checkpoint(),
        onChange: (v) => { this.scene.maxBounces = clamp(Math.round(v), 8, 128); this.restartTrace(); },
        onEnd: () => this.updateHash(),
      }),
    };

    document.getElementById('clearProbeBtn').addEventListener('click', () => {
      if (!this.scene.probe) return;
      this.checkpoint();
      this.scene.probe = null;
      this.probeCache = null;
      this.tooltip.style.display = 'none';
      this.syncSelectionUI();
      this.updateHash();
      this.drawOverlay();
    });

    const syncMatColor = (hex) => {
      const rgb = hexToRgb(hex);
      if (!rgb) return;
      this.brush.color = rgb;
      document.getElementById('matColorInput').value = hex;
      document.getElementById('matColorPicker').value = hex;
      this.syncSwatchHighlight('#matSwatches', hex);
      const obj = this.getSelectedObject();
      if (obj && this.selected?.kind !== 'light' && this.selected?.kind !== 'probe') {
        const now = performance.now();
        const targetKey = `mat:${this.selected.kind}:${this.selected.id}`;
        if (this._lastColorTarget !== targetKey || now - (this._lastColorChk || 0) > 500) {
          this.checkpoint();
          this._lastColorTarget = targetKey;
        }
        this._lastColorChk = now;
        obj.color = rgb;
        this.updateHash();
        this.restartTrace();
      }
    };
    document.getElementById('matColorPicker').addEventListener('input', (e) => syncMatColor(e.target.value));
    document.getElementById('matColorInput').addEventListener('change', (e) => syncMatColor(e.target.value));
    document.querySelectorAll('#matSwatches .swatch-btn').forEach((btn) => {
      btn.addEventListener('click', () => syncMatColor(btn.dataset.hex));
    });

    document.getElementById('eyedropperBtn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      if (this.tool === 'eyedropper') this.setTool(this._prevToolBeforeEyedropper || 'segment', { skipModeSwitch: true });
      else this.setTool('eyedropper', { skipModeSwitch: true });
    });

    // Quick 1-click surface presets (Glass / Mirror / Matte / Block)
    const surfPresets = {
      glass: { diffuse: 0, reflective: 0, transmissive: 1, label: 'Glass' },
      mirror: { diffuse: 0, reflective: 1, transmissive: 0, label: 'Mirror' },
      matte: { diffuse: 1, reflective: 0, transmissive: 0, label: 'Matte' },
      block: { diffuse: 0, reflective: 0, transmissive: 0, label: 'Blocker' },
    };
    document.querySelectorAll('#surfacePresetGrid [data-surf]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const sp = surfPresets[btn.dataset.surf];
        if (!sp) return;
        this.checkpoint();
        this.brush.diffuse = sp.diffuse;
        this.brush.reflective = sp.reflective;
        this.brush.transmissive = sp.transmissive;
        this.sliders.diffuse?.setValue(sp.diffuse);
        this.sliders.reflective?.setValue(sp.reflective);
        this.sliders.transmissive?.setValue(sp.transmissive);
        const obj = this.getSelectedObject();
        if (obj && this.selected?.kind !== 'light' && this.selected?.kind !== 'probe') {
          obj.diffuse = sp.diffuse;
          obj.reflective = sp.reflective;
          obj.transmissive = sp.transmissive;
          this.syncSelectionUI();
          this.updateHash();
          this.restartTrace();
        }
        this.syncSurfacePresetUI();
        this.showToast(`Surface: ${sp.label}`);
      });
    });

    document.getElementById('colorSplitBtn').addEventListener('click', () => {
      this.checkpoint();
      this.scene.colorSplitting = !this.scene.colorSplitting;
      this.syncColorSplitUI();
      this.updateHash();
      this.restartTrace();
    });
    document.getElementById('fresnelBtn').addEventListener('click', () => {
      this.checkpoint();
      this.scene.fresnel = !this.scene.fresnel;
      document.getElementById('fresnelBtn').classList.toggle('active', this.scene.fresnel);
      this.updateHash();
      this.restartTrace();
    });
    document.getElementById('toneMapSelect').addEventListener('change', (e) => {
      this.checkpoint();
      this.scene.toneMap = e.target.value;
      this.updateHash();
      this.requestRender();
    });

    const setInspector = (on) => {
      this.settings.showRayInspector = !!on;
      document.getElementById('toggleRayInspector').checked = this.settings.showRayInspector;
      document.getElementById('inspectorHudBtn').classList.toggle('active', this.settings.showRayInspector);
      const moChk = document.getElementById('toggleMultiOrder');
      const moLbl = document.getElementById('multiOrderLabel');
      if (moChk) moChk.disabled = !this.settings.showRayInspector;
      if (moLbl) moLbl.classList.toggle('controls-disabled', !this.settings.showRayInspector);
      if (!on && !this.probeHover) this.tooltip.style.display = 'none';
      this.saveSettings();
      this.updateInspectorCache();
      this.drawOverlay();
    };
    document.getElementById('toggleRayInspector').addEventListener('change', (e) => setInspector(e.target.checked));
    document.getElementById('inspectorHudBtn').addEventListener('click', () => setInspector(!this.settings.showRayInspector));
    document.getElementById('toggleMultiOrder')?.addEventListener('change', (e) => {
      this.settings.multiOrderInspector = !!e.target.checked;
      this.saveSettings();
      this.updateInspectorCache();
      this.drawOverlay();
    });

    // Zoom & rotate HUD buttons
    document.getElementById('zoomInBtn').addEventListener('click', () => this.zoomAt(this.width * 0.5, this.height * 0.5, this.cam.zoom * 1.25));
    document.getElementById('zoomOutBtn').addEventListener('click', () => this.zoomAt(this.width * 0.5, this.height * 0.5, this.cam.zoom / 1.25));
    document.getElementById('zoomResetBtn').addEventListener('click', (e) => {
      if (e.shiftKey) this.fitSceneToView();
      else this.resetView({ notify: true });
    });
    document.getElementById('fitHudBtn').addEventListener('click', () => this.toggleFullscreen());
    document.getElementById('rotCCWBtn').addEventListener('click', (e) => this.rotateBy(e.shiftKey ? -5 : -15));
    document.getElementById('rotCWBtn').addEventListener('click', (e) => this.rotateBy(e.shiftKey ? 5 : 15));
    document.getElementById('rotResetBtn').addEventListener('click', () => this.setRotation(0));
    document.getElementById('pauseHudBtn').addEventListener('click', () => this.togglePause());

    document.getElementById('toggleOutlines').addEventListener('change', (e) => {
      this.settings.showOutlines = e.target.checked;
      this.saveSettings();
      this.drawOverlay();
    });
    document.getElementById('toggleGrid').addEventListener('change', (e) => {
      this.settings.showGrid = e.target.checked;
      this.saveSettings();
      this.drawOverlay();
    });
    document.getElementById('toggleSnap').addEventListener('change', (e) => {
      this.settings.snapToGrid = e.target.checked;
      this.saveSettings();
    });
    document.getElementById('toggleStats').addEventListener('change', (e) => {
      this.settings.showStats = e.target.checked;
      document.getElementById('statsBar').style.display = this.settings.showStats ? 'flex' : 'none';
      this.saveSettings();
    });

    document.querySelectorAll('#qualityBtns button').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.checkpoint();
        this.scene.quality = parseInt(btn.dataset.q, 10);
        this.syncQualityButtons();
        this.updateHash();
        this.restartTrace();
      });
    });
    document.getElementById('maxRaysSelect').addEventListener('change', (e) => {
      this.checkpoint();
      this.scene.maxRays = parseInt(e.target.value, 10) || 0;
      this.updateHash();
      if (!this.paused && !this.reachedRayTarget()) this.startBatchJobs();
    });

    document.getElementById('themeSelect').addEventListener('change', (e) => {
      this.settings.theme = e.target.value;
      this.saveSettings();
      this.applySettings();
    });
    document.getElementById('uiStyleSelect').addEventListener('change', (e) => {
      this.settings.uiStyle = e.target.value;
      this.saveSettings();
      this.applySettings();
    });
    document.getElementById('defaultQualitySelect').addEventListener('change', (e) => {
      this.settings.defaultQuality = parseInt(e.target.value, 10);
      this.saveSettings();
    });

    document.getElementById('invertBtn')?.addEventListener('click', () => this.toggleInvertColors());

    const helpModal = document.getElementById('helpModal');
    document.getElementById('helpHudBtn').addEventListener('click', () => {
      helpModal.classList.add('open');
      this.clampHelpCard();
    });
    document.getElementById('closeHelpBtn').addEventListener('click', () => helpModal.classList.remove('open'));
    helpModal.addEventListener('click', (e) => { if (e.target === helpModal) helpModal.classList.remove('open'); });

    this.canvas.addEventListener('contextmenu', (e) => e.preventDefault());
    this.canvas.addEventListener('wheel', (e) => this.onWheel(e), { passive: false });
    this.canvas.addEventListener('pointerdown', (e) => this.onPointerDown(e));
    this.canvas.addEventListener('dblclick', (e) => {
      if (this.penDraft && this.penDraft.nodes.length > 0) return;
      const [wx, wy] = this.rawWorldXY(e);
      const hit = this.hitTest(wx, wy);
      if (hit) {
        this.selected = { kind: hit.kind, id: hit.id };
        if (hit.kind === 'light') this.selectedLightId = hit.id;
        this.multiSelected = [];
        this.setTool('select');
        this.syncLightControls();
        this.syncSelectionUI();
        this.drawOverlay();
      }
    });
    this.canvas.addEventListener('pointerleave', () => {
      if (this.hoverLightId || this.hoverEyedropper || this.probeHover) {
        this.hoverLightId = null;
        this.hoverEyedropper = null;
        this.probeHover = null;
        this.drawOverlay();
      }
      this.tooltip.style.display = 'none';
      this.coordsEl?.classList.remove('visible');
    });
    window.addEventListener('pointermove', (e) => this.onPointerMove(e));
    window.addEventListener('pointerup', (e) => this.onPointerUp(e));
    document.addEventListener('click', (e) => {
      if (this.ctxMenuEl?.classList.contains('open') && !this.ctxMenuEl.contains(e.target)) {
        this.closeCanvasContextMenu();
      }
    });
    window.addEventListener('resize', () => this.closeCanvasContextMenu());

    // Drag-and-drop JSON scene import on workspace
    const ws = document.getElementById('workspace');
    let dragDepth = 0;
    ws.addEventListener('dragenter', (e) => {
      if (!e.dataTransfer?.types?.includes('Files')) return;
      e.preventDefault();
      dragDepth++;
      this.dropOverlayEl?.classList.add('active');
    });
    ws.addEventListener('dragover', (e) => {
      if (!e.dataTransfer?.types?.includes('Files')) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
    });
    ws.addEventListener('dragleave', () => {
      dragDepth = Math.max(0, dragDepth - 1);
      if (!dragDepth) this.dropOverlayEl?.classList.remove('active');
    });
    ws.addEventListener('drop', async (e) => {
      e.preventDefault();
      dragDepth = 0;
      this.dropOverlayEl?.classList.remove('active');
      const file = e.dataTransfer?.files?.[0];
      if (!file) return;
      if (file.size > 5_000_000) {
        this.showToast('Scene file too large (max 5 MB)');
        return;
      }
      try {
        this._importSceneText?.(await file.text());
      } catch {
        this.showToast('Could not read scene file');
      }
    });

    window.addEventListener('keydown', (e) => {
      if (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT' || e.target.tagName === 'TEXTAREA') return;
      const k = e.key.toLowerCase();
      if ((e.ctrlKey || e.metaKey) && k === 'z') { e.preventDefault(); e.shiftKey ? this.redo() : this.undo(); return; }
      if ((e.ctrlKey || e.metaKey) && k === 'y') { e.preventDefault(); this.redo(); return; }
      if ((e.ctrlKey || e.metaKey) && k === 'd') { e.preventDefault(); this.duplicateSelected(); return; }
      if (k === '0') { e.preventDefault(); if (e.shiftKey) this.fitSceneToView(); else this.resetView({ notify: true }); return; }
      if (e.key === '[') { e.preventDefault(); this.rotateBy(e.shiftKey ? -5 : -15); return; }
      if (e.key === ']') { e.preventDefault(); this.rotateBy(e.shiftKey ? 5 : 15); return; }
      if (k === '+' || k === '=') { this.zoomAt(this.width * 0.5, this.height * 0.5, this.cam.zoom * 1.2); return; }
      if (k === '-') { this.zoomAt(this.width * 0.5, this.height * 0.5, this.cam.zoom / 1.2); return; }
      if (k === ' ') { e.preventDefault(); this.togglePause(); return; }
      if (k === 'r' && this.selected) { e.preventDefault(); this.flipSelected(); return; }
      if (this.penDraft) {
        if (k === 'enter') {
          e.preventDefault();
          this.finishPenShape(this.penDraft.nodes.length >= 3);
          return;
        }
        if (k === 'backspace') {
          e.preventDefault();
          this.penDraft.nodes.pop();
          if (!this.penDraft.nodes.length) this.penDraft = null;
          this.drawOverlay();
          return;
        }
        if (k === 'escape') {
          e.preventDefault();
          this.penDraft = null;
          this.drawOverlay();
          return;
        }
      }
      if (k === 'delete' || k === 'backspace') {
        if (this.selected || this.multiSelected.length) { e.preventDefault(); this.deleteSelected(); }
        return;
      }
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'ArrowUp' || e.key === 'ArrowDown') {
        const refs = this.activeSelectionRefs();
        if (!refs.length) return;
        e.preventDefault();
        const step = e.shiftKey ? 10 : 1;
        const dx = e.key === 'ArrowLeft' ? -step : e.key === 'ArrowRight' ? step : 0;
        const dy = e.key === 'ArrowUp' ? -step : e.key === 'ArrowDown' ? step : 0;
        this.nudgeSelection(dx, dy);
        return;
      }
      if (k === 'escape') {
        helpModal.classList.remove('open');
        if (this.tool === 'eyedropper') {
          this.setTool(this._prevToolBeforeEyedropper || 'segment', { skipModeSwitch: true });
          return;
        }
        this.clearSelection();
        return;
      }
      if (k === 'e') {
        if (this.tool === 'eyedropper') this.setTool(this._prevToolBeforeEyedropper || 'segment', { skipModeSwitch: true });
        else this.setTool('eyedropper', { skipModeSwitch: true });
        return;
      }
      const toolMap = {
        v: 'select', w: 'segment', l: 'lens', b: 'plano', p: 'prism', m: 'mirror',
        o: 'circle', g: 'grating', d: 'sensor', t: 'aperture', n: 'shape', k: 'laser', s: 'light',
      };
      if (toolMap[k]) { this.setTool(toolMap[k]); return; }
      if (k === 'i') { setInspector(!this.settings.showRayInspector); return; }
      if (k === 'h') { helpModal.classList.toggle('open'); return; }
      if (k === 'f') { this.toggleSidebar(); return; }
      if (k === 'c') {
        this.checkpoint();
        this.scene.colorSplitting = !this.scene.colorSplitting;
        this.syncColorSplitUI();
        this.updateHash();
        this.restartTrace();
        this.showToast(`Color Split: ${this.scene.colorSplitting ? 'On' : 'Off'}`);
        return;
      }
      if (k === 'q') {
        this.checkpoint();
        this.scene.quality = (this.scene.quality % 3) + 1;
        this.syncQualityButtons();
        this.updateHash();
        this.restartTrace();
        return;
      }
      if (k === 'x') {
        e.preventDefault();
        this.toggleInvertColors();
        return;
      }
    });
  }

  toggleInvertColors() {
    this.checkpoint();
    this.scene.invertColors = !this.scene.invertColors;
    this.syncInvertUI();
    this.updateHash();
    this.requestRender();
    this.drawOverlay();
    this.showToast(`Invert Colors: ${this.scene.invertColors ? 'On' : 'Off'}`);
  }

  syncInvertUI() {
    const on = !!this.scene?.invertColors;
    const btn = document.getElementById('invertBtn');
    if (btn) {
      btn.classList.toggle('active', on);
      btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    }
  }

  onWheel(e) {
    e.preventDefault();
    if (e.shiftKey) {
      const delta = e.deltaY !== 0 ? e.deltaY : e.deltaX;
      this.rotateBy(delta > 0 ? 5 : -5);
      return;
    }
    const rect = this.canvas.getBoundingClientRect();
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;
    // Trackpad pinch sets ctrlKey; wheel always zooms toward cursor cleanly
    const factor = Math.exp(-e.deltaY * (e.ctrlKey ? 0.008 : 0.0014));
    this.zoomAt(sx, sy, this.cam.zoom * factor);
  }

  togglePause() {
    this.paused = !this.paused;
    const btn = document.getElementById('pauseHudBtn');
    btn.innerHTML = this.paused
      ? '<svg viewBox="0 0 16 16"><path d="M5 3l8 5-8 5V3z" fill="currentColor" stroke="none"/></svg>'
      : '<svg viewBox="0 0 16 16"><rect x="4" y="3" width="2.8" height="10" rx="0.6" fill="currentColor" stroke="none"/><rect x="9.2" y="3" width="2.8" height="10" rx="0.6" fill="currentColor" stroke="none"/></svg>';
    btn.classList.toggle('active', this.paused);
    btn.title = this.paused ? 'Resume tracing (Space)' : 'Pause tracing (Space)';
    if (!this.usingGPUTrace() && !this.paused && !this.reachedRayTarget()) {
      const iw = this.ensureInteractiveWorker();
      if (iw && iw._pending === 0) this.startBatchJobs();
    }
    this.showToast(this.paused ? 'Tracing paused' : 'Tracing resumed', 1200);
  }

  async toggleFullscreen() {
    try {
      if (!document.fullscreenElement) {
        if (!document.documentElement.requestFullscreen) {
          this.showToast('Fullscreen is not supported here');
          return;
        }
        await document.documentElement.requestFullscreen();
      } else {
        await document.exitFullscreen();
      }
    } catch {
      this.showToast('Fullscreen unavailable');
    }
  }

  makeMaterialSlider(id, key) {
    return new BarSlider(document.getElementById(id), {
      min: 0, max: 1, step: 0.01, value: this.brush[key],
      onBegin: () => this.checkpoint(),
      onChange: (v) => {
        this.brush[key] = v;
        const keys = ['diffuse', 'reflective', 'transmissive'];
        const total = keys.reduce((acc, k) => acc + this.brush[k], 0);
        if (total > 1) {
          for (const k of keys) {
            if (k === key) continue;
            this.brush[k] = v >= 1 ? 0 : (this.brush[k] * (1 - v)) / Math.max(1e-5, total - v);
            this.sliders[k]?.setValue(this.brush[k]);
          }
        }
        const obj = this.getSelectedObject();
        if (obj && this.selected?.kind !== 'light' && this.selected?.kind !== 'probe') {
          obj.diffuse = this.brush.diffuse;
          obj.reflective = this.brush.reflective;
          obj.transmissive = this.brush.transmissive;
          this.restartTrace();
        }
        this.syncSurfacePresetUI();
      },
      onEnd: () => { this.syncSelectionUI(); this.updateHash(); },
    });
  }

  createDefaultUILayout() {
    return {
      sidebar: {
        mode: 'dock-left', // 'dock-left' | 'dock-right' | 'float'
        lastDock: 'dock-left',
        collapsed: false,
        shaded: false,
        width: null,       // null uses CSS --sidebar-w default
        height: null,      // floating height px
        x: null,           // floating left px
        y: null,           // floating top px
        mobileHeight: null,
      },
      hud: { x: null, y: null },
      sensor: { x: null, y: null, width: null, height: null },
      footer: { x: null, y: null },
      help: { x: null, y: null, width: null, height: null },
    };
  }

  loadUILayout() {
    try {
      const raw = localStorage.getItem(LAYOUT_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      const def = this.createDefaultUILayout();
      for (const k of Object.keys(def)) {
        if (parsed[k] && typeof parsed[k] === 'object') {
          Object.assign(def[k], parsed[k]);
        }
      }
      if (!['dock-left', 'dock-right', 'float'].includes(def.sidebar.mode)) def.sidebar.mode = 'dock-left';
      if (!['dock-left', 'dock-right'].includes(def.sidebar.lastDock)) def.sidebar.lastDock = 'dock-left';
      this.uiLayout = def;
    } catch { /* ignore */ }
  }

  saveUILayout() {
    try {
      localStorage.setItem(LAYOUT_KEY, JSON.stringify(this.uiLayout));
    } catch { /* ignore */ }
  }

  isMobileLayout() {
    return window.innerWidth <= 720;
  }

  defaultSidebarWidth() {
    const cs = getComputedStyle(document.body);
    return parseFloat(cs.getPropertyValue('--sidebar-w')) || 266;
  }

  topBarHeight() {
    return document.getElementById('topBar')?.getBoundingClientRect().height || 46;
  }

  applyUILayout() {
    const app = document.getElementById('app');
    const panel = document.getElementById('leftColumn');
    const s = this.uiLayout.sidebar;
    const isMob = this.isMobileLayout();

    const effectiveMode = isMob ? 'dock-left' : s.mode;
    const isFloat = effectiveMode === 'float';
    const isRight = effectiveMode === 'dock-right';

    app.classList.toggle('sidebar-floating', isFloat);
    app.classList.toggle('sidebar-dock-right', isRight);
    app.classList.toggle('sidebar-dock-left', effectiveMode === 'dock-left');
    app.classList.toggle('sidebar-collapsed', !isFloat && !!s.collapsed);
    panel.classList.toggle('sidebar-shaded', isFloat && !!s.shaded);

    if (isMob) {
      panel.style.left = '';
      panel.style.top = '';
      panel.style.width = '';
      panel.style.flexBasis = '';
      if (s.mobileHeight && !s.collapsed) {
        const mh = clamp(s.mobileHeight, 120, Math.max(180, window.innerHeight * 0.8));
        panel.style.height = `${mh}px`;
        panel.style.flexBasis = `${mh}px`;
      } else {
        panel.style.height = '';
        panel.style.flexBasis = '';
      }
    } else if (isFloat) {
      const topMin = this.topBarHeight() + 6;
      const maxW = Math.max(240, window.innerWidth - 20);
      const maxH = Math.max(180, window.innerHeight - topMin - 10);
      const w = clamp(s.width ?? this.defaultSidebarWidth(), 210, Math.min(620, maxW));
      const h = clamp(s.height ?? Math.min(640, maxH), 160, maxH);
      const x = clamp(s.x ?? 18, 6, Math.max(6, window.innerWidth - w - 6));
      const y = clamp(s.y ?? topMin + 10, topMin, Math.max(topMin, window.innerHeight - (s.shaded ? 46 : Math.min(h, 120))));
      s.width = w; s.height = h; s.x = x; s.y = y;
      panel.style.left = `${x}px`;
      panel.style.top = `${y}px`;
      panel.style.width = `${w}px`;
      panel.style.flexBasis = '';
      panel.style.height = s.shaded ? '' : `${h}px`;
    } else {
      panel.style.left = '';
      panel.style.top = '';
      panel.style.height = '';
      if (s.collapsed) {
        panel.style.width = '';
        panel.style.flexBasis = '';
      } else if (s.width) {
        const maxW = Math.min(580, Math.max(260, window.innerWidth * 0.6));
        const w = clamp(s.width, 200, maxW);
        panel.style.width = `${w}px`;
        panel.style.flexBasis = `${w}px`;
      } else {
        panel.style.width = '';
        panel.style.flexBasis = '';
      }
    }

    const edgeBtn = document.getElementById('sidebarCollapseTab');
    if (edgeBtn) {
      edgeBtn.setAttribute('aria-expanded', String(!s.collapsed));
      edgeBtn.title = s.collapsed ? 'Expand sidebar (F)' : 'Collapse sidebar (F)';
    }
    const dockBtn = document.getElementById('sidebarDockBtn');
    if (dockBtn) {
      dockBtn.title = s.lastDock === 'dock-right' ? 'Dock sidebar to right edge' : 'Dock sidebar to left edge';
    }

    this.applyFloatingOverlays();
    this.clampHelpCard();
  }

  applyFloatingOverlays() {
    const ws = document.getElementById('workspace');
    if (!ws) return;
    const wsW = ws.clientWidth || window.innerWidth;
    const wsH = ws.clientHeight || window.innerHeight;

    // HUD toolbar
    const hud = document.getElementById('canvasHud');
    if (hud) {
      const h = this.uiLayout.hud;
      if (h.x !== null && h.y !== null) {
        const w = hud.offsetWidth || 260;
        const hh = hud.offsetHeight || 28;
        h.x = clamp(h.x, 6, Math.max(6, wsW - w - 6));
        h.y = clamp(h.y, 6, Math.max(6, wsH - hh - 6));
        hud.style.left = `${h.x}px`;
        hud.style.top = `${h.y}px`;
        hud.style.right = 'auto';
      } else {
        hud.style.left = '';
        hud.style.top = '';
        hud.style.right = '';
      }
    }

    // Sensor Spectrum Card
    const sc = this.sensorCard;
    if (sc) {
      const sn = this.uiLayout.sensor;
      if (sn.width !== null) {
        sn.width = clamp(sn.width, 170, Math.min(580, Math.max(200, wsW - 20)));
        sc.style.width = `${sn.width}px`;
      } else {
        sc.style.width = '';
      }
      if (sn.height !== null) {
        sn.height = clamp(sn.height, 96, Math.min(360, Math.max(120, wsH - 20)));
        sc.style.height = `${sn.height}px`;
      } else {
        sc.style.height = '';
      }
      if (sn.x !== null && sn.y !== null) {
        const w = sc.offsetWidth || sn.width || 242;
        const hh = sc.offsetHeight || sn.height || 108;
        sn.x = clamp(sn.x, 6, Math.max(6, wsW - w - 6));
        sn.y = clamp(sn.y, 6, Math.max(6, wsH - hh - 6));
        sc.style.left = `${sn.x}px`;
        sc.style.top = `${sn.y}px`;
        sc.style.right = 'auto';
        sc.style.bottom = 'auto';
      } else {
        sc.style.left = '';
        sc.style.top = '';
        sc.style.right = '';
        sc.style.bottom = '';
      }
    }

    // Footer bar
    const ft = document.getElementById('canvasFooterBar');
    if (ft) {
      const f = this.uiLayout.footer;
      if (f.x !== null && f.y !== null) {
        const w = Math.min(ft.offsetWidth || 320, wsW - 12);
        const hh = ft.offsetHeight || 24;
        f.x = clamp(f.x, 6, Math.max(6, wsW - w - 6));
        f.y = clamp(f.y, 6, Math.max(6, wsH - hh - 6));
        ft.style.left = `${f.x}px`;
        ft.style.top = `${f.y}px`;
        ft.style.bottom = 'auto';
        ft.style.right = 'auto';
      } else {
        ft.style.left = '';
        ft.style.top = '';
        ft.style.bottom = '';
        ft.style.right = '';
      }
    }
  }

  clampFloatingOverlays() {
    this.applyFloatingOverlays();
  }

  clampHelpCard() {
    const card = document.getElementById('helpCard');
    if (!card) return;
    const h = this.uiLayout.help;
    if (h.width !== null) {
      h.width = clamp(h.width, 300, Math.max(300, window.innerWidth - 20));
      card.style.width = `${h.width}px`;
    } else {
      card.style.width = '';
    }
    if (h.height !== null) {
      h.height = clamp(h.height, 220, Math.max(220, window.innerHeight - 20));
      card.style.height = `${h.height}px`;
    } else {
      card.style.height = '';
    }
    if (h.x !== null && h.y !== null) {
      card.classList.add('is-positioned');
      const w = card.offsetWidth || h.width || 640;
      const hh = card.offsetHeight || h.height || 380;
      h.x = clamp(h.x, 8, Math.max(8, window.innerWidth - Math.min(w, window.innerWidth - 16) - 8));
      h.y = clamp(h.y, 8, Math.max(8, window.innerHeight - Math.min(hh, window.innerHeight - 16) - 8));
      card.style.left = `${h.x}px`;
      card.style.top = `${h.y}px`;
    } else {
      card.classList.remove('is-positioned');
      card.style.left = '';
      card.style.top = '';
    }
  }

  clampUILayout() {
    this.applyUILayout();
    this.drawSensorPlot();
  }

  resetUILayout() {
    this.uiLayout = this.createDefaultUILayout();
    this.saveUILayout();
    this.applyUILayout();
    this.drawSensorPlot();
    requestAnimationFrame(() => this.resize(true));
    this.showToast('UI layout reset');
  }

  initDraggableLayout() {
    const app = document.getElementById('app');
    const panel = document.getElementById('leftColumn');
    const header = document.getElementById('sidebarHeader');
    const edgeHandle = document.getElementById('sidebarEdgeHandle');
    const edgeBtn = document.getElementById('sidebarCollapseTab');
    const dockBtn = document.getElementById('sidebarDockBtn');
    const dockInd = document.getElementById('dockIndicator');
    const ws = document.getElementById('workspace');

    let resizeRaf = 0;
    const scheduleCanvasResize = () => {
      if (resizeRaf) return;
      resizeRaf = requestAnimationFrame(() => {
        resizeRaf = 0;
        this.resize(true);
      });
    };

    // 1. Sidebar Edge Handle — click collapses/expands, drag resizes width (or mobile height), dbl-click resets width
    if (edgeHandle) {
      let drag = null;
      const clearDrag = () => {
        if (!drag) return;
        const wasMoved = drag.moved;
        const finalCollapsed = drag.collapsedDuring;
        drag = null;
        panel.classList.remove('is-interacting', 'is-resizing-edge');
        document.body.classList.remove('ui-dragging');
        this._sidebarAnimating = false;
        if (wasMoved) {
          if (finalCollapsed !== undefined) this.uiLayout.sidebar.collapsed = finalCollapsed;
          this.saveUILayout();
          this.applyUILayout();
          this.resize(true);
        } else {
          this.toggleSidebar();
        }
      };

      edgeHandle.addEventListener('pointerdown', (e) => {
        if (e.button !== 0 || this.uiLayout.sidebar.mode === 'float') return;
        e.preventDefault();
        e.stopPropagation();
        try { edgeHandle.setPointerCapture(e.pointerId); } catch { /* ignore */ }
        const s = this.uiLayout.sidebar;
        const rect = panel.getBoundingClientRect();
        drag = {
          id: e.pointerId,
          startX: e.clientX,
          startY: e.clientY,
          startW: s.collapsed ? 0 : (rect.width || s.width || this.defaultSidebarWidth()),
          startH: s.collapsed ? 0 : (rect.height || s.mobileHeight || window.innerHeight * 0.38),
          startedCollapsed: !!s.collapsed,
          moved: false,
          collapsedDuring: undefined,
        };
      });

      edgeHandle.addEventListener('pointermove', (e) => {
        if (!drag || e.pointerId !== drag.id) return;
        const dx = e.clientX - drag.startX;
        const dy = e.clientY - drag.startY;
        const isMob = this.isMobileLayout();
        const dist = isMob ? Math.abs(dy) : Math.abs(dx);
        if (!drag.moved && dist < 5) return;

        if (!drag.moved) {
          drag.moved = true;
          this._sidebarAnimating = true;
          panel.classList.add('is-interacting', 'is-resizing-edge');
          document.body.classList.add('ui-dragging');
        }

        const s = this.uiLayout.sidebar;
        if (isMob) {
          const targetH = drag.startH - dy;
          if (targetH < 84) {
            app.classList.add('sidebar-collapsed');
            panel.style.height = '';
            panel.style.flexBasis = '';
            drag.collapsedDuring = true;
          } else {
            const mh = clamp(targetH, 120, Math.max(180, window.innerHeight * 0.8));
            app.classList.remove('sidebar-collapsed');
            panel.style.height = `${mh}px`;
            panel.style.flexBasis = `${mh}px`;
            s.mobileHeight = mh;
            drag.collapsedDuring = false;
          }
        } else {
          const isRight = s.mode === 'dock-right';
          const delta = isRight ? -dx : dx;
          const targetW = drag.startW + delta;
          if (drag.startedCollapsed && targetW < 36) {
            drag.collapsedDuring = true;
            return;
          }
          if (targetW < 105) {
            app.classList.add('sidebar-collapsed');
            panel.style.width = '';
            panel.style.flexBasis = '';
            drag.collapsedDuring = true;
          } else {
            const maxW = Math.min(580, Math.max(260, window.innerWidth * 0.6));
            const w = clamp(targetW, 200, maxW);
            app.classList.remove('sidebar-collapsed');
            panel.style.width = `${w}px`;
            panel.style.flexBasis = `${w}px`;
            s.width = w;
            drag.collapsedDuring = false;
          }
        }
        if (edgeBtn) {
          const col = !!drag.collapsedDuring;
          edgeBtn.setAttribute('aria-expanded', String(!col));
          edgeBtn.title = col ? 'Expand sidebar (F)' : 'Collapse sidebar (F)';
        }
        scheduleCanvasResize();
      });

      edgeHandle.addEventListener('pointerup', (e) => {
        if (!drag || e.pointerId !== drag.id) return;
        try { edgeHandle.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
        clearDrag();
      });
      edgeHandle.addEventListener('pointercancel', clearDrag);
      edgeHandle.addEventListener('dblclick', (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (this.isMobileLayout()) this.uiLayout.sidebar.mobileHeight = null;
        else this.uiLayout.sidebar.width = null;
        this.uiLayout.sidebar.collapsed = false;
        this.saveUILayout();
        this.applyUILayout();
        requestAnimationFrame(() => this.resize(true));
        this.showToast('Sidebar size reset');
      });
      edgeBtn?.addEventListener('click', (e) => {
        if (e.detail === 0) this.toggleSidebar();
      });
    }

    // Re-dock button on floating sidebar header
    dockBtn?.addEventListener('click', (e) => {
      e.stopPropagation();
      const s = this.uiLayout.sidebar;
      s.mode = s.lastDock || 'dock-left';
      s.shaded = false;
      s.collapsed = false;
      this.saveUILayout();
      this.applyUILayout();
      requestAnimationFrame(() => this.resize(true));
      this.showToast(s.mode === 'dock-right' ? 'Docked to right' : 'Docked to left');
    });

    // 2. Sidebar Header Drag — detach to float, move freely, snap-dock near left/right edge, dbl-click shade/collapse
    if (header) {
      let drag = null;
      const updateDockHint = (clientX) => {
        const mb = document.getElementById('mainBody')?.getBoundingClientRect();
        if (!mb) return null;
        const nearL = clientX - mb.left < 30;
        const nearR = mb.right - clientX < 30;
        dockInd?.classList.toggle('left', nearL);
        dockInd?.classList.toggle('right', !nearL && nearR);
        return nearL ? 'dock-left' : nearR ? 'dock-right' : null;
      };

      header.addEventListener('pointerdown', (e) => {
        if (e.button !== 0 || e.target.closest('button') || this.isMobileLayout()) return;
        e.preventDefault();
        try { header.setPointerCapture(e.pointerId); } catch { /* ignore */ }
        const rect = panel.getBoundingClientRect();
        drag = {
          id: e.pointerId,
          startX: e.clientX,
          startY: e.clientY,
          offX: e.clientX - rect.left,
          offY: e.clientY - rect.top,
          startW: rect.width || this.uiLayout.sidebar.width || this.defaultSidebarWidth(),
          startH: rect.height || this.uiLayout.sidebar.height || 560,
          detached: this.uiLayout.sidebar.mode === 'float',
          moved: false,
          snapSide: null,
        };
      });

      header.addEventListener('pointermove', (e) => {
        if (!drag || e.pointerId !== drag.id) return;
        const dx = e.clientX - drag.startX;
        const dy = e.clientY - drag.startY;
        if (!drag.moved && Math.hypot(dx, dy) < 10) return;

        const s = this.uiLayout.sidebar;
        if (!drag.moved) {
          drag.moved = true;
          panel.classList.add('is-interacting');
          document.body.classList.add('ui-dragging');
          if (!drag.detached) {
            s.lastDock = s.mode === 'dock-right' ? 'dock-right' : 'dock-left';
            s.mode = 'float';
            s.collapsed = false;
            s.shaded = false;
            s.width = clamp(drag.startW, 210, 580);
            s.height = clamp(drag.startH, 240, Math.max(280, window.innerHeight - this.topBarHeight() - 28));
            drag.detached = true;
            app.classList.add('sidebar-floating');
            app.classList.remove('sidebar-collapsed', 'sidebar-dock-right');
            panel.style.width = `${s.width}px`;
            panel.style.height = `${s.height}px`;
            panel.style.flexBasis = '';
            scheduleCanvasResize();
          }
        }

        const topMin = this.topBarHeight() + 6;
        const w = s.width ?? this.defaultSidebarWidth();
        const x = clamp(e.clientX - drag.offX, 6, Math.max(6, window.innerWidth - w - 6));
        const y = clamp(e.clientY - drag.offY, topMin, Math.max(topMin, window.innerHeight - 46));
        s.x = x;
        s.y = y;
        panel.style.left = `${x}px`;
        panel.style.top = `${y}px`;
        drag.snapSide = updateDockHint(e.clientX);
      });

      const endHeaderDrag = (e) => {
        if (!drag || (e && e.pointerId !== drag.id)) return;
        const d = drag;
        drag = null;
        try { if (e) header.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
        panel.classList.remove('is-interacting');
        document.body.classList.remove('ui-dragging');
        dockInd?.classList.remove('left', 'right');
        if (d.moved) {
          const s = this.uiLayout.sidebar;
          if (d.snapSide) {
            s.mode = d.snapSide;
            s.lastDock = d.snapSide;
            s.collapsed = false;
            s.shaded = false;
          }
          this.saveUILayout();
          this.applyUILayout();
          requestAnimationFrame(() => this.resize(true));
        }
      };

      header.addEventListener('pointerup', endHeaderDrag);
      header.addEventListener('pointercancel', endHeaderDrag);
      header.addEventListener('dblclick', (e) => {
        if (e.target.closest('button')) return;
        const s = this.uiLayout.sidebar;
        if (s.mode === 'float' && !this.isMobileLayout()) {
          s.shaded = !s.shaded;
          this.saveUILayout();
          this.applyUILayout();
        } else {
          this.toggleSidebar();
        }
      });
    }

    // 3. Floating Sidebar Multi-Edge Resize Handles (E, W, S, SE, SW)
    panel.querySelectorAll('[data-sidebar-resize]').forEach((h) => {
      const dir = h.dataset.sidebarResize;
      let drag = null;
      h.addEventListener('pointerdown', (e) => {
        if (e.button !== 0 || this.uiLayout.sidebar.mode !== 'float' || this.isMobileLayout()) return;
        e.preventDefault();
        e.stopPropagation();
        try { h.setPointerCapture(e.pointerId); } catch { /* ignore */ }
        const r = panel.getBoundingClientRect();
        drag = { id: e.pointerId, startX: e.clientX, startY: e.clientY, left: r.left, top: r.top, w: r.width, h: r.height };
        panel.classList.add('is-interacting');
        document.body.classList.add('ui-dragging');
      });
      h.addEventListener('pointermove', (e) => {
        if (!drag || e.pointerId !== drag.id) return;
        const s = this.uiLayout.sidebar;
        const dx = e.clientX - drag.startX;
        const dy = e.clientY - drag.startY;
        const maxW = Math.min(620, Math.max(240, window.innerWidth - 16));
        const maxH = Math.max(180, window.innerHeight - drag.top - 8);
        if (dir.includes('e')) {
          s.width = clamp(drag.w + dx, 210, Math.min(maxW, window.innerWidth - drag.left - 6));
          panel.style.width = `${s.width}px`;
        }
        if (dir.includes('w')) {
          const right = drag.left + drag.w;
          const nw = clamp(drag.w - dx, 210, Math.min(maxW, right - 6));
          s.width = nw;
          s.x = right - nw;
          panel.style.width = `${nw}px`;
          panel.style.left = `${s.x}px`;
        }
        if (dir.includes('s')) {
          s.height = clamp(drag.h + dy, 160, maxH);
          panel.style.height = `${s.height}px`;
        }
      });
      const finish = (e) => {
        if (!drag || (e && e.pointerId !== drag.id)) return;
        drag = null;
        try { if (e) h.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
        panel.classList.remove('is-interacting');
        document.body.classList.remove('ui-dragging');
        this.saveUILayout();
      };
      h.addEventListener('pointerup', finish);
      h.addEventListener('pointercancel', finish);
      h.addEventListener('dblclick', (e) => {
        e.stopPropagation();
        this.uiLayout.sidebar.width = null;
        this.uiLayout.sidebar.height = null;
        this.saveUILayout();
        this.applyUILayout();
      });
    });

    // Helper for workspace-relative draggable overlays
    const bindWorkspaceDrag = (handle, target, stateObj, onReset) => {
      if (!handle || !target || !ws) return;
      let drag = null;
      handle.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        e.stopPropagation();
        try { handle.setPointerCapture(e.pointerId); } catch { /* ignore */ }
        const wsR = ws.getBoundingClientRect();
        const tR = target.getBoundingClientRect();
        drag = { id: e.pointerId, offX: e.clientX - tR.left, offY: e.clientY - tR.top, wsR, w: tR.width, h: tR.height };
        target.classList.add('is-dragging', 'is-interacting');
        document.body.classList.add('ui-dragging');
      });
      handle.addEventListener('pointermove', (e) => {
        if (!drag || e.pointerId !== drag.id) return;
        const x = clamp(e.clientX - drag.wsR.left - drag.offX, 6, Math.max(6, drag.wsR.width - drag.w - 6));
        const y = clamp(e.clientY - drag.wsR.top - drag.offY, 6, Math.max(6, drag.wsR.height - drag.h - 6));
        stateObj.x = x;
        stateObj.y = y;
        target.style.left = `${x}px`;
        target.style.top = `${y}px`;
        target.style.right = 'auto';
        target.style.bottom = 'auto';
      });
      const finish = (e) => {
        if (!drag || (e && e.pointerId !== drag.id)) return;
        drag = null;
        try { if (e) handle.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
        target.classList.remove('is-dragging', 'is-interacting');
        document.body.classList.remove('ui-dragging');
        this.saveUILayout();
      };
      handle.addEventListener('pointerup', finish);
      handle.addEventListener('pointercancel', finish);
      handle.addEventListener('dblclick', (e) => {
        e.preventDefault();
        e.stopPropagation();
        onReset();
        this.saveUILayout();
        this.applyFloatingOverlays();
      });
    };

    // 4. Canvas HUD Toolbar (draggable)
    bindWorkspaceDrag(
      document.getElementById('hudGrip'),
      document.getElementById('canvasHud'),
      this.uiLayout.hud,
      () => { this.uiLayout.hud.x = null; this.uiLayout.hud.y = null; this.showToast('Toolbar position reset'); }
    );

    // 5. Sensor Spectrum Card (draggable + resizable)
    bindWorkspaceDrag(
      document.getElementById('sensorPlotHead'),
      this.sensorCard,
      this.uiLayout.sensor,
      () => {
        this.uiLayout.sensor = { x: null, y: null, width: null, height: null };
        this.applyFloatingOverlays();
        this.drawSensorPlot();
        this.showToast('Sensor card reset');
      }
    );
    const sensorCorner = document.getElementById('sensorResizeCorner');
    if (sensorCorner && this.sensorCard && ws) {
      let drag = null;
      sensorCorner.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        e.stopPropagation();
        try { sensorCorner.setPointerCapture(e.pointerId); } catch { /* ignore */ }
        const wsR = ws.getBoundingClientRect();
        const r = this.sensorCard.getBoundingClientRect();
        drag = { id: e.pointerId, startX: e.clientX, startY: e.clientY, w: r.width, h: r.height, left: r.left - wsR.left, top: r.top - wsR.top, wsW: wsR.width, wsH: wsR.height };
        // Lock top-left while resizing so corner moves smoothly
        this.uiLayout.sensor.x = drag.left;
        this.uiLayout.sensor.y = drag.top;
        this.sensorCard.style.left = `${drag.left}px`;
        this.sensorCard.style.top = `${drag.top}px`;
        this.sensorCard.style.right = 'auto';
        this.sensorCard.style.bottom = 'auto';
        this.sensorCard.classList.add('is-interacting');
        document.body.classList.add('ui-dragging');
      });
      sensorCorner.addEventListener('pointermove', (e) => {
        if (!drag || e.pointerId !== drag.id) return;
        const nw = clamp(drag.w + (e.clientX - drag.startX), 170, Math.min(580, drag.wsW - drag.left - 6));
        const nh = clamp(drag.h + (e.clientY - drag.startY), 96, Math.min(360, drag.wsH - drag.top - 6));
        this.uiLayout.sensor.width = nw;
        this.uiLayout.sensor.height = nh;
        this.sensorCard.style.width = `${nw}px`;
        this.sensorCard.style.height = `${nh}px`;
        this.drawSensorPlot();
      });
      const finish = (e) => {
        if (!drag || (e && e.pointerId !== drag.id)) return;
        drag = null;
        try { if (e) sensorCorner.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
        this.sensorCard.classList.remove('is-interacting');
        document.body.classList.remove('ui-dragging');
        this.saveUILayout();
      };
      sensorCorner.addEventListener('pointerup', finish);
      sensorCorner.addEventListener('pointercancel', finish);
      sensorCorner.addEventListener('dblclick', (e) => {
        e.stopPropagation();
        this.uiLayout.sensor.width = null;
        this.uiLayout.sensor.height = null;
        this.saveUILayout();
        this.applyFloatingOverlays();
        this.drawSensorPlot();
      });
    }

    // 6. Canvas Footer Bar (draggable)
    bindWorkspaceDrag(
      document.getElementById('footerGrip'),
      document.getElementById('canvasFooterBar'),
      this.uiLayout.footer,
      () => { this.uiLayout.footer.x = null; this.uiLayout.footer.y = null; this.showToast('Status bar position reset'); }
    );

    // 7. Help Modal Card (draggable + resizable)
    const helpCard = document.getElementById('helpCard');
    const helpHead = document.getElementById('helpHead');
    const helpCorner = document.getElementById('helpResizeCorner');
    if (helpCard && helpHead) {
      let drag = null;
      helpHead.addEventListener('pointerdown', (e) => {
        if (e.button !== 0 || e.target.closest('button')) return;
        e.preventDefault();
        try { helpHead.setPointerCapture(e.pointerId); } catch { /* ignore */ }
        const r = helpCard.getBoundingClientRect();
        drag = { id: e.pointerId, offX: e.clientX - r.left, offY: e.clientY - r.top, w: r.width, h: r.height };
        helpCard.classList.add('is-positioned');
        document.body.classList.add('ui-dragging');
      });
      helpHead.addEventListener('pointermove', (e) => {
        if (!drag || e.pointerId !== drag.id) return;
        const x = clamp(e.clientX - drag.offX, 8, Math.max(8, window.innerWidth - drag.w - 8));
        const y = clamp(e.clientY - drag.offY, 8, Math.max(8, window.innerHeight - drag.h - 8));
        this.uiLayout.help.x = x;
        this.uiLayout.help.y = y;
        helpCard.style.left = `${x}px`;
        helpCard.style.top = `${y}px`;
      });
      const finish = (e) => {
        if (!drag || (e && e.pointerId !== drag.id)) return;
        drag = null;
        try { if (e) helpHead.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
        document.body.classList.remove('ui-dragging');
        this.saveUILayout();
      };
      helpHead.addEventListener('pointerup', finish);
      helpHead.addEventListener('pointercancel', finish);
      helpHead.addEventListener('dblclick', (e) => {
        if (e.target.closest('button')) return;
        this.uiLayout.help.x = null;
        this.uiLayout.help.y = null;
        this.saveUILayout();
        this.clampHelpCard();
      });
    }
    if (helpCard && helpCorner) {
      let drag = null;
      helpCorner.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        e.stopPropagation();
        try { helpCorner.setPointerCapture(e.pointerId); } catch { /* ignore */ }
        const r = helpCard.getBoundingClientRect();
        drag = { id: e.pointerId, startX: e.clientX, startY: e.clientY, w: r.width, h: r.height, left: r.left, top: r.top };
        this.uiLayout.help.x = r.left;
        this.uiLayout.help.y = r.top;
        helpCard.classList.add('is-positioned');
        helpCard.style.left = `${r.left}px`;
        helpCard.style.top = `${r.top}px`;
        document.body.classList.add('ui-dragging');
      });
      helpCorner.addEventListener('pointermove', (e) => {
        if (!drag || e.pointerId !== drag.id) return;
        const nw = clamp(drag.w + (e.clientX - drag.startX), 300, window.innerWidth - drag.left - 8);
        const nh = clamp(drag.h + (e.clientY - drag.startY), 220, window.innerHeight - drag.top - 8);
        this.uiLayout.help.width = nw;
        this.uiLayout.help.height = nh;
        helpCard.style.width = `${nw}px`;
        helpCard.style.height = `${nh}px`;
      });
      const finish = (e) => {
        if (!drag || (e && e.pointerId !== drag.id)) return;
        drag = null;
        try { if (e) helpCorner.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
        document.body.classList.remove('ui-dragging');
        this.saveUILayout();
      };
      helpCorner.addEventListener('pointerup', finish);
      helpCorner.addEventListener('pointercancel', finish);
      helpCorner.addEventListener('dblclick', (e) => {
        e.stopPropagation();
        this.uiLayout.help.width = null;
        this.uiLayout.help.height = null;
        this.saveUILayout();
        this.clampHelpCard();
      });
    }
  }

  toggleSidebar(forceOpen = null) {
    const app = document.getElementById('app');
    const panel = document.getElementById('leftColumn');
    const s = this.uiLayout.sidebar;

    if (s.mode === 'float' && !this.isMobileLayout()) {
      const shouldShade = forceOpen === null ? !s.shaded : !forceOpen;
      if (shouldShade === !!s.shaded) return;
      s.shaded = shouldShade;
      this.saveUILayout();
      this.applyUILayout();
      return;
    }

    const currentlyCollapsed = app.classList.contains('sidebar-collapsed');
    const shouldCollapse = forceOpen === null ? !currentlyCollapsed : !forceOpen;
    if (shouldCollapse === currentlyCollapsed) return;

    this._sidebarAnimating = true;
    if (this._sidebarTimer) clearTimeout(this._sidebarTimer);
    if (this._sidebarEndHandler) {
      panel.removeEventListener('transitionend', this._sidebarEndHandler);
    }

    const finish = () => {
      if (this._sidebarTimer) { clearTimeout(this._sidebarTimer); this._sidebarTimer = null; }
      if (this._sidebarEndHandler) {
        panel.removeEventListener('transitionend', this._sidebarEndHandler);
        this._sidebarEndHandler = null;
      }
      this._sidebarAnimating = false;
      this.clampFloatingOverlays();
      this.resize(true);
    };

    this._sidebarEndHandler = (e) => {
      if (e.target === panel && (e.propertyName === 'width' || e.propertyName === 'height' || e.propertyName === 'flex-basis')) {
        finish();
      }
    };
    panel.addEventListener('transitionend', this._sidebarEndHandler);
    this._sidebarTimer = setTimeout(finish, 320);

    s.collapsed = shouldCollapse;
    this.saveUILayout();
    this.applyUILayout();
  }

  downloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.download = filename;
    a.href = url;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    this.showToast(`Exported ${filename}`);
  }

  exportPNG(scale = 1) {
    if (this._exporting) return;
    if (this.display.contextLost) {
      this.showToast('WebGL context restoring — please wait');
      return;
    }
    const incOverlay = document.getElementById('expOverlaysChk')?.checked;
    const filename = scale > 1 ? `photon-lab-${scale}x.png` : 'photon-lab.png';
    const expBtns = ['expPng1Btn', 'expPng2Btn', 'expPng4Btn'].map((id) => document.getElementById(id)).filter(Boolean);
    const finish = () => {
      this._exporting = false;
      this.clearBusyStatus();
      expBtns.forEach((b) => { b.disabled = false; });
    };
    this._exporting = true;
    expBtns.forEach((b) => { b.disabled = true; });
    this.setBusyStatus(`Rendering ${scale}× PNG…`);
    setTimeout(() => {
      let asyncBlob = false;
      try {
        if (this.usingGPUTrace()) {
          if (this.gpuSceneDirty) {
            this.display.uploadScene(this.scene, this.width, this.height, this.getWorldBounds());
            this.gpuSceneDirty = false;
            this.gpuResetDirty = true;
          }
          if (this.gpuResetDirty) {
            this.display.clearAccum(this.cam.zoom);
            this.raysTraced = 0;
            this.gpuResetDirty = false;
          }
          if (this.display.raysTraced < 16384 && (this.scene.lights?.length || 0) > 0) {
            this.display.traceBatch(32768, this.cam);
            this.raysTraced = this.display.raysTraced;
          }
          this.display.composite(this.scene);
          this.gpuRenderDirty = false;
        } else if (this.display.mode === 'gpu-post') {
          this.display.composite(this.scene);
        }
        const drawOverlayFn = incOverlay ? (ctx) => this.drawOverlay(ctx, { forExport: true }) : null;
        const outCanvas = this.display.renderExportCanvas(this.scene, this.cam, scale, drawOverlayFn);
        const dimLabel = `${outCanvas.width}×${outCanvas.height}`;
        if (outCanvas.toBlob) {
          asyncBlob = true;
          outCanvas.toBlob((blob) => {
            try {
              if (!blob) { this.showToast('PNG export failed'); return; }
              const url = URL.createObjectURL(blob);
              const a = document.createElement('a');
              a.download = filename;
              a.href = url;
              document.body.appendChild(a);
              a.click();
              document.body.removeChild(a);
              setTimeout(() => URL.revokeObjectURL(url), 1000);
              this.showToast(`Exported ${dimLabel} PNG`);
            } finally {
              finish();
            }
          }, 'image/png');
        } else {
          const a = document.createElement('a');
          a.download = filename;
          a.href = outCanvas.toDataURL('image/png');
          document.body.appendChild(a);
          a.click();
          document.body.removeChild(a);
          this.showToast(`Exported ${dimLabel} PNG`);
        }
      } catch (err) {
        console.error('PNG export failed:', err);
        this.showToast('PNG export failed');
      } finally {
        if (!asyncBlob) finish();
      }
    }, 24);
  }

  exportJSON() {
    const blob = new Blob([JSON.stringify({ app: 'Photon Lab', version: 13, scene: this.scene }, null, 2)], { type: 'application/json' });
    this.downloadBlob(blob, 'photon-lab-scene.json');
  }

  exportSensorCSV() {
    const sensors = this.scene?.segments?.filter((s) => s.sensor) || [];
    if (!sensors.length) { this.showToast('No sensor screen in scene'); return; }
    if (!this.lastSensorData) { this.showToast('Sensor spectrum not ready yet'); return; }
    const target = (this.selected?.kind === 'segment' && sensors.find((s) => s.id === this.selected.id)) || sensors[0];
    const data = this.lastSensorData[target.id];
    const bins = data ? Math.floor(data.length / 3) : 0;
    if (bins < 2) { this.showToast('No sensor hits recorded yet'); return; }
    const rows = ['position_pct,red,green,blue,luminance'];
    for (let i = 0; i < bins; i++) {
      const r = Number.isFinite(data[i * 3]) ? data[i * 3] : 0;
      const g = Number.isFinite(data[i * 3 + 1]) ? data[i * 3 + 1] : 0;
      const b = Number.isFinite(data[i * 3 + 2]) ? data[i * 3 + 2] : 0;
      const lum = r + g + b;
      rows.push(`${((i / (bins - 1)) * 100).toFixed(2)},${r.toFixed(6)},${g.toFixed(6)},${b.toFixed(6)},${lum.toFixed(6)}`);
    }
    this.downloadBlob(new Blob([rows.join('\n')], { type: 'text/csv;charset=utf-8' }), 'photon-lab-sensor.csv');
  }

  async copyShareLink() {
    this.updateHash();
    try {
      await navigator.clipboard.writeText(window.location.href);
      return true;
    } catch {
      return false;
    }
  }

  exportSVG() {
    const W = Math.max(1, Number.isFinite(this.width) ? this.width : 1280);
    const H = Math.max(1, Number.isFinite(this.height) ? this.height : 720);
    const tx = (x, y) => {
      const v = this.worldToScreen(x, y)[0];
      return (Number.isFinite(v) ? clamp(v, -1e6, 1e6) : 0).toFixed(2);
    };
    const ty = (x, y) => {
      const v = this.worldToScreen(x, y)[1];
      return (Number.isFinite(v) ? clamp(v, -1e6, 1e6) : 0).toFixed(2);
    };
    const incOverlays = document.getElementById('expOverlaysChk')?.checked;
    const exposure = clamp(this.scene.exposure ?? 0.56, 0, 1);
    const bloom = clamp(this.scene.bloom ?? 0.15, 0, 1.5);
    const invGamma = 1 / clamp(this.scene.gamma ?? 2.2, 0.8, 3.2);
    const colorSplit = this.scene.colorSplitting !== undefined ? !!this.scene.colorSplitting : (this.scene.bandCount ?? 1) > 1;
    const blend = colorSplit ? clamp(this.scene.spectrumBlend ?? 0.5, 0, 1) : 0;
    const toneMapMode = this.scene.toneMap || 'aces';
    const mapTone = (x) => {
      const v = Math.max(0, x);
      if (toneMapMode === 'aces') return clamp((v * (2.51 * v + 0.03)) / (v * (2.43 * v + 0.59) + 0.14), 0, 1);
      if (toneMapMode === 'reinhard') return v / (1 + v);
      return clamp(v, 0, 1);
    };
    const expGain = Math.exp(-1.8 + 8.4 * exposure) * 0.04;
    const useBloomFilter = bloom > 0.02;
    const parts = [
      `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">`,
    ];
    if (useBloomFilter) {
      const blurStd = (1.2 + bloom * 3.8).toFixed(2);
      const glowOp = clamp(bloom * 0.72, 0.05, 1).toFixed(3);
      parts.push(
        `<defs><filter id="plBloom" x="-20%" y="-20%" width="140%" height="140%">` +
        `<feGaussianBlur stdDeviation="${blurStd}" result="blur"/>` +
        `<feComponentTransfer in="blur" result="glow"><feFuncA type="linear" slope="${glowOp}"/></feComponentTransfer>` +
        `<feMerge><feMergeNode in="glow"/><feMergeNode in="SourceGraphic"/></feMerge>` +
        `</filter></defs>`
      );
    }
    const invSvg = !!this.scene.invertColors;
    parts.push(`<rect width="${W}" height="${H}" fill="${invSvg ? '#ffffff' : '#08090f'}"/>`);

    // Grid
    if (incOverlays && this.settings.showGrid) {
      const step = this.gridStep();
      const vr = this.getVisibleWorldRect();
      let gLines = '';
      for (let wx = Math.floor(vr.minX / step) * step; wx <= vr.maxX; wx += step) {
        const [x0, y0] = this.worldToScreen(wx, vr.minY);
        const [x1, y1] = this.worldToScreen(wx, vr.maxY);
        gLines += `M${x0.toFixed(1)} ${y0.toFixed(1)}L${x1.toFixed(1)} ${y1.toFixed(1)}`;
      }
      for (let wy = Math.floor(vr.minY / step) * step; wy <= vr.maxY; wy += step) {
        const [x0, y0] = this.worldToScreen(vr.minX, wy);
        const [x1, y1] = this.worldToScreen(vr.maxX, wy);
        gLines += `M${x0.toFixed(1)} ${y0.toFixed(1)}L${x1.toFixed(1)} ${y1.toFixed(1)}`;
      }
      parts.push(`<path d="${gLines}" stroke="${invSvg ? 'rgba(0,0,0,0.08)' : 'rgba(255,255,255,0.06)'}" stroke-width="1" fill="none"/>`);
    }

    // Crisp vector rays weighted by light intensity, exposure, tone map, gamma, blending & bloom
    const traced = traceInspectorRays(this.scene, W, H, 36, this.getWorldBounds(), {
      multiOrder: !!this.settings.multiOrderInspector,
    });
    const filterAttr = useBloomFilter ? ' filter="url(#plBloom)"' : '';
    const strokeW = (1.15 + blend * 0.85).toFixed(2);
    parts.push(`<g fill="none" stroke-linecap="round" stroke-linejoin="round" style="mix-blend-mode:${invSvg ? 'multiply' : 'screen'}"${filterAttr}>`);
    let svgRayCount = 0;
    for (const r of traced.rays) {
      if (svgRayCount >= 400) break;
      if (!r.pts || r.pts.length < 2) continue;
      const validPts = r.pts.filter((p) => p && Number.isFinite(p.x) && Number.isFinite(p.y));
      if (validPts.length < 2) continue;
      const inten = Number.isFinite(r.intensity) ? Math.max(0.05, r.intensity) : 1;
      const lin = inten * expGain;
      const tm = mapTone(lin);
      const opacity = clamp(Math.pow(tm, invGamma), 0.04, 1);
      const safeCol = Array.isArray(r.color) ? r.color : [1, 1, 1];
      const colRgb = safeCol.slice(0, 3).map((ch) => {
        const c = Number.isFinite(ch) ? Math.max(0, ch) : 0;
        const m = mapTone(c * lin);
        const v = clamp(Math.pow(m, invGamma) / Math.max(0.05, opacity), 0, 1);
        return invSvg ? 1 - v : v;
      });
      const col = rgbToHex(colRgb);
      const pts = validPts.map((p) => `${tx(p.x, p.y)},${ty(p.x, p.y)}`).join(' ');
      parts.push(`<polyline points="${pts}" stroke="${col}" stroke-width="${strokeW}" stroke-opacity="${opacity.toFixed(3)}"/>`);
      svgRayCount++;
    }
    parts.push('</g>');

    if (incOverlays) {
      // Segments / gratings / sensors
      for (const s of this.scene.segments) {
        const col = s.sensor ? '#55f0c3' : s.grating ? '#82e1ff' : rgbToHex(s.color);
        const dash = s.grating ? ' stroke-dasharray="4 4"' : s.sensor ? ' stroke-dasharray="6 3"' : '';
        if (!s.grating && !s.sensor && (s.rippleAmp ?? 0) > 0.005) {
          const wpts = segmentWavyPoints(s);
          parts.push(`<polyline points="${wpts.map((p) => `${tx(p.x, p.y)},${ty(p.x, p.y)}`).join(' ')}" fill="none" stroke="${col}" stroke-width="1.8"/>`);
        } else {
          parts.push(`<line x1="${tx(s.x0, s.y0)}" y1="${ty(s.x0, s.y0)}" x2="${tx(s.x1, s.y1)}" y2="${ty(s.x1, s.y1)}" stroke="${col}" stroke-width="1.8"${dash}/>`);
        }
      }
      // Multi-slit apertures
      for (const ap of this.scene.apertures || []) {
        for (const seg of compileApertureSegments(ap)) {
          parts.push(`<line x1="${tx(seg.x0, seg.y0)}" y1="${ty(seg.x0, seg.y0)}" x2="${tx(seg.x1, seg.y1)}" y2="${ty(seg.x1, seg.y1)}" stroke="${rgbToHex(ap.color)}" stroke-width="2.2"/>`);
        }
      }
      // Custom Bezier shapes
      for (const sh of this.scene.shapes || []) {
        const poly = (sh.rippleAmp ?? 0) > 0.005 ? shapeWavyData(sh).poly : flattenShapePolyline(sh);
        if (poly.length < 2) continue;
        const pts = poly.map((p) => `${tx(p.x, p.y)},${ty(p.x, p.y)}`).join(' ');
        const oc = this.objectOverlayColors(sh, false);
        if (sh.closed) {
          parts.push(`<polygon points="${pts}" fill="${oc.fill}" stroke="${oc.stroke}" stroke-width="1.5"/>`);
        } else {
          parts.push(`<polyline points="${pts}" fill="none" stroke="${rgbToHex(sh.color)}" stroke-width="1.6"/>`);
        }
      }
      // Parabolic mirrors
      for (const m of this.scene.mirrors) {
        const pts = (m.rippleAmp ?? 0) > 0.005 ? mirrorWavyPoints(m, 64) : parabolicMirrorPoints(m, 64);
        if (!pts) continue;
        const col = m.color || [1, 1, 1];
        const isColored = col[0] < 0.985 || col[1] < 0.985 || col[2] < 0.985;
        const stroke = isColored ? rgbToHex(col) : '#ffebbf';
        parts.push(`<polyline points="${pts.map((p) => `${tx(p.x, p.y)},${ty(p.x, p.y)}`).join(' ')}" fill="none" stroke="${stroke}" stroke-width="2"/>`);
      }
      // Prisms
      for (const p of this.scene.prisms) {
        const v = (p.rippleAmp ?? 0) > 0.005 ? prismWavyPoints(p) : prismVertices(p);
        if (!v) continue;
        const oc = this.objectOverlayColors(p, false);
        parts.push(`<polygon points="${v.map((pt) => `${tx(pt.x, pt.y)},${ty(pt.x, pt.y)}`).join(' ')}" fill="${oc.fill}" stroke="${oc.stroke}" stroke-width="1.5"/>`);
      }
      // Circles
      for (const c of this.scene.circles) {
        const oc = this.objectOverlayColors(c, false);
        if ((c.rippleAmp ?? 0) > 0.005) {
          const pts = circlePerimeterPoints(c, 96);
          parts.push(`<polygon points="${pts.map((pt) => `${tx(pt.x, pt.y)},${ty(pt.x, pt.y)}`).join(' ')}" fill="${oc.fill}" stroke="${oc.stroke}" stroke-width="1.5"/>`);
        } else {
          parts.push(`<circle cx="${tx(c.cx, c.cy)}" cy="${ty(c.cx, c.cy)}" r="${(c.r * this.cam.zoom).toFixed(2)}" fill="${oc.fill}" stroke="${oc.stroke}" stroke-width="1.5"/>`);
        }
      }
      // Lenses (sampled exact perimeter polyline, wavy when rippled)
      for (const l of this.scene.lenses) {
        const oc = this.objectOverlayColors(l, false);
        if ((l.rippleAmp ?? 0) > 0.005) {
          const wpts = lensWavyPoints(l, 28);
          if (wpts && wpts.length >= 3) {
            parts.push(`<polygon points="${wpts.map((pt) => `${tx(pt.x, pt.y)},${ty(pt.x, pt.y)}`).join(' ')}" fill="${oc.fill}" stroke="${oc.stroke}" stroke-width="1.5"/>`);
          }
          continue;
        }
        const dx = l.x1 - l.x0, dy = l.y1 - l.y0;
        const L = Math.hypot(dx, dy);
        if (L < 1) continue;
        const cx = (l.x0 + l.x1) * 0.5, cy = (l.y0 + l.y1) * 0.5;
        const cs = dy / L, sn = -dx / L;
        const a = Math.max(L * 0.5, l.r ?? 12);
        const f = l.f ?? 800;
        const tt = Math.min(a, a * Math.min(1, Math.abs(f) / 2500));
        const toW = (lx, ly) => {
          const wx = cx + lx * cs - ly * sn;
          const wy = cy + lx * sn + ly * cs;
          return `${tx(wx, wy)},${ty(wx, wy)}`;
        };
        const poly = [];
        if (tt < 0.5) {
          poly.push(toW(-0.5, -a), toW(0.5, -a), toW(0.5, a), toW(-0.5, a));
        } else if (f >= 0) {
          const R = (a * a + tt * tt) / (2 * tt);
          const c0 = (a * a - tt * tt) / (2 * tt);
          for (let i = 0; i <= 20; i++) {
            const ly = -a + (2 * a * i) / 20;
            poly.push(toW(c0 - Math.sqrt(Math.max(0, R * R - ly * ly)), ly));
          }
          if (l.shape === 'plano') poly.push(toW(0, a), toW(0, -a));
          else for (let i = 20; i >= 0; i--) {
            const ly = -a + (2 * a * i) / 20;
            poly.push(toW(-c0 + Math.sqrt(Math.max(0, R * R - ly * ly)), ly));
          }
        } else {
          const ct = Math.max(1.5, a * 0.06);
          const et = 2 * tt + ct;
          const rimX = et * 0.5;
          const cxF = (a * a + (et * et - ct * ct) / 4) / (ct - et);
          const R = Math.abs(cxF + ct / 2);
          for (let i = 0; i <= 20; i++) {
            const ly = -a + (2 * a * i) / 20;
            poly.push(toW(cxF + Math.sqrt(Math.max(0, R * R - ly * ly)), ly));
          }
          if (l.shape === 'plano') poly.push(toW(ct * 0.5, a), toW(ct * 0.5, -a));
          else {
            poly.push(toW(rimX, a));
            for (let i = 20; i >= 0; i--) {
              const ly = -a + (2 * a * i) / 20;
              poly.push(toW(-cxF - Math.sqrt(Math.max(0, R * R - ly * ly)), ly));
            }
            poly.push(toW(-rimX, -a));
          }
        }
        parts.push(`<polygon points="${poly.join(' ')}" fill="${oc.fill}" stroke="${oc.stroke}" stroke-width="1.5"/>`);
      }
      // Lights
      for (const l of this.scene.lights) {
        parts.push(`<circle cx="${tx(l.x, l.y)}" cy="${ty(l.x, l.y)}" r="4.5" fill="${rgbToHex(l.color)}" stroke="#6c8eff" stroke-width="1.5"/>`);
      }
      // Laser probe ray
      const probeRes = this.scene.probe?.enabled ? traceSingleProbeRay(this.scene, W, H, this.getWorldBounds()) : null;
      if (probeRes && probeRes.pts.length >= 2) {
        const pCol = rgbToHex(probeRes.color);
        const pts = probeRes.pts.map((p) => `${tx(p.x, p.y)},${ty(p.x, p.y)}`).join(' ');
        parts.push(`<polyline points="${pts}" fill="none" stroke="${pCol}" stroke-width="2" stroke-opacity="0.95"/>`);
        parts.push(`<circle cx="${tx(this.scene.probe.x, this.scene.probe.y)}" cy="${ty(this.scene.probe.x, this.scene.probe.y)}" r="4" fill="${pCol}" stroke="#ffffff" stroke-width="1.2"/>`);
      }
    }

    parts.push('</svg>');
    this.downloadBlob(new Blob([parts.join('\n')], { type: 'image/svg+xml;charset=utf-8' }), 'photon-lab.svg');
  }

  syncAllControls() {
    this.sliders.exposure.setValue(this.scene.exposure);
    this.sliders.gamma.setValue(this.scene.gamma);
    this.sliders.bloom.setValue(this.scene.bloom);
    this.sliders.maxBounces?.setValue(this.scene.maxBounces ?? 64);
    this.sliders.dispersionStrength.setValue(this.scene.dispersionStrength);
    this.sliders.blend?.setValue(this.scene.spectrumBlend ?? 0.5);
    this.syncBgControls();
    this.sliders.ior.setValue(this.brush.ior);
    this.sliders.curvature.setValue(this.brush.f);
    this.sliders.diffuse.setValue(this.brush.diffuse);
    this.sliders.reflective.setValue(this.brush.reflective);
    this.sliders.transmissive.setValue(this.brush.transmissive);
    this.sliders.rippleAmp?.setValue(this.brush.rippleAmp ?? 0);
    this.sliders.rippleFreq?.setValue(this.brush.rippleFreq ?? 6);
    const freqEl = document.getElementById('rippleFreqSlider');
    if (freqEl) freqEl.style.display = (this.brush.rippleAmp ?? 0) > 0.005 ? 'flex' : 'none';
    this.sliders.gratingLines.setValue(this.brush.gratingLines);
    this.sliders.apSlits?.setValue(this.brush.slits);
    this.sliders.apWidth?.setValue(this.brush.slitWidth);
    this.sliders.apSpacing?.setValue(this.brush.slitSpacing);
    this.sliders.probeLambda?.setValue(this.scene.probe?.lambda ?? this.brush.probeLambda);
    const hex = rgbToHex(this.brush.color);
    document.getElementById('matColorInput').value = hex;
    document.getElementById('matColorPicker').value = hex;
    this.syncSwatchHighlight('#matSwatches', hex);
    this.syncSurfacePresetUI();
    document.getElementById('toneMapSelect').value = this.scene.toneMap;
    document.getElementById('maxRaysSelect').value = String(this.scene.maxRays || 0);
    this.syncColorSplitUI();
    this.syncInvertUI();
    document.getElementById('fresnelBtn').classList.toggle('active', this.scene.fresnel);
    this.syncQualityButtons();
    this.syncLightControls();
    this.syncSelectionUI();
    this.syncHistoryButtons();
    this.updateStats();
  }

  syncColorSplitUI() {
    const on = !!this.scene?.colorSplitting;
    document.getElementById('colorSplitBtn')?.classList.toggle('active', on);
    const dispEl = document.getElementById('dispersionStrengthSlider');
    const blendEl = document.getElementById('blendSlider');
    if (dispEl) dispEl.style.display = on ? 'flex' : 'none';
    if (blendEl) blendEl.style.display = on ? 'flex' : 'none';
  }

  syncSwatchHighlight(containerSel, hex) {
    const target = (hex || '').toLowerCase();
    document.querySelectorAll(`${containerSel} .swatch-btn`).forEach((btn) => {
      btn.classList.toggle('active', (btn.dataset.hex || '').toLowerCase() === target);
    });
  }

  syncSurfacePresetUI() {
    const d = this.brush.diffuse ?? 0;
    const r = this.brush.reflective ?? 0;
    const t = this.brush.transmissive ?? 1;
    let active = null;
    if (d < 0.02 && r < 0.02 && t > 0.98) active = 'glass';
    else if (d < 0.02 && r > 0.98 && t < 0.02) active = 'mirror';
    else if (d > 0.98 && r < 0.02 && t < 0.02) active = 'matte';
    else if (d < 0.02 && r < 0.02 && t < 0.02) active = 'block';
    document.querySelectorAll('#surfacePresetGrid [data-surf]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.surf === active);
    });
  }

  describeSurface(obj) {
    if (!obj) return 'glass';
    const d = obj.diffuse ?? 0;
    const r = obj.reflective ?? 0;
    const t = obj.transmissive ?? 1;
    if (d < 0.02 && r < 0.02 && t < 0.02) return 'blocker';
    if (r >= d && r >= t && r > 0.25) return 'mirror';
    if (d >= r && d >= t && d > 0.25) return 'matte';
    return 'glass';
  }

  sampleMaterialFromObject(kind, obj) {
    if (!obj || kind === 'light' || kind === 'probe') return false;
    if ('diffuse' in obj) this.brush.diffuse = clamp(obj.diffuse ?? 0, 0, 1);
    if ('reflective' in obj) this.brush.reflective = clamp(obj.reflective ?? 0, 0, 1);
    if ('transmissive' in obj) this.brush.transmissive = clamp(obj.transmissive ?? 1, 0, 1);
    if ('ior' in obj) this.brush.ior = clamp(obj.ior ?? 1.517, 1.0, 2.5);
    if (Array.isArray(obj.color)) this.brush.color = obj.color.slice(0, 3);
    if (kind !== 'aperture' && !obj.sensor && !obj.grating) {
      this.brush.rippleAmp = clamp(obj.rippleAmp ?? 0, 0, 1);
      this.brush.rippleFreq = clamp(obj.rippleFreq ?? 6, 0.01, 25);
    }
    if (obj.grating && obj.gratingLines) this.brush.gratingLines = obj.gratingLines;
    this.syncAllControls();
    const parts = [this.describeSurface(obj)];
    if ('ior' in obj && !obj.sensor && !obj.grating) parts.push(`n=${(obj.ior ?? 1.5).toFixed(2)}`);
    if ((obj.rippleAmp ?? 0) > 0.005) parts.push(`rip ${Math.round(obj.rippleAmp * 100)}%`);
    this.showToast(`Sampled: ${parts.join(' · ')}`);
    return true;
  }

  applyBrushMaterialToObject(kind, obj) {
    if (!obj || kind === 'light' || kind === 'probe') return false;
    this.checkpoint();
    if ('diffuse' in obj) obj.diffuse = this.brush.diffuse;
    if ('reflective' in obj) obj.reflective = this.brush.reflective;
    if ('transmissive' in obj) obj.transmissive = this.brush.transmissive;
    if ('ior' in obj && !obj.sensor && !obj.grating) obj.ior = this.brush.ior;
    if (Array.isArray(this.brush.color)) obj.color = this.brush.color.slice(0, 3);
    if (kind !== 'aperture' && !obj.sensor && !obj.grating) {
      obj.rippleAmp = this.brush.rippleAmp ?? 0;
      obj.rippleFreq = this.brush.rippleFreq ?? 6;
    }
    if (obj.grating) obj.gratingLines = this.brush.gratingLines;
    this.syncSelectionUI();
    this.updateHash();
    this.restartTrace();
    this.showToast(`Applied ${this.describeSurface(this.brush)} material`);
    return true;
  }

  applyMaterialFromObjectToTargets(srcKind, srcObj, targetRefs) {
    if (!srcObj || srcKind === 'light' || srcKind === 'probe' || !targetRefs.length) return false;
    this.checkpoint();
    // Keep brush synced to the picked material as well
    if ('diffuse' in srcObj) this.brush.diffuse = clamp(srcObj.diffuse ?? 0, 0, 1);
    if ('reflective' in srcObj) this.brush.reflective = clamp(srcObj.reflective ?? 0, 0, 1);
    if ('transmissive' in srcObj) this.brush.transmissive = clamp(srcObj.transmissive ?? 1, 0, 1);
    if ('ior' in srcObj) this.brush.ior = clamp(srcObj.ior ?? 1.517, 1.0, 2.5);
    if (Array.isArray(srcObj.color)) this.brush.color = srcObj.color.slice(0, 3);
    if (srcKind !== 'aperture' && !srcObj.sensor && !srcObj.grating) {
      this.brush.rippleAmp = clamp(srcObj.rippleAmp ?? 0, 0, 1);
      this.brush.rippleFreq = clamp(srcObj.rippleFreq ?? 6, 0.01, 25);
    }
    if (srcObj.grating && srcObj.gratingLines) this.brush.gratingLines = srcObj.gratingLines;

    let count = 0;
    for (const ref of targetRefs) {
      const dst = this.findObject(ref);
      if (!dst || ref.kind === 'light' || ref.kind === 'probe') continue;
      if ('diffuse' in dst) dst.diffuse = this.brush.diffuse;
      if ('reflective' in dst) dst.reflective = this.brush.reflective;
      if ('transmissive' in dst) dst.transmissive = this.brush.transmissive;
      if ('ior' in dst && !dst.sensor && !dst.grating) dst.ior = this.brush.ior;
      if (Array.isArray(this.brush.color)) dst.color = this.brush.color.slice(0, 3);
      if (ref.kind !== 'aperture' && !dst.sensor && !dst.grating) {
        dst.rippleAmp = this.brush.rippleAmp ?? 0;
        dst.rippleFreq = this.brush.rippleFreq ?? 6;
      }
      if (dst.grating && srcObj.gratingLines) dst.gratingLines = srcObj.gratingLines;
      count++;
    }
    this.syncAllControls();
    this.updateHash();
    this.restartTrace();
    const desc = this.describeSurface(srcObj);
    const label = count > 1 ? `Applied ${desc} to ${count} selected` : `Applied ${desc} to selected`;
    this.showToast(label);
    return count > 0;
  }

  syncBgMaterialSelect() {
    const sel = document.getElementById('bgMaterialSelect');
    if (!sel) return;
    const ior = this.scene.bgIor ?? 1.0;
    const match = MATERIAL_PRESETS.find((p) => Math.abs(p.ior - ior) < 0.003);
    sel.value = match ? match.id : 'custom';
  }

  syncBgControls() {
    if (this.sliders?.bgIor) this.sliders.bgIor.setValue(this.scene.bgIor ?? 1.0);
    this.syncBgMaterialSelect();
  }

  syncQualityButtons() {
    document.querySelectorAll('#qualityBtns button').forEach((b) => {
      b.classList.toggle('active', parseInt(b.dataset.q, 10) === this.scene.quality);
    });
  }

  syncLightControls() {
    const list = document.getElementById('lightsList');
    const lights = this.scene?.lights || [];
    if (!lights.length) {
      list.innerHTML = '<div class="empty-list-msg">No light sources — click + Light</div>';
    } else {
      list.innerHTML = lights
        .map((l, i) => {
          const sel = l.id === this.selectedLightId ? 'selected' : '';
          const typeLabel = l.type === 'beam' ? 'Beam' : l.type === 'spot' ? 'Spot' : 'Pt';
          const inten = Number.isFinite(l.intensity) ? l.intensity : 1;
          return `<div class="light-item ${sel}" data-id="${this.escapeHtml(l.id)}">
            <span><span class="light-swatch" style="background:${rgbToHex(l.color)}"></span>L${i + 1} · ${typeLabel}</span>
            <span style="color:var(--text-faint)">${inten.toFixed(1)}×</span>
          </div>`;
        })
        .join('');
      list.querySelectorAll('.light-item').forEach((el) => {
        el.addEventListener('click', () => {
          this.selectedLightId = el.dataset.id;
          this.selected = { kind: 'light', id: el.dataset.id };
          this.multiSelected = [];
          this.panelMode = 'lights';
          this.syncModeTabs();
          this.syncLightControls();
          this.syncSelectionUI();
          this.drawOverlay();
        });
      });
    }

    const l = this.getSelectedLight();
    const typeSel = document.getElementById('lightTypeSelect');
    const colIn = document.getElementById('lightColorInput');
    const colPick = document.getElementById('lightColorPicker');
    const remBtn = document.getElementById('removeLightBtn');
    const sliderEls = ['lightIntensitySlider', 'lightAngleSlider', 'lightSpreadSlider', 'lightWidthSlider', 'lightSwatches']
      .map((id) => document.getElementById(id))
      .filter(Boolean);

    if (!l) {
      if (typeSel) typeSel.disabled = true;
      if (colIn) colIn.disabled = true;
      if (colPick) colPick.disabled = true;
      if (remBtn) remBtn.disabled = true;
      sliderEls.forEach((el) => el.classList.add('controls-disabled'));
      return;
    }

    if (typeSel) {
      typeSel.disabled = false;
      typeSel.value = l.type || 'point';
    }
    if (colIn) colIn.disabled = false;
    if (colPick) colPick.disabled = false;
    sliderEls.forEach((el) => el.classList.remove('controls-disabled'));
    const hex = rgbToHex(l.color);
    if (colIn) colIn.value = hex;
    if (colPick) colPick.value = hex;
    this.syncSwatchHighlight('#lightSwatches', hex);
    this.sliders.lightIntensity.setValue(Number.isFinite(l.intensity) ? l.intensity : 1);
    this.sliders.lightAngle.setValue(Number.isFinite(l.angle) ? l.angle : 0);
    this.sliders.lightSpread.setValue(Number.isFinite(l.spread) ? l.spread : 40);
    this.sliders.lightWidth.setValue(Number.isFinite(l.width) ? l.width : 80);
    document.getElementById('lightAngleSlider').style.display = l.type === 'point' ? 'none' : 'flex';
    document.getElementById('lightSpreadSlider').style.display = l.type === 'spot' ? 'flex' : 'none';
    document.getElementById('lightWidthSlider').style.display = l.type === 'beam' ? 'flex' : 'none';
    if (remBtn) remBtn.disabled = lights.length <= 1;
  }

  syncSelectionUI() {
    const obj = this.getSelectedObject();
    const actions = document.getElementById('selectionActions');
    const label = document.getElementById('selectionLabel');
    const gratingRow = document.getElementById('gratingLinesSlider');
    const angleRow = document.getElementById('objAngleSlider');
    const sensorRow = document.getElementById('sensorToggleRow');
    const apControls = document.getElementById('apertureControls');
    const probeControls = document.getElementById('probeControls');
    const flipBtn = document.getElementById('flipBtn');
    const probeSelected = this.selected?.kind === 'probe' && !!this.scene?.probe?.enabled;
    const showProbe = this.tool === 'laser' || probeSelected;
    probeControls.style.display = showProbe ? 'flex' : 'none';
    document.getElementById('clearProbeBtn').style.display = this.scene?.probe?.enabled ? 'inline-flex' : 'none';
    if (this.sliders?.probeLambda) this.sliders.probeLambda.setValue(this.scene?.probe?.lambda ?? this.brush.probeLambda);
    const dupBtn = document.getElementById('duplicateBtn');
    if (this.multiSelected.length > 1) {
      actions.style.display = 'flex';
      flipBtn.style.display = 'none';
      if (dupBtn) dupBtn.style.display = 'inline-flex';
      angleRow.style.display = 'none';
      sensorRow.style.display = 'none';
      gratingRow.style.display = 'none';
      apControls.style.display = 'none';
      label.textContent = `Selected: ${this.multiSelected.length} items (drag or Arrow keys)`;
      this.syncContextPanel();
      return;
    }
    if (!obj) {
      actions.style.display = 'none';
      angleRow.style.display = 'none';
      sensorRow.style.display = 'none';
      apControls.style.display = this.tool === 'aperture' ? 'flex' : 'none';
      gratingRow.style.display = this.tool === 'grating' ? 'flex' : 'none';
      label.textContent =
        this.tool === 'shape'
          ? 'Click corners, drag curves (Alt breaks cusp), click start node to close (Enter / Backspace / Esc).'
          : this.tool === 'aperture'
          ? 'Drag to place a multi-slit blocker.'
          : this.tool === 'laser'
          ? 'Drag to place & aim a precision ray with angles & IOR readout.'
          : this.tool === 'light'
          ? 'Click anywhere on the bench to add a light source.'
          : this.tool === 'select'
          ? 'Click an optic, light, or laser to edit it.'
          : 'Drag on the canvas to place with these settings.';
      this.syncContextPanel();
      return;
    }
    actions.style.display = 'flex';
    const kind = this.selected.kind;
    if (dupBtn) dupBtn.style.display = kind === 'probe' ? 'none' : 'inline-flex';
    if (kind === 'probe') {
      label.textContent = `Selected: Laser Probe (${Math.round(obj.lambda ?? 550)}nm)`;
      gratingRow.style.display = 'none';
      angleRow.style.display = 'none';
      sensorRow.style.display = 'none';
      apControls.style.display = 'none';
      flipBtn.style.display = 'none';
      this.syncContextPanel();
      return;
    }
    if (kind === 'light') {
      label.textContent = `Selected: Light (${obj.type})`;
      gratingRow.style.display = 'none';
      angleRow.style.display = 'none';
      sensorRow.style.display = 'none';
      apControls.style.display = 'none';
      flipBtn.style.display = obj.type === 'point' ? 'none' : 'inline-flex';
      this.syncContextPanel();
      return;
    }
    flipBtn.style.display = 'x0' in obj ? 'inline-flex' : 'none';
    angleRow.style.display = 'x0' in obj ? 'flex' : 'none';
    sensorRow.style.display = kind === 'segment' ? 'flex' : 'none';
    apControls.style.display = kind === 'aperture' ? 'flex' : 'none';
    if (kind === 'aperture') {
      this.sliders.apSlits.setValue(obj.slits ?? 2);
      this.sliders.apWidth.setValue(obj.slitWidth ?? 18);
      this.sliders.apSpacing.setValue(obj.slitSpacing ?? 48);
    }
    if (kind === 'segment') document.getElementById('toggleSelectedSensor').checked = !!obj.sensor;
    if ('x0' in obj && this.sliders?.objAngle) {
      this.sliders.objAngle.setValue(this.getObjAngle(obj));
    }
    const labelName =
      kind === 'aperture'
        ? `Multi-slit (${obj.slits})`
        : kind === 'shape'
        ? `Bezier ${obj.closed ? this.describeSurface(obj) : 'curve'} (${obj.nodes?.length || 0} pts)`
        : kind === 'prism'
        ? `${this.describeSurface(obj)} prism`
        : obj.grating
        ? 'Diffraction grating'
        : obj.sensor
        ? 'Sensor screen'
        : kind;
    label.textContent = `Selected: ${labelName}${obj.shape === 'plano' ? ' (plano)' : ''}`;
    gratingRow.style.display = obj.grating ? 'flex' : 'none';
    if (obj.grating) this.sliders.gratingLines.setValue(obj.gratingLines ?? 750);
    if ('ior' in obj) { this.brush.ior = obj.ior; this.sliders.ior.setValue(obj.ior); }
    if ('f' in obj) { this.brush.f = obj.f; this.sliders.curvature.setValue(obj.f); }
    if ('diffuse' in obj) {
      this.brush.diffuse = obj.diffuse ?? 0;
      this.brush.reflective = obj.reflective ?? 0;
      this.brush.transmissive = obj.transmissive ?? 1;
      this.sliders.diffuse.setValue(this.brush.diffuse);
      this.sliders.reflective.setValue(this.brush.reflective);
      this.sliders.transmissive.setValue(this.brush.transmissive);
      this.syncSurfacePresetUI();
    }
    if (obj.color) {
      this.brush.color = obj.color.slice();
      const hex = rgbToHex(obj.color);
      document.getElementById('matColorInput').value = hex;
      document.getElementById('matColorPicker').value = hex;
      this.syncSwatchHighlight('#matSwatches', hex);
    }
    const canRipple = kind !== 'aperture' && !obj.grating && !obj.sensor;
    if (canRipple) {
      this.brush.rippleAmp = clamp(obj.rippleAmp ?? 0, 0, 1);
      this.brush.rippleFreq = clamp(obj.rippleFreq ?? 6, 0.01, 25);
      this.sliders.rippleAmp?.setValue(this.brush.rippleAmp);
      this.sliders.rippleFreq?.setValue(this.brush.rippleFreq);
    }
    const rAmpEl = document.getElementById('rippleAmpSlider');
    const rFreqEl = document.getElementById('rippleFreqSlider');
    if (rAmpEl) rAmpEl.style.display = canRipple ? 'flex' : 'none';
    if (rFreqEl) rFreqEl.style.display = canRipple && (obj.rippleAmp ?? 0) > 0.005 ? 'flex' : 'none';
    this.syncContextPanel();
  }

  syncContextPanel() {
    this.syncModeTabs();
    const titleEl = document.getElementById('contextPanelTitle');
    const tagEl = document.getElementById('contextPanelTag');
    const drawToolsWrap = document.getElementById('drawToolsWrap');
    const selectEmptyWrap = document.getElementById('selectEmptyWrap');
    const ctxSelBlock = document.getElementById('ctxSelectionBlock');
    const apWrap = document.getElementById('apertureControlsWrap');
    const apControls = document.getElementById('apertureControls');
    const prWrap = document.getElementById('probeControlsWrap');
    const probeControls = document.getElementById('probeControls');
    const lightsSec = document.getElementById('lightsSection');
    const lightDetail = document.getElementById('lightDetailControls');
    const matSec = document.getElementById('materialsSection');
    const optSec = document.getElementById('objOpticsSection');
    const globalOptSec = document.getElementById('globalOpticsSection');
    const displaySecs = document.getElementById('displayModeSections');
    const matGrid = document.getElementById('materialPresetGrid');
    const iorEl = document.getElementById('iorSlider');
    const curvEl = document.getElementById('curvatureSlider');
    if (!titleEl || !drawToolsWrap || !displaySecs) return;

    const obj = this.getSelectedObject();
    const isMulti = this.multiSelected.length > 1;
    const selKind = obj && !isMulti ? this.selected?.kind : null;

    const toolNames = {
      select: 'Select',
      segment: 'Line',
      lens: 'Bi-Lens',
      plano: 'Plano Lens',
      prism: 'Prism',
      mirror: 'Parabolic Mirror',
      circle: 'Glass Circle',
      shape: 'Bezier Pen',
      grating: 'Grating',
      aperture: 'Aperture',
      sensor: 'Sensor',
      laser: 'Laser Probe',
      light: 'Light Source',
    };
    const objNames = {
      segment: obj?.grating ? 'Diffraction Grating' : obj?.sensor ? 'Sensor Screen' : 'Line',
      lens: obj?.shape === 'plano' ? 'Plano Lens' : 'Bi-Lens',
      prism: `Prism (${this.describeSurface(obj)})`,
      mirror: 'Parabolic Mirror',
      circle: `Circle (${this.describeSurface(obj)})`,
      shape: obj?.closed ? `Bezier ${this.describeSurface(obj)}` : 'Bezier Curve',
      aperture: `Aperture (${obj?.slits ?? 2} slits)`,
      probe: 'Laser Probe',
      light: `Light (${obj?.type === 'beam' ? 'Beam' : obj?.type === 'spot' ? 'Spot' : 'Point'})`,
    };

    const mode = this.panelMode || 'draw';

    if (mode === 'display') {
      titleEl.textContent = 'Display';
      tagEl.textContent = 'Quality & Image';
      drawToolsWrap.style.display = 'none';
      selectEmptyWrap.style.display = 'none';
      ctxSelBlock.style.display = 'none';
      apWrap.style.display = 'none';
      prWrap.style.display = 'none';
      lightsSec.style.display = 'none';
      matSec.style.display = 'none';
      optSec.style.display = 'none';
      globalOptSec.style.display = 'none';
      displaySecs.style.display = 'flex';
      return;
    }

    displaySecs.style.display = 'none';

    if (mode === 'lights') {
      titleEl.textContent = selKind === 'probe' ? 'Laser Probe' : 'Lights & Laser';
      tagEl.textContent = selKind === 'light' ? 'Selected' : selKind === 'probe' ? 'Selected' : `${this.scene?.lights?.length || 0} active`;
      drawToolsWrap.style.display = 'none';
      selectEmptyWrap.style.display = 'none';
      ctxSelBlock.style.display = selKind === 'light' || selKind === 'probe' ? 'flex' : 'none';
      apWrap.style.display = 'none';
      matSec.style.display = 'none';
      optSec.style.display = 'none';
      globalOptSec.style.display = 'none';
      lightsSec.style.display = 'block';
      if (lightDetail) lightDetail.style.display = this.scene?.lights?.length ? 'flex' : 'none';
      prWrap.style.display = 'block';
      if (probeControls) probeControls.style.display = 'flex';
      return;
    }

    // Draw mode or Select mode
    if (mode === 'select' && !isMulti && !selKind) {
      titleEl.textContent = 'Select';
      tagEl.textContent = 'Ready';
      drawToolsWrap.style.display = 'none';
      selectEmptyWrap.style.display = 'flex';
      ctxSelBlock.style.display = 'none';
      apWrap.style.display = 'none';
      prWrap.style.display = 'none';
      lightsSec.style.display = 'none';
      matSec.style.display = 'none';
      optSec.style.display = 'none';
      globalOptSec.style.display = 'none';
      return;
    }

    selectEmptyWrap.style.display = 'none';
    drawToolsWrap.style.display = mode === 'draw' ? 'flex' : 'none';

    // Determine effective subject for contextual sections
    const eff = isMulti ? 'multi' : selKind ? selKind : this.tool;
    if (isMulti) {
      titleEl.textContent = `${this.multiSelected.length} Items`;
      tagEl.textContent = 'Selection';
    } else if (selKind) {
      titleEl.textContent = objNames[selKind] || selKind;
      tagEl.textContent = 'Selected';
    } else {
      titleEl.textContent = 'Draw';
      tagEl.textContent = toolNames[this.tool] || 'Optics';
    }

    const isLightOrProbe = selKind === 'light' || selKind === 'probe';
    const showAperture = eff === 'aperture';
    const showProbe = selKind === 'probe';
    const showLights = selKind === 'light';
    const showMaterial =
      eff === 'segment' || eff === 'lens' || eff === 'plano' || eff === 'prism' ||
      eff === 'mirror' || eff === 'circle' || eff === 'shape' || eff === 'grating' ||
      eff === 'aperture' || eff === 'sensor';
    const isSpecialSeg = selKind === 'segment' && (obj?.grating || obj?.sensor);
    const showIor =
      !isSpecialSeg && (
        eff === 'segment' || eff === 'lens' || eff === 'plano' ||
        eff === 'prism' || eff === 'circle' || eff === 'shape'
      );
    const showCurvature = eff === 'lens' || eff === 'plano' || eff === 'mirror';
    const showObjOptics = showIor || showCurvature;

    const showRipple = showMaterial && !isSpecialSeg && eff !== 'grating' && eff !== 'sensor' && eff !== 'aperture';
    const rAmpEl = document.getElementById('rippleAmpSlider');
    const rFreqEl = document.getElementById('rippleFreqSlider');
    const effRipAmp = selKind && obj && showRipple ? (obj.rippleAmp ?? 0) : (this.brush.rippleAmp ?? 0);
    if (rAmpEl) rAmpEl.style.display = showRipple ? 'flex' : 'none';
    if (rFreqEl) rFreqEl.style.display = showRipple && effRipAmp > 0.005 ? 'flex' : 'none';
    ctxSelBlock.style.display = 'flex';
    apWrap.style.display = showAperture ? 'block' : 'none';
    if (apControls) apControls.style.display = showAperture ? 'flex' : 'none';
    prWrap.style.display = showProbe ? 'block' : 'none';
    if (probeControls) probeControls.style.display = showProbe ? 'flex' : 'none';
    lightsSec.style.display = showLights ? 'block' : 'none';
    if (lightDetail) lightDetail.style.display = showLights ? 'flex' : 'none';
    matSec.style.display = showMaterial ? 'block' : 'none';
    optSec.style.display = showObjOptics ? 'block' : 'none';
    matGrid.style.display = showIor ? 'grid' : 'none';
    iorEl.style.display = showIor ? 'flex' : 'none';
    curvEl.style.display = showCurvature ? 'flex' : 'none';
    // Keep Color Split / Fresnel, Dispersion, Blending & BG Medium always accessible inside Draw mode!
    globalOptSec.style.display = mode === 'draw' && !isLightOrProbe ? 'block' : 'none';
  }

  activeSelectionRefs() {
    if (this.multiSelected.length > 1) return this.multiSelected;
    if (this.selected) return [this.selected];
    return [];
  }

  getObjAngle(obj) {
    return (Math.atan2(obj.y1 - obj.y0, obj.x1 - obj.x0) * 180) / Math.PI;
  }

  setObjAngle(obj, deg) {
    const cx = (obj.x0 + obj.x1) * 0.5;
    const cy = (obj.y0 + obj.y1) * 0.5;
    const half = Math.hypot(obj.x1 - obj.x0, obj.y1 - obj.y0) * 0.5;
    if (half < 0.5) return;
    const rad = (deg * Math.PI) / 180;
    obj.x0 = cx - Math.cos(rad) * half;
    obj.y0 = cy - Math.sin(rad) * half;
    obj.x1 = cx + Math.cos(rad) * half;
    obj.y1 = cy + Math.sin(rad) * half;
  }

  getRotateHandle(obj) {
    if (!obj || !('x0' in obj)) return null;
    const dx = obj.x1 - obj.x0, dy = obj.y1 - obj.y0;
    const L = Math.hypot(dx, dy);
    if (L < 1) return null;
    const cx = (obj.x0 + obj.x1) * 0.5;
    const cy = (obj.y0 + obj.y1) * 0.5;
    const dist = Math.max(38 / this.cam.zoom, Math.min(68 / this.cam.zoom, L * 0.34 + 22 / this.cam.zoom));
    return { cx, cy, x: cx + (dy / L) * dist, y: cy - (dx / L) * dist };
  }

  getFocusHandle(kind, obj) {
    if (!obj || (kind !== 'mirror' && kind !== 'lens')) return null;
    const dx = obj.x1 - obj.x0, dy = obj.y1 - obj.y0;
    const L = Math.hypot(dx, dy);
    if (L < 2) return null;
    const cx = (obj.x0 + obj.x1) * 0.5;
    const cy = (obj.y0 + obj.y1) * 0.5;
    const nx = -dy / L, ny = dx / L;
    const f = obj.f ?? 900;
    let d;
    if (kind === 'mirror') {
      const a = L * 0.5;
      const sag = clamp(f / 2500, -1, 1) * a * 0.65;
      if (Math.abs(sag) < 2) {
        d = f >= 0 ? -240 : 240;
      } else {
        const k = sag / (a * a);
        d = clamp(sag - 1 / (4 * k), -280, 280);
      }
    } else {
      const sign = f >= 0 ? 1 : -1;
      const mag = clamp(Math.abs(f) / 2500, 0, 1);
      d = sign * (34 + mag * 120);
    }
    return { cx, cy, nx, ny, x: cx + nx * d, y: cy + ny * d };
  }

  setFocusFromPoint(kind, obj, px, py) {
    const dx = obj.x1 - obj.x0, dy = obj.y1 - obj.y0;
    const L = Math.hypot(dx, dy);
    if (L < 2) return;
    const cx = (obj.x0 + obj.x1) * 0.5;
    const cy = (obj.y0 + obj.y1) * 0.5;
    const nx = -dy / L, ny = dx / L;
    const proj = (px - cx) * nx + (py - cy) * ny;
    if (kind === 'mirror') {
      const a = L * 0.5;
      const d = Math.abs(proj) < 18 ? (proj >= 0 ? 18 : -18) : proj;
      const disc = d * d + a * a;
      const sag = 0.5 * (d + (d >= 0 ? -Math.sqrt(disc) : Math.sqrt(disc)));
      const f = clamp((sag / (a * 0.65)) * 2500, -2500, 2500);
      obj.f = Math.round(f / 10) * 10;
    } else {
      const sign = proj >= 0 ? 1 : -1;
      const mag = clamp((Math.abs(proj) - 34) / 120, 0, 1);
      obj.f = Math.round((sign * Math.max(0.02, mag) * 2500) / 10) * 10;
    }
    this.brush.f = obj.f;
    this.sliders.curvature?.setValue(obj.f);
  }

  flipSelected() {
    const obj = this.getSelectedObject();
    if (!obj || !this.selected) return;
    if (this.selected.kind === 'light') {
      if (obj.type === 'point') return;
      this.checkpoint();
      let a = (obj.angle ?? 0) + 180;
      if (a > 180) a -= 360;
      obj.angle = a;
      this.sliders.lightAngle.setValue(a);
    } else if ('x0' in obj) {
      this.checkpoint();
      const tx = obj.x0, ty = obj.y0;
      obj.x0 = obj.x1; obj.y0 = obj.y1;
      obj.x1 = tx; obj.y1 = ty;
      this.sliders.objAngle.setValue(this.getObjAngle(obj));
    } else {
      return;
    }
    this.updateHash();
    this.restartTrace();
  }

  nudgeSelection(dx, dy) {
    const refs = this.activeSelectionRefs();
    if (!refs.length) return;
    this.checkpoint();
    for (const ref of refs) {
      const obj = this.findObject(ref);
      if (!obj) continue;
      if (ref.kind === 'light') { obj.x += dx; obj.y += dy; }
      else if (ref.kind === 'circle') { obj.cx += dx; obj.cy += dy; }
      else if (ref.kind === 'shape') {
        for (const n of obj.nodes || []) { n.x += dx; n.y += dy; }
      } else { obj.x0 += dx; obj.y0 += dy; obj.x1 += dx; obj.y1 += dy; }
    }
    this.updateHash();
    this.restartTrace();
  }

  duplicateSelected() {
    const refs = this.activeSelectionRefs().filter((r) => r.kind !== 'probe');
    if (!refs.length) {
      if (this.selected?.kind === 'probe') this.showToast('Only one laser probe is supported');
      return;
    }
    this.checkpoint();
    const listMap = {
      light: this.scene.lights, segment: this.scene.segments, lens: this.scene.lenses,
      prism: this.scene.prisms, mirror: this.scene.mirrors, circle: this.scene.circles,
      aperture: this.scene.apertures, shape: this.scene.shapes,
    };
    const nextRefs = [];
    for (const ref of refs) {
      const obj = this.findObject(ref);
      const list = listMap[ref.kind];
      if (!obj || !list) continue;
      const copy = structuredClone(obj);
      copy.id = nextId(ref.kind);
      if (ref.kind === 'light') { copy.x += 24; copy.y += 24; this.selectedLightId = copy.id; }
      else if (ref.kind === 'circle') { copy.cx += 28; copy.cy += 28; }
      else if (ref.kind === 'shape') {
        for (const n of copy.nodes || []) { n.x += 28; n.y += 28; }
      } else { copy.x0 += 28; copy.y0 += 28; copy.x1 += 28; copy.y1 += 28; }
      list.push(copy);
      nextRefs.push({ kind: ref.kind, id: copy.id });
    }
    this.selected = nextRefs[0] || null;
    this.multiSelected = nextRefs.length > 1 ? nextRefs : [];
    this.syncAllControls();
    this.updateHash();
    this.restartTrace();
  }

  deleteSelected() {
    const refs = this.activeSelectionRefs();
    if (!refs.length) return;
    this.checkpoint();
    const listMap = {
      light: 'lights', segment: 'segments', lens: 'lenses',
      prism: 'prisms', mirror: 'mirrors', circle: 'circles',
      aperture: 'apertures', shape: 'shapes',
    };
    for (const ref of refs) {
      if (ref.kind === 'probe') {
        this.scene.probe = null;
        this.probeCache = null;
        this.tooltip.style.display = 'none';
        continue;
      }
      if (ref.kind === 'light' && this.scene.lights.length <= 1) continue;
      const key = listMap[ref.kind];
      this.scene[key] = this.scene[key].filter((o) => o.id !== ref.id);
    }
    this.selected = null;
    this.multiSelected = [];
    if (!this.getSelectedLight()) this.selectFirstLight();
    this.syncAllControls();
    this.updateHash();
    this.restartTrace();
  }

  // ---- Coordinate & Hit-Testing Helpers (world space with screen-constant tolerances) ----
  rawScreenXY(e) {
    const rect = this.canvas.getBoundingClientRect();
    return [e.clientX - rect.left, e.clientY - rect.top];
  }

  rawWorldXY(e) {
    const [sx, sy] = this.rawScreenXY(e);
    return this.screenToWorld(sx, sy);
  }

  snapWorldXY(e) {
    let [wx, wy] = this.rawWorldXY(e);
    if (this.settings.snapToGrid) {
      const step = this.gridStep();
      wx = Math.round(wx / step) * step;
      wy = Math.round(wy / step) * step;
    }
    return [wx, wy];
  }

  snapAngle(x0, y0, x1, y1, shift) {
    if (!shift) return [x1, y1];
    const dx = x1 - x0, dy = y1 - y0;
    const r = Math.hypot(dx, dy);
    if (r < 1) return [x1, y1];
    const step = Math.PI / 36;
    const a = Math.round(Math.atan2(dy, dx) / step) * step;
    return [x0 + Math.cos(a) * r, y0 + Math.sin(a) * r];
  }

  distToSeg(px, py, x0, y0, x1, y1) {
    const dx = x1 - x0, dy = y1 - y0;
    const len2 = dx * dx + dy * dy;
    if (len2 < 1e-4) return Math.hypot(px - x0, py - y0);
    const t = clamp(((px - x0) * dx + (py - y0) * dy) / len2, 0, 1);
    return Math.hypot(px - (x0 + t * dx), py - (y0 + t * dy));
  }

  pointInPoly(px, py, poly) {
    return pointInPoly(px, py, poly);
  }

  shapeCanClose(nodes) {
    if (!nodes || nodes.length < 2) return false;
    if (nodes.length >= 3) return true;
    return nodes.some((n) => Math.hypot(n.ix || 0, n.iy || 0) >= 0.25 || Math.hypot(n.ox || 0, n.oy || 0) >= 0.25);
  }

  finishPenShape(closed = true) {
    if (!this.penDraft || this.penDraft.nodes.length < 2) {
      this.penDraft = null;
      this.drawOverlay();
      return;
    }
    const isClosed = closed && this.shapeCanClose(this.penDraft.nodes);
    this.checkpoint();
    const sh = {
      id: nextId('shape'),
      closed: isClosed,
      nodes: this.penDraft.nodes.map((n) => ({
        x: n.x, y: n.y, ix: n.ix || 0, iy: n.iy || 0, ox: n.ox || 0, oy: n.oy || 0,
      })),
      ior: this.brush.ior,
      diffuse: this.brush.diffuse,
      reflective: this.brush.reflective,
      transmissive: this.brush.transmissive,
      rippleAmp: this.brush.rippleAmp ?? 0,
      rippleFreq: this.brush.rippleFreq ?? 6,
      color: this.brush.color.slice(),
    };
    this.scene.shapes.push(sh);
    this.penDraft = null;
    this.selected = { kind: 'shape', id: sh.id };
    this.multiSelected = [];
    this.syncSelectionUI();
    this.updateHash();
    this.restartTrace();
  }

  objectCenter(kind, obj) {
    if (kind === 'light' || kind === 'probe') return [obj.x, obj.y];
    if (kind === 'circle') return [obj.cx, obj.cy];
    if (kind === 'shape') {
      const ns = obj.nodes || [];
      if (!ns.length) return [0, 0];
      let sx = 0, sy = 0;
      for (const n of ns) { sx += n.x; sy += n.y; }
      return [sx / ns.length, sy / ns.length];
    }
    return [(obj.x0 + obj.x1) * 0.5, (obj.y0 + obj.y1) * 0.5];
  }

  hitTest(x, y) {
    const invZ = 1 / this.cam.zoom;
    const tol = (px) => px * invZ;
    // Laser probe origin, aim handle (when selected), and beam body for easy re-selection
    if (this.scene.probe?.enabled) {
      const pr = this.scene.probe;
      const probeActive = this.selected?.kind === 'probe' || this.tool === 'laser';
      if (probeActive) {
        const prad = ((pr.angle ?? 0) * Math.PI) / 180;
        const ax = pr.x + Math.cos(prad) * tol(44);
        const ay = pr.y + Math.sin(prad) * tol(44);
        if (Math.hypot(x - ax, y - ay) < tol(12)) return { kind: 'probe', id: 'probe', part: 'aim' };
      }
      if (Math.hypot(x - pr.x, y - pr.y) < tol(13)) return { kind: 'probe', id: 'probe', part: 'body' };
      if (this.probeCache?.pts && this.probeCache.pts.length >= 2) {
        for (let i = 0; i < this.probeCache.pts.length - 1; i++) {
          const a = this.probeCache.pts[i], b = this.probeCache.pts[i + 1];
          if (this.distToSeg(x, y, a.x, a.y, b.x, b.y) < tol(9)) {
            return { kind: 'probe', id: 'probe', part: 'beam' };
          }
        }
      }
    }
    const selObj = this.getSelectedObject();
    if (selObj && this.multiSelected.length <= 1) {
      if (this.selected.kind === 'light') {
        const rad = ((selObj.angle ?? 0) * Math.PI) / 180;
        if (selObj.type !== 'point') {
          const ax = selObj.x + Math.cos(rad) * tol(44);
          const ay = selObj.y + Math.sin(rad) * tol(44);
          if (Math.hypot(x - ax, y - ay) < tol(12)) return { kind: 'light', id: selObj.id, part: 'aim' };
        }
        if (selObj.type === 'beam') {
          const px = -Math.sin(rad), py = Math.cos(rad);
          const hw = (selObj.width ?? 80) * 0.5;
          if (Math.hypot(x - (selObj.x + px * hw), y - (selObj.y + py * hw)) < tol(11)) return { kind: 'light', id: selObj.id, part: 'width' };
          if (Math.hypot(x - (selObj.x - px * hw), y - (selObj.y - py * hw)) < tol(11)) return { kind: 'light', id: selObj.id, part: 'width' };
        } else if (selObj.type === 'spot') {
          const half = ((selObj.spread ?? 40) * 0.5 * Math.PI) / 180;
          const r = tol(58);
          for (const sgn of [-1, 1]) {
            const sx = selObj.x + Math.cos(rad + sgn * half) * r;
            const sy = selObj.y + Math.sin(rad + sgn * half) * r;
            if (Math.hypot(x - sx, y - sy) < tol(11)) return { kind: 'light', id: selObj.id, part: 'spread' };
          }
        }
      } else if (this.selected.kind === 'circle') {
        if (Math.hypot(x - (selObj.cx + selObj.r), y - selObj.cy) < tol(12)) return { kind: 'circle', id: selObj.id, part: 'radius' };
      } else if (this.selected.kind === 'shape') {
        const nodes = selObj.nodes || [];
        for (let i = 0; i < nodes.length; i++) {
          const n = nodes[i];
          if (Math.hypot(n.ix || 0, n.iy || 0) > 1 && Math.hypot(x - (n.x + n.ix), y - (n.y + n.iy)) < tol(10)) {
            return { kind: 'shape', id: selObj.id, part: 'in', idx: i };
          }
          if (Math.hypot(n.ox || 0, n.oy || 0) > 1 && Math.hypot(x - (n.x + n.ox), y - (n.y + n.oy)) < tol(10)) {
            return { kind: 'shape', id: selObj.id, part: 'out', idx: i };
          }
        }
        for (let i = 0; i < nodes.length; i++) {
          if (Math.hypot(x - nodes[i].x, y - nodes[i].y) < tol(11)) {
            return { kind: 'shape', id: selObj.id, part: 'node', idx: i };
          }
        }
      } else if ('x0' in selObj) {
        const fh = this.getFocusHandle(this.selected.kind, selObj);
        if (fh && Math.hypot(x - fh.x, y - fh.y) < tol(12)) return { kind: this.selected.kind, id: selObj.id, part: 'focus' };
        const rh = this.getRotateHandle(selObj);
        if (rh && Math.hypot(x - rh.x, y - rh.y) < tol(12)) return { kind: this.selected.kind, id: selObj.id, part: 'rot' };
        if (Math.hypot(x - selObj.x0, y - selObj.y0) < tol(12)) return { kind: this.selected.kind, id: selObj.id, part: 'p0' };
        if (Math.hypot(x - selObj.x1, y - selObj.y1) < tol(12)) return { kind: this.selected.kind, id: selObj.id, part: 'p1' };
      }
    }
    for (const l of this.scene.lights) {
      if (Math.hypot(x - l.x, y - l.y) < tol(14)) return { kind: 'light', id: l.id, part: 'body' };
    }
    for (const c of this.scene.circles) {
      if ((c.rippleAmp ?? 0) > 0.005) {
        const poly = circlePerimeterPoints(c, 72);
        for (let i = 0; i < poly.length; i++) {
          const a = poly[i], b = poly[(i + 1) % poly.length];
          if (this.distToSeg(x, y, a.x, a.y, b.x, b.y) < tol(12)) return { kind: 'circle', id: c.id, part: 'body' };
        }
        if (this.pointInPoly(x, y, poly)) return { kind: 'circle', id: c.id, part: 'body' };
      } else if (Math.abs(Math.hypot(x - c.cx, y - c.cy) - c.r) < tol(12) || Math.hypot(x - c.cx, y - c.cy) < c.r * 0.45) {
        return { kind: 'circle', id: c.id, part: 'body' };
      }
    }
    for (const p of this.scene.prisms) {
      if ((p.rippleAmp ?? 0) > 0.005) {
        const poly = prismWavyPoints(p);
        if (!poly || poly.length < 3) continue;
        for (let i = 0; i < poly.length; i++) {
          const a = poly[i], b = poly[(i + 1) % poly.length];
          if (this.distToSeg(x, y, a.x, a.y, b.x, b.y) < tol(11)) return { kind: 'prism', id: p.id, part: 'body' };
        }
        if (this.pointInPoly(x, y, poly)) return { kind: 'prism', id: p.id, part: 'body' };
      } else {
        const v = prismVertices(p);
        if (!v) continue;
        for (let i = 0; i < 3; i++) {
          if (this.distToSeg(x, y, v[i].x, v[i].y, v[(i + 1) % 3].x, v[(i + 1) % 3].y) < tol(11)) {
            return { kind: 'prism', id: p.id, part: 'body' };
          }
        }
      }
    }
    for (const sh of this.scene.shapes || []) {
      const poly = (sh.rippleAmp ?? 0) > 0.005 ? shapeWavyData(sh).poly : flattenShapePolyline(sh);
      if (poly.length < 2) continue;
      const edgeCount = sh.closed && poly.length >= 3 ? poly.length : poly.length - 1;
      for (let i = 0; i < edgeCount; i++) {
        const a = poly[i], b = poly[(i + 1) % poly.length];
        if (this.distToSeg(x, y, a.x, a.y, b.x, b.y) < tol(11)) {
          return { kind: 'shape', id: sh.id, part: 'body' };
        }
      }
      if (sh.closed && poly.length >= 3 && this.pointInPoly(x, y, poly)) {
        return { kind: 'shape', id: sh.id, part: 'body' };
      }
    }
    for (const ap of this.scene.apertures || []) {
      if (this.distToSeg(x, y, ap.x0, ap.y0, ap.x1, ap.y1) < tol(14)) return { kind: 'aperture', id: ap.id, part: 'body' };
    }
    for (const l of this.scene.lenses) {
      if ((l.rippleAmp ?? 0) > 0.005) {
        const poly = lensWavyPoints(l, 24);
        if (poly && poly.length >= 3) {
          for (let i = 0; i < poly.length; i++) {
            const a = poly[i], b = poly[(i + 1) % poly.length];
            if (this.distToSeg(x, y, a.x, a.y, b.x, b.y) < tol(12)) return { kind: 'lens', id: l.id, part: 'body' };
          }
          if (this.pointInPoly(x, y, poly)) return { kind: 'lens', id: l.id, part: 'body' };
        }
      } else if (this.distToSeg(x, y, l.x0, l.y0, l.x1, l.y1) < tol(16)) {
        return { kind: 'lens', id: l.id, part: 'body' };
      }
    }
    for (const m of this.scene.mirrors) {
      if ((m.rippleAmp ?? 0) > 0.005) {
        const pts = mirrorWavyPoints(m, 48);
        if (pts && pts.length >= 2) {
          for (let i = 0; i < pts.length - 1; i++) {
            if (this.distToSeg(x, y, pts[i].x, pts[i].y, pts[i + 1].x, pts[i + 1].y) < tol(12)) {
              return { kind: 'mirror', id: m.id, part: 'body' };
            }
          }
        }
      } else if (this.distToSeg(x, y, m.x0, m.y0, m.x1, m.y1) < tol(16)) {
        return { kind: 'mirror', id: m.id, part: 'body' };
      }
    }
    for (const s of this.scene.segments) {
      if (!s.grating && !s.sensor && (s.rippleAmp ?? 0) > 0.005) {
        const pts = segmentWavyPoints(s);
        for (let i = 0; i < pts.length - 1; i++) {
          if (this.distToSeg(x, y, pts[i].x, pts[i].y, pts[i + 1].x, pts[i + 1].y) < tol(11)) {
            return { kind: 'segment', id: s.id, part: 'body' };
          }
        }
      } else if (this.distToSeg(x, y, s.x0, s.y0, s.x1, s.y1) < tol(11)) {
        return { kind: 'segment', id: s.id, part: 'body' };
      }
    }
    return null;
  }

  onPointerDown(e) {
    // Alt+Shift+Drag rotates the workspace around viewport center
    if (e.button === 0 && e.altKey && e.shiftKey) {
      e.preventDefault();
      const [sx, sy] = this.rawScreenXY(e);
      const startAng = Math.atan2(sy - this.height * 0.5, sx - this.width * 0.5);
      this.dragState = { mode: 'rotcam', startAng, origRot: this.cam.rot || 0 };
      this.overlay.parentElement.style.cursor = 'grabbing';
      return;
    }
    // Middle-drag, Right-drag, or Alt+Left-drag pans the optical bench (stationary right-click opens context menu)
    if (e.button === 1 || e.button === 2 || (e.button === 0 && e.altKey)) {
      e.preventDefault();
      this.closeCanvasContextMenu();
      const [sx, sy] = this.rawScreenXY(e);
      this.dragState = {
        mode: 'pan',
        startSX: sx, startSY: sy,
        clientX: e.clientX, clientY: e.clientY,
        isRightClick: e.button === 2,
        moved: false,
        origCamX: this.cam.x, origCamY: this.cam.y,
      };
      this.overlay.parentElement.style.cursor = 'grabbing';
      return;
    }
    this.closeCanvasContextMenu();
    if (e.button !== 0 && e.pointerType === 'mouse') return;

    const [wx, wy] = this.rawWorldXY(e);
    const [sx, sy] = this.snapWorldXY(e);

    if (this.tool === 'eyedropper') {
      const hit = this.hitTest(wx, wy);
      if (!hit || hit.kind === 'light' || hit.kind === 'probe') {
        this.showToast('Click an optic to pick its material');
        return;
      }
      const obj = this.findObject(hit);
      if (!obj) return;
      const targets = this.activeSelectionRefs().filter((r) => r.kind !== 'light' && r.kind !== 'probe');
      const isSoleSame = targets.length === 1 && targets[0].kind === hit.kind && targets[0].id === hit.id;
      if (targets.length > 0 && !isSoleSame) {
        this.applyMaterialFromObjectToTargets(hit.kind, obj, targets);
      } else {
        this.sampleMaterialFromObject(hit.kind, obj);
      }
      this.setTool(this._prevToolBeforeEyedropper || 'segment', { skipModeSwitch: true });
      return;
    }

    const lightHit = this.scene.lights.find((l) => Math.hypot(wx - l.x, wy - l.y) < 14 / this.cam.zoom);
    if (this.tool === 'select' || (lightHit && this.tool !== 'light' && e.shiftKey)) {
      const hit = this.hitTest(wx, wy);
      if (hit) {
        if (hit.kind === 'probe') {
          this.selected = { kind: 'probe', id: 'probe' };
          this.multiSelected = [];
          this.panelMode = 'lights';
          this.syncModeTabs();
          this.syncLightControls();
          this.syncSelectionUI();
          this.updateInspectorCache();
          this.drawOverlay();
          if (hit.part !== 'beam') {
            this.dragState = { mode: 'probe', part: hit.part, startX: sx, startY: sy, orig: structuredClone(this.scene.probe), checkpointed: false };
          }
          return;
        }
        if (hit.part === 'body' && this.multiSelected.length > 1 && this.isRefSelected(hit.kind, hit.id)) {
          const origs = this.multiSelected.map((r) => ({ ref: r, orig: structuredClone(this.findObject(r)) }));
          this.dragState = { mode: 'group', startX: sx, startY: sy, origs, checkpointed: false };
        } else {
          this.selected = { kind: hit.kind, id: hit.id };
          this.multiSelected = [];
          if (hit.kind === 'light') this.selectedLightId = hit.id;
          this.dragState = { mode: 'edit', hit, startX: sx, startY: sy, orig: structuredClone(this.getSelectedObject()), checkpointed: false };
        }
        this.panelMode = hit.kind === 'light' ? 'lights' : 'select';
        this.syncModeTabs();
        this.syncLightControls();
        this.syncSelectionUI();
        this.drawOverlay();
      } else {
        this.clearSelection();
        this.boxSelect = { x0: wx, y0: wy, x1: wx, y1: wy };
        this.dragState = { mode: 'box' };
      }
      return;
    }

    if (this.tool === 'laser') {
      if (this.scene.probe?.enabled) {
        const pr = this.scene.probe;
        const prad = ((pr.angle ?? 0) * Math.PI) / 180;
        const tol = 13 / this.cam.zoom;
        if (Math.hypot(wx - (pr.x + Math.cos(prad) * 44 / this.cam.zoom), wy - (pr.y + Math.sin(prad) * 44 / this.cam.zoom)) < tol) {
          this.checkpoint();
          this.selected = { kind: 'probe', id: 'probe' };
          this.multiSelected = [];
          this.dragState = { mode: 'probe', part: 'aim', startX: sx, startY: sy, orig: structuredClone(pr) };
          this.syncSelectionUI();
          this.drawOverlay();
          return;
        }
        if (Math.hypot(wx - pr.x, wy - pr.y) < tol) {
          this.checkpoint();
          this.selected = { kind: 'probe', id: 'probe' };
          this.multiSelected = [];
          this.dragState = { mode: 'probe', part: 'body', startX: sx, startY: sy, orig: structuredClone(pr) };
          this.syncSelectionUI();
          this.drawOverlay();
          return;
        }
      }
      this.checkpoint();
      this.scene.probe = { enabled: true, x: sx, y: sy, angle: 0, lambda: this.brush.probeLambda };
      this.selected = { kind: 'probe', id: 'probe' };
      this.multiSelected = [];
      this.dragState = { mode: 'probe', part: 'aim', startX: sx, startY: sy, orig: structuredClone(this.scene.probe) };
      this.syncSelectionUI();
      this.updateInspectorCache();
      this.drawOverlay();
      return;
    }

    if (this.tool === 'shape') {
      if (!this.penDraft) {
        this.penDraft = { nodes: [], hoverStart: false, dragNodeIdx: -1, cursorX: sx, cursorY: sy };
      }
      const nodes = this.penDraft.nodes;
      if (this.shapeCanClose(nodes)) {
        const closeTol = 14 / this.cam.zoom;
        if (Math.hypot(wx - nodes[0].x, wy - nodes[0].y) < closeTol) {
          this.finishPenShape(true);
          return;
        }
      }
      let px = sx, py = sy;
      if (nodes.length > 0) {
        const prev = nodes[nodes.length - 1];
        if (e.shiftKey) [px, py] = this.snapAngle(prev.x, prev.y, px, py, true);
        if (Math.hypot(px - prev.x, py - prev.y) < 4 / this.cam.zoom) return;
      }
      nodes.push({ x: px, y: py, ix: 0, iy: 0, ox: 0, oy: 0 });
      this.penDraft.dragNodeIdx = nodes.length - 1;
      this.penDraft.cursorX = px;
      this.penDraft.cursorY = py;
      this.dragState = { mode: 'penHandle', idx: nodes.length - 1 };
      this.drawOverlay();
      return;
    }

    if (this.tool === 'light') {
      this.checkpoint();
      const nl = this.normalizeLight({ type: 'beam', x: sx, y: sy, angle: 0, spread: 40, width: 56, color: [1, 1, 1], intensity: 1.0 });
      this.scene.lights.push(nl);
      this.selectedLightId = nl.id;
      this.selected = { kind: 'light', id: nl.id };
      this.multiSelected = [];
      this.syncLightControls();
      this.syncSelectionUI();
      this.updateHash();
      this.restartTrace();
      return;
    }

    this.startDraw(this.tool, sx, sy);
  }

  startDraw(kind, x, y) {
    this.checkpoint();
    const id = nextId(kind);
    let obj;
    if (kind === 'circle') {
      obj = {
        id, cx: x, cy: y, r: 8 / this.cam.zoom,
        ior: this.brush.ior, diffuse: this.brush.diffuse, reflective: this.brush.reflective,
        transmissive: this.brush.transmissive,
        rippleAmp: this.brush.rippleAmp ?? 0, rippleFreq: this.brush.rippleFreq ?? 6,
        color: this.brush.color.slice(),
      };
      this.scene.circles.push(obj);
    } else if (kind === 'lens' || kind === 'plano') {
      obj = {
        id, shape: kind === 'plano' ? 'plano' : 'bi',
        x0: x, y0: y, x1: x, y1: y, r: 12, f: this.brush.f,
        ior: this.brush.ior, diffuse: this.brush.diffuse, reflective: this.brush.reflective,
        transmissive: this.brush.transmissive,
        rippleAmp: this.brush.rippleAmp ?? 0, rippleFreq: this.brush.rippleFreq ?? 6,
        color: this.brush.color.slice(),
      };
      this.scene.lenses.push(obj);
      kind = 'lens';
    } else if (kind === 'prism') {
      obj = {
        id, x0: x, y0: y, x1: x, y1: y,
        ior: this.brush.ior, diffuse: this.brush.diffuse, reflective: this.brush.reflective,
        transmissive: this.brush.transmissive,
        rippleAmp: this.brush.rippleAmp ?? 0, rippleFreq: this.brush.rippleFreq ?? 6,
        color: this.brush.color.slice(),
      };
      this.scene.prisms.push(obj);
    } else if (kind === 'mirror') {
      obj = {
        id, x0: x, y0: y, x1: x, y1: y, f: this.brush.f ?? -950,
        ior: 1.5, diffuse: 0, reflective: 1, transmissive: 0,
        rippleAmp: this.brush.rippleAmp ?? 0, rippleFreq: this.brush.rippleFreq ?? 6,
        color: this.brush.color.slice(),
      };
      this.scene.mirrors.push(obj);
    } else if (kind === 'grating') {
      obj = {
        id, x0: x, y0: y, x1: x, y1: y,
        diffuse: 0, reflective: 0, transmissive: 1, ior: 1.0,
        grating: true, gratingLines: this.brush.gratingLines,
        color: this.brush.color.slice(),
      };
      this.scene.segments.push(obj);
      kind = 'segment';
    } else if (kind === 'aperture') {
      obj = {
        id, x0: x, y0: y, x1: x, y1: y,
        slits: this.brush.slits,
        slitWidth: this.brush.slitWidth,
        slitSpacing: this.brush.slitSpacing,
        diffuse: 0, reflective: 0, transmissive: 0,
        color: this.brush.color.slice(),
      };
      this.scene.apertures.push(obj);
    } else if (kind === 'sensor') {
      obj = {
        id, x0: x, y0: y, x1: x, y1: y,
        diffuse: 0.45, reflective: 0, transmissive: 0, ior: 1.0,
        sensor: true, color: [1, 1, 1],
      };
      this.scene.segments.push(obj);
      kind = 'segment';
    } else {
      obj = {
        id, x0: x, y0: y, x1: x, y1: y,
        diffuse: this.brush.diffuse, reflective: this.brush.reflective,
        transmissive: this.brush.transmissive, ior: this.brush.ior,
        rippleAmp: this.brush.rippleAmp ?? 0, rippleFreq: this.brush.rippleFreq ?? 6,
        color: this.brush.color.slice(),
      };
      this.scene.segments.push(obj);
      kind = 'segment';
    }
    this.selected = { kind, id };
    this.multiSelected = [];
    this.dragState = { mode: 'draw', kind, id, x0: x, y0: y };
    this.syncSelectionUI();
    this.drawOverlay();
  }

  onPointerMove(e) {
    const [screenX, screenY] = this.rawScreenXY(e);
    if (this.dragState?.mode === 'rotcam') {
      const ang = Math.atan2(screenY - this.height * 0.5, screenX - this.width * 0.5);
      this.setRotation(this.dragState.origRot + (ang - this.dragState.startAng));
      return;
    }
    if (this.dragState?.mode === 'pan') {
      const sdx = screenX - this.dragState.startSX;
      const sdy = screenY - this.dragState.startSY;
      if (Math.hypot(sdx, sdy) > 4) this.dragState.moved = true;
      if (!this.dragState.moved && this.dragState.isRightClick) return;
      const rot = this.cam.rot || 0;
      const cs = Math.cos(rot);
      const sn = Math.sin(rot);
      const dx = (sdx * cs + sdy * sn) / this.cam.zoom;
      const dy = (-sdx * sn + sdy * cs) / this.cam.zoom;
      this.cam.x = this.dragState.origCamX - dx;
      this.cam.y = this.dragState.origCamY - dy;
      this.restartTrace();
      return;
    }

    const [wx, wy] = this.screenToWorld(screenX, screenY);
    if (this.coordsEl) {
      this.coordsEl.textContent = `${Math.round(wx)}, ${Math.round(wy)}`;
      this.coordsEl.classList.add('visible');
    }
    if (!this.dragState) {
      if (this.tool === 'eyedropper') {
        const hit = this.hitTest(wx, wy);
        const valid = hit && hit.kind !== 'light' && hit.kind !== 'probe' ? { kind: hit.kind, id: hit.id } : null;
        const prev = this.hoverEyedropper;
        const changed = (valid?.kind !== prev?.kind) || (valid?.id !== prev?.id);
        this.hoverEyedropper = valid;
        if (valid) {
          const obj = this.findObject(valid);
          if (obj) {
            const hex = rgbToHex(obj.color || [1, 1, 1]);
            const targets = this.activeSelectionRefs().filter((r) => r.kind !== 'light' && r.kind !== 'probe');
            const isSoleSame = targets.length === 1 && targets[0].kind === valid.kind && targets[0].id === valid.id;
            const willApply = targets.length > 0 && !isSoleSame;
            const mode = willApply
              ? (targets.length > 1 ? `Click: Apply to ${targets.length} selected` : 'Click: Apply to selected')
              : 'Click: Sample to brush';
            const surf = this.describeSurface(obj);
            const iorStr = 'ior' in obj && !obj.sensor && !obj.grating ? ` · n=${(obj.ior ?? 1.5).toFixed(2)}` : '';
            const ripStr = (obj.rippleAmp ?? 0) > 0.005 ? ` · Rip ${Math.round(obj.rippleAmp * 100)}%` : '';
            this.tooltip.style.display = 'block';
            this.tooltip.style.left = `${clamp(screenX + 14, 8, Math.max(8, this.width - 210))}px`;
            this.tooltip.style.top = `${clamp(screenY - 52, 8, Math.max(8, this.height - 70))}px`;
            this.tooltip.innerHTML =
              `<b><span style="display:inline-block;width:8px;height:8px;border-radius:2px;background:${hex};border:1px solid rgba(255,255,255,0.4);vertical-align:middle;margin-right:4px"></span>${valid.kind} · ${surf}</b><br>` +
              `${hex}${iorStr}${ripStr}<br><span style="opacity:0.72">${mode}</span>`;
          }
        } else {
          this.tooltip.style.display = 'none';
        }
        if (changed) this.drawOverlay();
        return;
      }
      if (this.penDraft && this.penDraft.nodes.length > 0) {
        let [cx, cy] = this.snapWorldXY(e);
        const nodes = this.penDraft.nodes;
        const hoverStart = this.shapeCanClose(nodes) && Math.hypot(wx - nodes[0].x, wy - nodes[0].y) < 14 / this.cam.zoom;
        if (hoverStart) { cx = nodes[0].x; cy = nodes[0].y; }
        else if (e.shiftKey) {
          const prev = nodes[nodes.length - 1];
          [cx, cy] = this.snapAngle(prev.x, prev.y, cx, cy, true);
        }
        this.penDraft.cursorX = cx;
        this.penDraft.cursorY = cy;
        this.penDraft.hoverStart = hoverStart;
        this.drawOverlay();
      }
      const hasProbePath = !!(this.scene.probe?.enabled && this.probeCache?.pts?.length >= 2);
      const prevProbeHover = this.probeHover;
      const nextProbeHover = hasProbePath ? this.hitTestProbe(wx, wy) : null;
      const probeHoverChanged =
        (nextProbeHover?.hitIdx ?? -1) !== (prevProbeHover?.hitIdx ?? -1) ||
        (nextProbeHover?.segIdx ?? -1) !== (prevProbeHover?.segIdx ?? -1) ||
        !!nextProbeHover !== !!prevProbeHover;
      this.probeHover = nextProbeHover;

      const probeActive = this.selected?.kind === 'probe' || this.tool === 'laser';
      if (this.settings.showRayInspector || (probeActive && this.probeCache?.hits?.length) || nextProbeHover) {
        this.updateTooltip(screenX, screenY, wx, wy);
      } else {
        this.tooltip.style.display = 'none';
      }
      if (probeHoverChanged) this.drawOverlay();
      let near = null;
      const hoverR = 32 / this.cam.zoom;
      for (const l of this.scene.lights) {
        if (Math.hypot(wx - l.x, wy - l.y) < hoverR) { near = l.id; break; }
      }
      if (near !== this.hoverLightId) {
        this.hoverLightId = near;
        this.drawOverlay();
      }
      return;
    }

    if (this.dragState.mode === 'box') {
      this.boxSelect.x1 = wx;
      this.boxSelect.y1 = wy;
      this.drawOverlay();
      return;
    }

    if (this.dragState.mode === 'penHandle' && this.penDraft) {
      const n = this.penDraft.nodes[this.dragState.idx];
      if (!n) return;
      let hx = wx, hy = wy;
      if (e.shiftKey) [hx, hy] = this.snapAngle(n.x, n.y, hx, hy, true);
      const dx = hx - n.x, dy = hy - n.y;
      if (Math.hypot(dx, dy) * this.cam.zoom > 3) {
        n.ox = dx; n.oy = dy;
        if (!e.altKey) { n.ix = -dx; n.iy = -dy; }
      } else {
        n.ox = 0; n.oy = 0;
        if (!e.altKey) { n.ix = 0; n.iy = 0; }
      }
      this.penDraft.cursorX = n.x;
      this.penDraft.cursorY = n.y;
      this.drawOverlay();
      return;
    }

    const [sx, sy] = this.snapWorldXY(e);
    if (this.dragState.mode === 'probe' && this.scene.probe?.enabled) {
      if (!this.dragState.checkpointed) {
        this.checkpoint();
        this.dragState.checkpointed = true;
      }
      const pr = this.scene.probe;
      if (this.dragState.part === 'aim') {
        let deg = (Math.atan2(wy - pr.y, wx - pr.x) * 180) / Math.PI;
        if (e.shiftKey) deg = Math.round(deg / 5) * 5;
        pr.angle = deg;
      } else {
        pr.x = this.dragState.orig.x + (sx - this.dragState.startX);
        pr.y = this.dragState.orig.y + (sy - this.dragState.startY);
      }
      this.updateInspectorCache();
      this.drawOverlay();
      return;
    }

    if (this.dragState.mode === 'group') {
      if (!this.dragState.checkpointed) {
        this.checkpoint();
        this.dragState.checkpointed = true;
      }
      const dx = sx - this.dragState.startX;
      const dy = sy - this.dragState.startY;
      for (const item of this.dragState.origs) {
        const obj = this.findObject(item.ref);
        if (!obj) continue;
        if (item.ref.kind === 'light') { obj.x = item.orig.x + dx; obj.y = item.orig.y + dy; }
        else if (item.ref.kind === 'circle') { obj.cx = item.orig.cx + dx; obj.cy = item.orig.cy + dy; }
        else if (item.ref.kind === 'shape') {
          for (let i = 0; i < (obj.nodes || []).length; i++) {
            obj.nodes[i].x = item.orig.nodes[i].x + dx;
            obj.nodes[i].y = item.orig.nodes[i].y + dy;
          }
        } else { obj.x0 = item.orig.x0 + dx; obj.y0 = item.orig.y0 + dy; obj.x1 = item.orig.x1 + dx; obj.y1 = item.orig.y1 + dy; }
      }
      this.restartTrace();
      return;
    }

    if (this.dragState.mode === 'draw') {
      const obj = this.getSelectedObject();
      if (!obj) return;
      if (this.dragState.kind === 'circle') {
        obj.r = Math.max(4, Math.hypot(sx - obj.cx, sy - obj.cy));
      } else {
        const [ex, ey] = this.snapAngle(this.dragState.x0, this.dragState.y0, sx, sy, e.shiftKey);
        obj.x1 = ex;
        obj.y1 = ey;
        this.sliders.objAngle?.setValue(this.getObjAngle(obj));
      }
      this.restartTrace();
    } else if (this.dragState.mode === 'edit') {
      const obj = this.getSelectedObject();
      if (!obj) return;
      if (!this.dragState.checkpointed) {
        this.checkpoint();
        this.dragState.checkpointed = true;
      }
      const { hit, startX, startY, orig } = this.dragState;
      const dx = sx - startX, dy = sy - startY;
      if (hit.kind === 'light') {
        if (hit.part === 'aim') {
          let deg = (Math.atan2(wy - obj.y, wx - obj.x) * 180) / Math.PI;
          if (e.shiftKey) deg = Math.round(deg / 5) * 5;
          obj.angle = deg;
          this.sliders.lightAngle.setValue(obj.angle);
        } else if (hit.part === 'width') {
          const rad = ((obj.angle ?? 0) * Math.PI) / 180;
          const dist = Math.abs(-(wx - obj.x) * Math.sin(rad) + (wy - obj.y) * Math.cos(rad));
          obj.width = clamp(Math.round(dist * 2), 4, 400);
          this.sliders.lightWidth.setValue(obj.width);
        } else if (hit.part === 'spread') {
          const rad = ((obj.angle ?? 0) * Math.PI) / 180;
          const pAng = Math.atan2(wy - obj.y, wx - obj.x);
          const diff = Math.abs(((pAng - rad + Math.PI * 3) % (Math.PI * 2)) - Math.PI);
          obj.spread = clamp(Math.round((diff * 2 * 180) / Math.PI), 2, 180);
          this.sliders.lightSpread.setValue(obj.spread);
        } else {
          obj.x = orig.x + dx;
          obj.y = orig.y + dy;
        }
      } else if (hit.kind === 'circle') {
        if (hit.part === 'radius') obj.r = Math.max(4, Math.hypot(sx - obj.cx, sy - obj.cy));
        else { obj.cx = orig.cx + dx; obj.cy = orig.cy + dy; }
      } else if (hit.kind === 'shape') {
        const nodes = obj.nodes || [];
        if (hit.part === 'node' && nodes[hit.idx]) {
          nodes[hit.idx].x = sx;
          nodes[hit.idx].y = sy;
        } else if (hit.part === 'in' && nodes[hit.idx]) {
          const n = nodes[hit.idx];
          let hx = wx, hy = wy;
          if (e.shiftKey) [hx, hy] = this.snapAngle(n.x, n.y, hx, hy, true);
          n.ix = hx - n.x; n.iy = hy - n.y;
          if (!e.altKey) { n.ox = -n.ix; n.oy = -n.iy; }
        } else if (hit.part === 'out' && nodes[hit.idx]) {
          const n = nodes[hit.idx];
          let hx = wx, hy = wy;
          if (e.shiftKey) [hx, hy] = this.snapAngle(n.x, n.y, hx, hy, true);
          n.ox = hx - n.x; n.oy = hy - n.y;
          if (!e.altKey) { n.ix = -n.ox; n.iy = -n.oy; }
        } else {
          for (let i = 0; i < nodes.length; i++) {
            nodes[i].x = orig.nodes[i].x + dx;
            nodes[i].y = orig.nodes[i].y + dy;
          }
        }
      } else {
        if (hit.part === 'focus') {
          this.setFocusFromPoint(hit.kind, obj, wx, wy);
        } else if (hit.part === 'rot') {
          const cx = (obj.x0 + obj.x1) * 0.5;
          const cy = (obj.y0 + obj.y1) * 0.5;
          let deg = (Math.atan2(wy - cy, wx - cx) * 180) / Math.PI + 90;
          if (e.shiftKey) deg = Math.round(deg / 5) * 5;
          while (deg > 180) deg -= 360;
          while (deg < -180) deg += 360;
          this.setObjAngle(obj, deg);
          this.sliders.objAngle.setValue(deg);
        } else if (hit.part === 'p0') {
          const [ex, ey] = this.snapAngle(obj.x1, obj.y1, sx, sy, e.shiftKey);
          obj.x0 = ex; obj.y0 = ey;
          this.sliders.objAngle.setValue(this.getObjAngle(obj));
        } else if (hit.part === 'p1') {
          const [ex, ey] = this.snapAngle(obj.x0, obj.y0, sx, sy, e.shiftKey);
          obj.x1 = ex; obj.y1 = ey;
          this.sliders.objAngle.setValue(this.getObjAngle(obj));
        } else {
          obj.x0 = orig.x0 + dx; obj.y0 = orig.y0 + dy;
          obj.x1 = orig.x1 + dx; obj.y1 = orig.y1 + dy;
        }
      }
      this.restartTrace();
    }
  }

  closeCanvasContextMenu() {
    this.ctxMenuEl?.classList.remove('open');
  }

  openCanvasContextMenu(clientX, clientY, screenX, screenY) {
    const menu = this.ctxMenuEl;
    if (!menu) return;
    const [wx, wy] = this.screenToWorld(screenX, screenY);
    const hit = this.hitTest(wx, wy);
    if (hit) {
      this.selected = { kind: hit.kind, id: hit.id };
      if (hit.kind === 'light') this.selectedLightId = hit.id;
      this.multiSelected = [];
      this.syncLightControls();
      this.syncSelectionUI();
      this.drawOverlay();
    }
    const obj = this.getSelectedObject();
    const hasSel = !!obj || this.multiSelected.length > 0;
    const canFlip = obj && (('x0' in obj) || (this.selected?.kind === 'light' && obj.type !== 'point'));
    const isSeg = obj && this.selected?.kind === 'segment';

    const items = [];
    if (hasSel) {
      if (this.selected?.kind !== 'probe' || this.multiSelected.length > 1) {
        items.push({ label: 'Duplicate', kbd: 'Ctrl+D', action: () => this.duplicateSelected() });
      }
      if (canFlip) items.push({ label: 'Flip 180°', kbd: 'R', action: () => this.flipSelected() });
      if (isSeg) {
        items.push({
          label: obj.sensor ? 'Disable Sensor' : 'Use as Sensor Screen',
          action: () => {
            this.checkpoint();
            obj.sensor = !obj.sensor;
            this.syncSelectionUI();
            this.updateHash();
            this.restartTrace();
          },
        });
      }
      items.push({ label: 'Delete', kbd: 'Del', danger: true, action: () => this.deleteSelected() });
      items.push({ sep: true });
    }
    items.push({
      label: 'Add Light Here',
      action: () => {
        this.checkpoint();
        const nl = this.normalizeLight({ type: 'beam', x: wx, y: wy, angle: 0, spread: 40, width: 56, color: [1, 1, 1], intensity: 1.0 });
        this.scene.lights.push(nl);
        this.selectedLightId = nl.id;
        this.selected = { kind: 'light', id: nl.id };
        this.multiSelected = [];
        this.setPanelMode('lights', { openSidebar: true, syncTool: false });
        this.syncLightControls();
        this.syncSelectionUI();
        this.updateHash();
        this.restartTrace();
        this.showToast('Added light');
      },
    });
    items.push({
      label: 'Aim Laser Here',
      action: () => {
        this.checkpoint();
        const ang = this.scene.probe?.angle ?? 0;
        this.scene.probe = { enabled: true, x: wx, y: wy, angle: ang, lambda: this.brush.probeLambda ?? 550 };
        this.selected = { kind: 'probe', id: 'probe' };
        this.multiSelected = [];
        this.setPanelMode('lights', { openSidebar: true, syncTool: false });
        this.syncSelectionUI();
        this.updateHash();
        this.drawOverlay();
        this.showToast('Laser probe placed');
      },
    });
    items.push({ sep: true });
    items.push({ label: 'Fit Scene to View', kbd: 'Shift+0', action: () => this.fitSceneToView() });
    items.push({ label: 'Reset View', kbd: '0', action: () => this.resetView({ notify: true }) });
    items.push({ label: 'Reset UI Layout', action: () => this.resetUILayout() });
    items.push({ label: this.paused ? 'Resume Tracing' : 'Pause Tracing', kbd: 'Space', action: () => this.togglePause() });

    menu.innerHTML = items
      .map((it, idx) =>
        it.sep
          ? '<div class="ctx-sep"></div>'
          : `<button class="ctx-item${it.danger ? ' danger' : ''}" data-idx="${idx}" role="menuitem"><span>${it.label}</span>${it.kbd ? `<kbd>${it.kbd}</kbd>` : ''}</button>`
      )
      .join('');
    menu.querySelectorAll('.ctx-item').forEach((btn) => {
      btn.addEventListener('click', () => {
        const it = items[Number(btn.dataset.idx)];
        this.closeCanvasContextMenu();
        it?.action?.();
      });
    });
    menu.classList.add('open');
    const mr = menu.getBoundingClientRect();
    const left = Math.max(8, Math.min(window.innerWidth - mr.width - 8, clientX));
    const top = Math.max(8, Math.min(window.innerHeight - mr.height - 8, clientY));
    menu.style.left = `${left}px`;
    menu.style.top = `${top}px`;
  }

  onPointerUp(e) {
    if (!this.dragState) return;
    if (this.dragState.mode === 'pan' || this.dragState.mode === 'rotcam') {
      const ds = this.dragState;
      this.overlay.parentElement.style.cursor = this.tool === 'select' ? 'default' : 'crosshair';
      this.dragState = null;
      if (ds.mode === 'pan' && ds.isRightClick && !ds.moved) {
        const cx = e?.clientX ?? ds.clientX;
        const cy = e?.clientY ?? ds.clientY;
        const rect = this.canvas.getBoundingClientRect();
        this.openCanvasContextMenu(cx, cy, cx - rect.left, cy - rect.top);
      }
      return;
    }
    if (this.dragState.mode === 'penHandle') {
      if (this.penDraft) this.penDraft.dragNodeIdx = -1;
      this.dragState = null;
      this.drawOverlay();
      return;
    }
    if (this.dragState.mode === 'box' && this.boxSelect) {
      const minX = Math.min(this.boxSelect.x0, this.boxSelect.x1);
      const maxX = Math.max(this.boxSelect.x0, this.boxSelect.x1);
      const minY = Math.min(this.boxSelect.y0, this.boxSelect.y1);
      const maxY = Math.max(this.boxSelect.y0, this.boxSelect.y1);
      if ((maxX - minX) * this.cam.zoom > 6 && (maxY - minY) * this.cam.zoom > 6) {
        const picked = [];
        const addAll = (kind, arr) => {
          for (const o of arr) {
            const [cx, cy] = this.objectCenter(kind, o);
            if (cx >= minX && cx <= maxX && cy >= minY && cy <= maxY) picked.push({ kind, id: o.id });
          }
        };
        addAll('light', this.scene.lights);
        addAll('segment', this.scene.segments);
        addAll('lens', this.scene.lenses);
        addAll('prism', this.scene.prisms);
        addAll('mirror', this.scene.mirrors);
        addAll('circle', this.scene.circles);
        addAll('aperture', this.scene.apertures || []);
        addAll('shape', this.scene.shapes || []);
        if (this.scene.probe?.enabled) {
          const pr = this.scene.probe;
          if (pr.x >= minX && pr.x <= maxX && pr.y >= minY && pr.y <= maxY) picked.push({ kind: 'probe', id: 'probe' });
        }
        if (picked.length === 1) {
          this.selected = picked[0];
          this.multiSelected = [];
          if (picked[0].kind === 'light') this.selectedLightId = picked[0].id;
        } else if (picked.length > 1) {
          this.selected = picked[0];
          this.multiSelected = picked;
        }
        this.syncLightControls();
        this.syncSelectionUI();
      }
      this.boxSelect = null;
    } else if (this.dragState.mode === 'draw' && this.dragState.kind !== 'circle') {
      const obj = this.getSelectedObject();
      if (obj && Math.hypot(obj.x1 - obj.x0, obj.y1 - obj.y0) * this.cam.zoom < 4) {
        this.deleteSelected();
      }
    }
    this.dragState = null;
    this.updateHash();
    this.drawOverlay();
  }

  hitTestProbe(wx, wy) {
    if (!this.scene?.probe?.enabled || !this.probeCache?.pts || this.probeCache.pts.length < 2) return null;
    const z = Math.max(0.1, this.cam?.zoom || 1);
    const hits = this.probeCache.hits || [];
    let bestHitIdx = -1;
    let bestHitD = 18 / z;
    for (let i = 0; i < hits.length; i++) {
      const d = Math.hypot(wx - hits[i].x, wy - hits[i].y);
      if (d < bestHitD) { bestHitD = d; bestHitIdx = i; }
    }
    if (bestHitIdx >= 0) return { hitIdx: bestHitIdx, segIdx: bestHitIdx };
    const pts = this.probeCache.pts;
    let bestSegIdx = -1;
    let bestSegD = 10 / z;
    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i], b = pts[i + 1];
      const dx = b.x - a.x, dy = b.y - a.y;
      const lenSq = dx * dx + dy * dy;
      if (lenSq < 1e-6) continue;
      const t = clamp(((wx - a.x) * dx + (wy - a.y) * dy) / lenSq, 0, 1);
      const px = a.x + dx * t, py = a.y + dy * t;
      const d = Math.hypot(wx - px, wy - py);
      if (d < bestSegD) { bestSegD = d; bestSegIdx = i; }
    }
    if (bestSegIdx >= 0) {
      const mappedHit = hits.length > 0 ? Math.min(hits.length - 1, bestSegIdx) : -1;
      return { hitIdx: mappedHit, segIdx: bestSegIdx };
    }
    return null;
  }

  updateInspectorCache() {
    if (!this.scene) {
      this.inspectorCache = { rays: [], hits: [] };
      this.probeCache = null;
      this.probeHover = null;
      return;
    }
    const bounds = this.getWorldBounds();
    if (this.settings.showRayInspector) {
      this.inspectorCache = traceInspectorRays(this.scene, this.width, this.height, 18, bounds, {
        multiOrder: !!this.settings.multiOrderInspector,
      });
    } else {
      this.inspectorCache = { rays: [], hits: [] };
    }
    this.probeCache = this.scene.probe?.enabled
      ? traceSingleProbeRay(this.scene, this.width, this.height, bounds)
      : null;
    if (!this.probeCache) this.probeHover = null;
  }

  updateTooltip(screenX, screenY, wx, wy) {
    let best = null, bestD = 18 / this.cam.zoom, isProbe = false;
    const probeActive = this.selected?.kind === 'probe' || this.tool === 'laser';
    if (this.probeHover && this.probeCache?.hits?.length && this.probeHover.hitIdx >= 0) {
      best = this.probeCache.hits[this.probeHover.hitIdx];
      isProbe = true;
    } else if (probeActive && this.probeCache?.hits) {
      for (const h of this.probeCache.hits) {
        const d = Math.hypot(wx - h.x, wy - h.y);
        if (d < bestD) { bestD = d; best = h; isProbe = true; }
      }
    }
    if (!best && this.settings.showRayInspector) {
      for (const h of this.inspectorCache.hits) {
        const d = Math.hypot(wx - h.x, wy - h.y);
        if (d < bestD) { bestD = d; best = h; }
      }
    }
    if (!best && this.probeHover && this.probeCache) {
      const lam = Number.isFinite(this.probeCache.lambda) ? Math.round(this.probeCache.lambda) : 550;
      const len = Number.isFinite(this.probeCache.totalLen) ? Math.round(this.probeCache.totalLen) : 0;
      this.tooltip.style.display = 'block';
      this.tooltip.style.left = `${clamp(screenX + 14, 8, Math.max(8, this.width - 200))}px`;
      this.tooltip.style.top = `${clamp(screenY - 58, 8, Math.max(8, this.height - 82))}px`;
      this.tooltip.innerHTML = `<b>Laser Probe</b><br>λ = ${lam} nm · L = ${len} px<br>${this.probeCache.bounces || 0} bounces`;
      return;
    }
    if (!best) {
      this.tooltip.style.display = 'none';
      return;
    }
    this.tooltip.style.display = 'block';
    this.tooltip.style.left = `${clamp(screenX + 14, 8, Math.max(8, this.width - 210))}px`;
    this.tooltip.style.top = `${clamp(screenY - 68, 8, Math.max(8, this.height - 96))}px`;
    const head = isProbe ? `#${best.index} · ` : '';
    const angI = Number.isFinite(best.angleDeg) ? best.angleDeg.toFixed(1) : '0.0';
    const angT = Number.isFinite(best.outAngleDeg) ? ` → ${best.outAngleDeg.toFixed(1)}°` : '';
    const n1 = Number.isFinite(best.n1) ? best.n1.toFixed(2) : '1.00';
    const n2 = Number.isFinite(best.n2) ? best.n2.toFixed(2) : '1.00';
    const lamRow = isProbe && Number.isFinite(this.probeCache?.lambda) ? `<br>λ = ${Math.round(this.probeCache.lambda)} nm` : '';
    const orderRow = best.kind === 'diffract' && best.order !== null && best.order !== undefined
      ? `<br>m = ${best.order > 0 ? '+' : ''}${best.order}${best.gratingLines ? ` · ${Math.round(best.gratingLines)} l/mm` : ''}`
      : '';
    const extra = isProbe && Number.isFinite(best.intensity) ? `<br>I = ${(best.intensity * 100).toFixed(1)}%` : '';
    this.tooltip.innerHTML =
      `<b>${head}${best.tir ? 'Total Internal Refl.' : best.kind}</b><br>` +
      `θ<sub>i</sub> = ${angI}°${angT}<br>` +
      `n: ${n1} → ${n2}${orderRow}${lamRow}${extra}`;
  }

  // ---- Live Sensor Screen Spectrum Plotter ----
  drawSensorPlot() {
    const sensors = this.scene?.segments?.filter((s) => s.sensor) || [];
    if (!sensors.length) {
      this.sensorCard.style.display = 'none';
      return;
    }
    this.sensorCard.style.display = 'flex';
    const target = (this.selected?.kind === 'segment' && sensors.find((s) => s.id === this.selected.id)) || sensors[0];
    const data = this.lastSensorData?.[target.id];
    const cssW = Math.max(120, Math.round(this.sensorCanvas.clientWidth || 220));
    const cssH = Math.max(54, Math.round(this.sensorCanvas.clientHeight || 72));
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const backW = Math.round(cssW * dpr);
    const backH = Math.round(cssH * dpr);
    if (this.sensorCanvas.width !== backW || this.sensorCanvas.height !== backH) {
      this.sensorCanvas.width = backW;
      this.sensorCanvas.height = backH;
    }
    const ctx = this.sensorCtx;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const W = cssW;
    const H = cssH;
    ctx.clearRect(0, 0, W, H);

    ctx.strokeStyle = 'rgba(255,255,255,0.08)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, H * 0.5); ctx.lineTo(W, H * 0.5);
    ctx.moveTo(W * 0.5, 0); ctx.lineTo(W * 0.5, H);
    ctx.stroke();

    const drawEmptyText = (text) => {
      ctx.fillStyle = 'rgba(220, 226, 240, 0.5)';
      ctx.font = '11px Inter, system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(text, W * 0.5, H * 0.5);
    };

    const bins = data ? Math.floor(data.length / 3) : 0;
    if (bins < 2) {
      if (this._workerFailed) {
        this.sensorMeta.textContent = 'Unavailable';
        drawEmptyText('Sensor worker unavailable');
      } else {
        this.sensorMeta.textContent = 'Waiting…';
        drawEmptyText('Waiting for light…');
      }
      return;
    }
    let maxV = 1e-6;
    let peakIdx = 0;
    let peakLum = 0;
    for (let i = 0; i < bins; i++) {
      const r = Number.isFinite(data[i * 3]) ? Math.max(0, data[i * 3]) : 0;
      const g = Number.isFinite(data[i * 3 + 1]) ? Math.max(0, data[i * 3 + 1]) : 0;
      const b = Number.isFinite(data[i * 3 + 2]) ? Math.max(0, data[i * 3 + 2]) : 0;
      maxV = Math.max(maxV, r, g, b);
      const lum = r + g + b;
      if (lum > peakLum) { peakLum = lum; peakIdx = i; }
    }
    if (peakLum <= 1e-4) {
      this.sensorMeta.textContent = 'No hits';
      drawEmptyText('No hits on sensor');
      return;
    }
    this.sensorMeta.textContent = `Peak ${Math.round((peakIdx / (bins - 1)) * 100)}%`;

    const drawChannel = (offset, stroke, fill) => {
      ctx.beginPath();
      for (let i = 0; i < bins; i++) {
        const raw = data[i * 3 + offset];
        const v = Number.isFinite(raw) ? Math.max(0, raw) : 0;
        const x = (i / (bins - 1)) * W;
        const y = H - 3 - clamp(v / maxV, 0, 1) * (H - 8);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.strokeStyle = stroke;
      ctx.lineWidth = 1.4;
      ctx.stroke();
      ctx.lineTo(W, H);
      ctx.lineTo(0, H);
      ctx.closePath();
      ctx.fillStyle = fill;
      ctx.fill();
    };
    drawChannel(0, 'rgba(255, 92, 92, 0.9)', 'rgba(255, 92, 92, 0.14)');
    drawChannel(1, 'rgba(92, 235, 130, 0.9)', 'rgba(92, 235, 130, 0.14)');
    drawChannel(2, 'rgba(96, 172, 255, 0.9)', 'rgba(96, 172, 255, 0.14)');
  }

  // ---- Adaptive Infinite Bench Grid ----
  drawGrid(ctx) {
    const step = this.gridStep();
    const z = this.cam.zoom;
    const rot = this.cam.rot || 0;
    const hw = this.width * 0.5;
    const hh = this.height * 0.5;
    const wcx = this.cam.x + hw / z;
    const wcy = this.cam.y + hh / z;
    const vr = this.getVisibleWorldRect();
    const startX = Math.floor(vr.minX / step) * step;
    const startY = Math.floor(vr.minY / step) * step;
    const major = step * 4;

    ctx.save();
    ctx.translate(hw, hh);
    if (rot !== 0) ctx.rotate(rot);
    ctx.scale(z, z);
    ctx.translate(-wcx, -wcy);
    ctx.lineWidth = 1 / z;

    const inv = !!this.scene?.invertColors;
    // Minor grid lines
    ctx.strokeStyle = inv ? 'rgba(0,0,0,0.06)' : 'rgba(255,255,255,0.045)';
    ctx.beginPath();
    for (let wx = startX; wx <= vr.maxX; wx += step) {
      ctx.moveTo(wx, vr.minY);
      ctx.lineTo(wx, vr.maxY);
    }
    for (let wy = startY; wy <= vr.maxY; wy += step) {
      ctx.moveTo(vr.minX, wy);
      ctx.lineTo(vr.maxX, wy);
    }
    ctx.stroke();

    // Major grid lines
    ctx.strokeStyle = inv ? 'rgba(0,0,0,0.12)' : 'rgba(255,255,255,0.095)';
    ctx.beginPath();
    for (let wx = Math.floor(vr.minX / major) * major; wx <= vr.maxX; wx += major) {
      ctx.moveTo(wx, vr.minY);
      ctx.lineTo(wx, vr.maxY);
    }
    for (let wy = Math.floor(vr.minY / major) * major; wy <= vr.maxY; wy += major) {
      ctx.moveTo(vr.minX, wy);
      ctx.lineTo(vr.maxX, wy);
    }
    ctx.stroke();

    // World origin axes (subtle blue crosshair)
    ctx.strokeStyle = 'rgba(108, 142, 255, 0.28)';
    ctx.beginPath();
    if (vr.minX <= 0 && vr.maxX >= 0) {
      ctx.moveTo(0, vr.minY); ctx.lineTo(0, vr.maxY);
    }
    if (vr.minY <= 0 && vr.maxY >= 0) {
      ctx.moveTo(vr.minX, 0); ctx.lineTo(vr.maxX, 0);
    }
    ctx.stroke();
    ctx.restore();
  }

  // ---- Overlay Canvas Drawing ----
  drawOverlay(targetCtx = null, { forExport = false } = {}) {
    const ctx = targetCtx || this.oCtx;
    if (!targetCtx) ctx.clearRect(0, 0, this.width, this.height);
    if (!this.scene) return;

    if (this.settings.showGrid) this.drawGrid(ctx);

    const z = this.cam.zoom;
    const rot = this.cam.rot || 0;
    const invZ = 1 / z;
    const hw = this.width * 0.5;
    const hh = this.height * 0.5;
    const wcx = this.cam.x + hw / z;
    const wcy = this.cam.y + hh / z;
    ctx.save();
    ctx.translate(hw, hh);
    if (rot !== 0) ctx.rotate(rot);
    ctx.scale(z, z);
    ctx.translate(-wcx, -wcy);

    if (this.settings.showRayInspector) {
      const dimInspector = !forExport && !!this.probeHover;
      ctx.save();
      ctx.lineWidth = (dimInspector ? 1.0 : 1.25) * invZ;
      for (const ray of this.inspectorCache.rays) {
        if (ray.pts.length < 2) continue;
        const [r, g, b] = ray.color.map((v) => Math.round(v * 255));
        ctx.strokeStyle = `rgba(${r},${g},${b},${dimInspector ? 0.16 : 0.72})`;
        ctx.beginPath();
        ctx.moveTo(ray.pts[0].x, ray.pts[0].y);
        for (let i = 1; i < ray.pts.length; i++) ctx.lineTo(ray.pts[i].x, ray.pts[i].y);
        ctx.stroke();
      }
      ctx.strokeStyle = dimInspector ? 'rgba(255, 220, 110, 0.14)' : 'rgba(255, 220, 110, 0.55)';
      ctx.lineWidth = invZ;
      for (const h of this.inspectorCache.hits) {
        ctx.beginPath();
        ctx.moveTo(h.x - h.nx * 7 * invZ, h.y - h.ny * 7 * invZ);
        ctx.lineTo(h.x + h.nx * 10 * invZ, h.y + h.ny * 10 * invZ);
        ctx.stroke();
        ctx.fillStyle = h.tir
          ? (dimInspector ? 'rgba(255, 107, 107, 0.2)' : '#ff6b6b')
          : (dimInspector ? 'rgba(255, 216, 107, 0.2)' : '#ffd86b');
        ctx.beginPath();
        ctx.arc(h.x, h.y, 2 * invZ, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    }

    const showHandles = !forExport && this.multiSelected.length <= 1;
    const isEyeHover = (kind, id) => !forExport && this.hoverEyedropper?.kind === kind && this.hoverEyedropper?.id === id;

    if (this.settings.showOutlines) {
      for (const s of this.scene.segments) {
        const isSel = (!forExport && this.isRefSelected('segment', s.id)) || isEyeHover('segment', s.id);
        ctx.save();
        ctx.strokeStyle = isSel
          ? '#6c8eff'
          : s.sensor
          ? 'rgba(85, 240, 195, 0.78)'
          : s.grating
          ? 'rgba(130, 225, 255, 0.65)'
          : `rgba(${Math.round((s.color?.[0] ?? 1) * 255)},${Math.round((s.color?.[1] ?? 1) * 255)},${Math.round((s.color?.[2] ?? 1) * 255)},0.48)`;
        ctx.lineWidth = (isSel ? 2.4 : s.sensor || s.grating ? 2 : 1.4) * invZ;
        if (s.grating) ctx.setLineDash([4 * invZ, 4 * invZ]);
        else if (s.sensor) ctx.setLineDash([6 * invZ, 3 * invZ]);
        ctx.beginPath();
        if (!s.grating && !s.sensor && (s.rippleAmp ?? 0) > 0.005) {
          const wpts = segmentWavyPoints(s);
          ctx.moveTo(wpts[0].x, wpts[0].y);
          for (let i = 1; i < wpts.length; i++) ctx.lineTo(wpts[i].x, wpts[i].y);
        } else {
          ctx.moveTo(s.x0, s.y0);
          ctx.lineTo(s.x1, s.y1);
        }
        ctx.stroke();
        if (isSel && showHandles) {
          this.drawHandle(ctx, s.x0, s.y0);
          this.drawHandle(ctx, s.x1, s.y1);
          this.drawRotHandle(ctx, s);
        }
        ctx.restore();
      }

      for (const m of this.scene.mirrors) {
        const pts = (m.rippleAmp ?? 0) > 0.005 ? mirrorWavyPoints(m, 64) : parabolicMirrorPoints(m, 64);
        if (!pts) continue;
        const isSel = (!forExport && this.isRefSelected('mirror', m.id)) || isEyeHover('mirror', m.id);
        const col = m.color || [1, 1, 1];
        const isColored = col[0] < 0.985 || col[1] < 0.985 || col[2] < 0.985;
        ctx.save();
        ctx.strokeStyle = isSel
          ? '#6c8eff'
          : isColored
          ? `rgba(${Math.round(col[0] * 255)},${Math.round(col[1] * 255)},${Math.round(col[2] * 255)},0.78)`
          : 'rgba(255, 235, 190, 0.58)';
        ctx.lineWidth = (isSel ? 2.4 : 1.6) * invZ;
        ctx.beginPath();
        ctx.moveTo(pts[0].x, pts[0].y);
        for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
        ctx.stroke();
        if (isSel && showHandles) {
          this.drawHandle(ctx, m.x0, m.y0);
          this.drawHandle(ctx, m.x1, m.y1);
          this.drawRotHandle(ctx, m);
          this.drawFocusHandle(ctx, 'mirror', m);
        }
        ctx.restore();
      }

      for (const p of this.scene.prisms) {
        const v = (p.rippleAmp ?? 0) > 0.005 ? prismWavyPoints(p) : prismVertices(p);
        if (!v || v.length < 3) continue;
        const isSel = (!forExport && this.isRefSelected('prism', p.id)) || isEyeHover('prism', p.id);
        const oc = this.objectOverlayColors(p, isSel);
        ctx.save();
        ctx.strokeStyle = oc.stroke;
        ctx.fillStyle = oc.fill;
        ctx.lineWidth = (isSel ? 2.2 : 1.3) * invZ;
        ctx.beginPath();
        ctx.moveTo(v[0].x, v[0].y);
        for (let i = 1; i < v.length; i++) ctx.lineTo(v[i].x, v[i].y);
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
        if (isSel && showHandles) {
          this.drawHandle(ctx, p.x0, p.y0);
          this.drawHandle(ctx, p.x1, p.y1);
          this.drawRotHandle(ctx, p);
        }
        ctx.restore();
      }

      for (const l of this.scene.lenses) {
        const isSel = (!forExport && this.isRefSelected('lens', l.id)) || isEyeHover('lens', l.id);
        this.drawLensOutline(ctx, l, isSel);
        if (isSel && showHandles) {
          this.drawHandle(ctx, l.x0, l.y0);
          this.drawHandle(ctx, l.x1, l.y1);
          this.drawRotHandle(ctx, l);
          this.drawFocusHandle(ctx, 'lens', l);
        }
      }

      for (const c of this.scene.circles) {
        const isSel = (!forExport && this.isRefSelected('circle', c.id)) || isEyeHover('circle', c.id);
        const oc = this.objectOverlayColors(c, isSel);
        ctx.save();
        ctx.strokeStyle = oc.stroke;
        ctx.fillStyle = oc.fill;
        ctx.lineWidth = (isSel ? 2.2 : 1.3) * invZ;
        ctx.beginPath();
        if ((c.rippleAmp ?? 0) > 0.005) {
          const pts = circlePerimeterPoints(c, 96);
          ctx.moveTo(pts[0].x, pts[0].y);
          for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
          ctx.closePath();
        } else {
          ctx.arc(c.cx, c.cy, c.r, 0, Math.PI * 2);
        }
        ctx.fill();
        ctx.stroke();
        if (isSel && showHandles) this.drawHandle(ctx, c.cx + c.r, c.cy);
        ctx.restore();
      }

      // Multi-slit / Aperture blockers
      for (const ap of this.scene.apertures || []) {
        const isSel = (!forExport && this.isRefSelected('aperture', ap.id)) || isEyeHover('aperture', ap.id);
        const segs = compileApertureSegments(ap);
        ctx.save();
        ctx.strokeStyle = isSel ? '#6c8eff' : 'rgba(255, 210, 130, 0.5)';
        ctx.lineWidth = 1 * invZ;
        ctx.setLineDash([4 * invZ, 4 * invZ]);
        ctx.beginPath();
        ctx.moveTo(ap.x0, ap.y0);
        ctx.lineTo(ap.x1, ap.y1);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.strokeStyle = isSel
          ? '#6c8eff'
          : `rgba(${Math.round((ap.color?.[0] ?? 1) * 255)},${Math.round((ap.color?.[1] ?? 1) * 255)},${Math.round((ap.color?.[2] ?? 1) * 255)},0.85)`;
        ctx.lineWidth = (isSel ? 3.2 : 2.6) * invZ;
        ctx.beginPath();
        for (const seg of segs) {
          ctx.moveTo(seg.x0, seg.y0);
          ctx.lineTo(seg.x1, seg.y1);
        }
        ctx.stroke();
        if (isSel && showHandles) {
          this.drawHandle(ctx, ap.x0, ap.y0);
          this.drawHandle(ctx, ap.x1, ap.y1);
          this.drawRotHandle(ctx, ap);
        }
        ctx.restore();
      }

      // Custom Bezier Glass / Lens shapes
      for (const sh of this.scene.shapes || []) {
        const nodes = sh.nodes || [];
        if (nodes.length < 2) continue;
        const isSel = (!forExport && this.isRefSelected('shape', sh.id)) || isEyeHover('shape', sh.id);
        const oc = this.objectOverlayColors(sh, isSel);
        ctx.save();
        ctx.strokeStyle = sh.closed ? oc.stroke : (isSel ? '#6c8eff' : `rgba(${Math.round((sh.color?.[0] ?? 1) * 255)},${Math.round((sh.color?.[1] ?? 1) * 255)},${Math.round((sh.color?.[2] ?? 1) * 255)},0.7)`);
        ctx.fillStyle = sh.closed ? oc.fill : 'none';
        ctx.lineWidth = (isSel ? 2.2 : 1.5) * invZ;
        ctx.beginPath();
        if ((sh.rippleAmp ?? 0) > 0.005) {
          const wpoly = shapeWavyData(sh).poly;
          if (wpoly.length >= 2) {
            ctx.moveTo(wpoly[0].x, wpoly[0].y);
            for (let i = 1; i < wpoly.length; i++) ctx.lineTo(wpoly[i].x, wpoly[i].y);
            if (sh.closed && this.shapeCanClose(nodes)) {
              ctx.closePath();
              ctx.fill();
            }
          }
        } else {
          ctx.moveTo(nodes[0].x, nodes[0].y);
          const spans = sh.closed && this.shapeCanClose(nodes) ? nodes.length : nodes.length - 1;
          for (let i = 0; i < spans; i++) {
            const a = nodes[i], b = nodes[(i + 1) % nodes.length];
            ctx.bezierCurveTo(
              a.x + (a.ox || 0), a.y + (a.oy || 0),
              b.x + (b.ix || 0), b.y + (b.iy || 0),
              b.x, b.y
            );
          }
          if (sh.closed && this.shapeCanClose(nodes)) {
            ctx.closePath();
            ctx.fill();
          }
        }
        ctx.stroke();
        if (isSel && showHandles) {
          for (const n of nodes) {
            if (Math.hypot(n.ix || 0, n.iy || 0) > 1) {
              ctx.strokeStyle = 'rgba(108, 225, 255, 0.65)';
              ctx.lineWidth = invZ;
              ctx.beginPath();
              ctx.moveTo(n.x, n.y);
              ctx.lineTo(n.x + n.ix, n.y + n.iy);
              ctx.stroke();
              this.drawHandle(ctx, n.x + n.ix, n.y + n.iy, '#55f0c3');
            }
            if (Math.hypot(n.ox || 0, n.oy || 0) > 1) {
              ctx.strokeStyle = 'rgba(108, 225, 255, 0.65)';
              ctx.lineWidth = invZ;
              ctx.beginPath();
              ctx.moveTo(n.x, n.y);
              ctx.lineTo(n.x + n.ox, n.y + n.oy);
              ctx.stroke();
              this.drawHandle(ctx, n.x + n.ox, n.y + n.oy, '#55f0c3');
            }
            this.drawHandle(ctx, n.x, n.y, '#ffffff');
          }
        }
        ctx.restore();
      }
    }

    // Active Bezier Pen draft preview
    if (this.penDraft && this.penDraft.nodes.length > 0) {
      const nodes = this.penDraft.nodes;
      ctx.save();
      ctx.strokeStyle = '#6ce1ff';
      ctx.lineWidth = 1.8 * invZ;
      ctx.beginPath();
      ctx.moveTo(nodes[0].x, nodes[0].y);
      for (let i = 0; i < nodes.length - 1; i++) {
        const a = nodes[i], b = nodes[i + 1];
        ctx.bezierCurveTo(
          a.x + (a.ox || 0), a.y + (a.oy || 0),
          b.x + (b.ix || 0), b.y + (b.iy || 0),
          b.x, b.y
        );
      }
      ctx.stroke();
      // Dashed preview segment to cursor (uses exact start-node incoming handle when closing!)
      if (this.penDraft.dragNodeIdx < 0) {
        const last = nodes[nodes.length - 1];
        const cp2x = this.penDraft.hoverStart ? nodes[0].x + (nodes[0].ix || 0) : this.penDraft.cursorX;
        const cp2y = this.penDraft.hoverStart ? nodes[0].y + (nodes[0].iy || 0) : this.penDraft.cursorY;
        ctx.strokeStyle = this.penDraft.hoverStart ? '#ffd86b' : 'rgba(108, 225, 255, 0.6)';
        ctx.setLineDash([4 * invZ, 3 * invZ]);
        ctx.beginPath();
        ctx.moveTo(last.x, last.y);
        ctx.bezierCurveTo(
          last.x + (last.ox || 0), last.y + (last.oy || 0),
          cp2x, cp2y,
          this.penDraft.cursorX, this.penDraft.cursorY
        );
        ctx.stroke();
        ctx.setLineDash([]);
      }
      for (let i = 0; i < nodes.length; i++) {
        const n = nodes[i];
        if (Math.hypot(n.ix || 0, n.iy || 0) > 1) {
          ctx.strokeStyle = 'rgba(85, 240, 195, 0.65)';
          ctx.lineWidth = invZ;
          ctx.beginPath();
          ctx.moveTo(n.x, n.y);
          ctx.lineTo(n.x + n.ix, n.y + n.iy);
          ctx.stroke();
          this.drawHandle(ctx, n.x + n.ix, n.y + n.iy, '#55f0c3');
        }
        if (Math.hypot(n.ox || 0, n.oy || 0) > 1) {
          ctx.strokeStyle = 'rgba(85, 240, 195, 0.65)';
          ctx.lineWidth = invZ;
          ctx.beginPath();
          ctx.moveTo(n.x, n.y);
          ctx.lineTo(n.x + n.ox, n.y + n.oy);
          ctx.stroke();
          this.drawHandle(ctx, n.x + n.ox, n.y + n.oy, '#55f0c3');
        }
        this.drawHandle(ctx, n.x, n.y, i === 0 && this.penDraft.hoverStart ? '#ffd86b' : '#ffffff');
      }
      if (this.shapeCanClose(nodes) && this.penDraft.hoverStart) {
        ctx.strokeStyle = '#ffd86b';
        ctx.lineWidth = 1.6 * invZ;
        ctx.beginPath();
        ctx.arc(nodes[0].x, nodes[0].y, 9 * invZ, 0, Math.PI * 2);
        ctx.stroke();
      }
      ctx.restore();
    }

    // Live Laser Pointer Probe ray (brightens & shows bounce readouts on hover, selection, or Laser tool)
    if (this.scene.probe?.enabled && this.probeCache) {
      const pr = this.scene.probe;
      const probeHovered = !forExport && !!this.probeHover;
      const probeActive = !forExport && (this.selected?.kind === 'probe' || this.tool === 'laser' || probeHovered);
      const pc = this.probeCache.color.map((v) => Math.round(clamp(v, 0, 1) * 255));
      const pHex = `rgb(${pc[0]},${pc[1]},${pc[2]})`;
      ctx.save();
      if (this.probeCache.pts.length >= 2) {
        ctx.strokeStyle = pHex;
        ctx.shadowColor = pHex;
        ctx.shadowBlur = probeHovered ? 16 : probeActive ? 8 : 5;
        ctx.globalAlpha = probeActive ? 1.0 : 0.78;
        ctx.lineWidth = (probeHovered ? 3.2 : probeActive ? 2.0 : 1.6) * invZ;
        ctx.beginPath();
        ctx.moveTo(this.probeCache.pts[0].x, this.probeCache.pts[0].y);
        for (let i = 1; i < this.probeCache.pts.length; i++) {
          ctx.lineTo(this.probeCache.pts[i].x, this.probeCache.pts[i].y);
        }
        ctx.stroke();
        if (probeHovered) {
          ctx.shadowBlur = 0;
          ctx.strokeStyle = 'rgba(255, 255, 255, 0.85)';
          ctx.lineWidth = 1.15 * invZ;
          ctx.stroke();
        }
        ctx.shadowBlur = 0;
        ctx.globalAlpha = 1.0;
      }
      if (probeActive) {
        // Bounce markers + compact readouts
        ctx.font = `${10 * invZ}px sans-serif`;
        for (let hi = 0; hi < this.probeCache.hits.length; hi++) {
          const h = this.probeCache.hits[hi];
          const isHovHit = probeHovered && this.probeHover.hitIdx === hi;
          ctx.strokeStyle = isHovHit ? 'rgba(255, 255, 255, 0.85)' : 'rgba(255, 255, 255, 0.45)';
          ctx.lineWidth = (isHovHit ? 1.5 : 1) * invZ;
          ctx.beginPath();
          ctx.moveTo(h.x - h.nx * 7 * invZ, h.y - h.ny * 7 * invZ);
          ctx.lineTo(h.x + h.nx * 10 * invZ, h.y + h.ny * 10 * invZ);
          ctx.stroke();

          ctx.fillStyle = h.tir ? '#ff5f6d' : '#0b0e16';
          ctx.strokeStyle = isHovHit ? '#ffffff' : h.tir ? '#ffffff' : pHex;
          ctx.lineWidth = (isHovHit ? 2.1 : 1.3) * invZ;
          ctx.beginPath();
          ctx.arc(h.x, h.y, (isHovHit ? 8.5 : 7) * invZ, 0, Math.PI * 2);
          ctx.fill();
          ctx.stroke();

          ctx.fillStyle = '#ffffff';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText(String(h.index), h.x, h.y + 0.3 * invZ);

          if (h.index <= 8) {
            const tag = h.tir
              ? `TIR ${h.angleDeg.toFixed(1)}°`
              : `${h.angleDeg.toFixed(1)}° ${h.n1.toFixed(2)}→${h.n2.toFixed(2)}`;
            ctx.textAlign = 'left';
            ctx.textBaseline = 'bottom';
            ctx.fillStyle = h.tir ? '#ff8b94' : 'rgba(240, 246, 255, 0.9)';
            ctx.fillText(tag, h.x + 9 * invZ, h.y - 4 * invZ);
          }
        }
        // Aim handle
        const rad = ((pr.angle ?? 0) * Math.PI) / 180;
        const ax = pr.x + Math.cos(rad) * 44 * invZ;
        const ay = pr.y + Math.sin(rad) * 44 * invZ;
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.65)';
        ctx.lineWidth = 1.3 * invZ;
        ctx.beginPath();
        ctx.moveTo(pr.x, pr.y);
        ctx.lineTo(ax, ay);
        ctx.stroke();
        this.drawHandle(ctx, ax, ay, pHex);
      }
      // Subtle emitter dot always clickable to reselect
      ctx.fillStyle = pHex;
      ctx.strokeStyle = probeActive ? '#ffffff' : 'rgba(255, 255, 255, 0.55)';
      ctx.lineWidth = (probeActive ? 1.6 : 1.0) * invZ;
      ctx.globalAlpha = probeActive ? 1.0 : 0.65;
      ctx.beginPath();
      ctx.arc(pr.x, pr.y, (probeActive ? 5.2 : 3.6) * invZ, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.restore();
    }

    // Light indicators (hidden cleanly when deselected or exporting)
    for (const l of this.scene.lights) {
      const isSel = !forExport && this.isRefSelected('light', l.id);
      const isHover = !forExport && this.hoverLightId === l.id;
      const showDot = isSel || isHover || (!forExport && this.tool === 'light' && this.settings.showOutlines);
      if (!showDot) continue;
      const hex = rgbToHex(l.color);
      ctx.save();
      if (isSel && showHandles) {
        const rad = ((l.angle ?? 0) * Math.PI) / 180;
        if (l.type !== 'point') {
          const ax = l.x + Math.cos(rad) * 44 * invZ;
          const ay = l.y + Math.sin(rad) * 44 * invZ;
          ctx.strokeStyle = '#6c8eff';
          ctx.lineWidth = 1.4 * invZ;
          ctx.beginPath();
          ctx.moveTo(l.x, l.y);
          ctx.lineTo(ax, ay);
          ctx.stroke();
          this.drawHandle(ctx, ax, ay, '#6c8eff');
        }
        if (l.type === 'beam') {
          const px = -Math.sin(rad), py = Math.cos(rad);
          const hw = (l.width ?? 80) * 0.5;
          ctx.strokeStyle = 'rgba(108, 225, 255, 0.65)';
          ctx.lineWidth = 1.1 * invZ;
          ctx.setLineDash([3 * invZ, 3 * invZ]);
          ctx.beginPath();
          ctx.moveTo(l.x - px * hw, l.y - py * hw);
          ctx.lineTo(l.x + px * hw, l.y + py * hw);
          ctx.stroke();
          ctx.setLineDash([]);
          this.drawHandle(ctx, l.x + px * hw, l.y + py * hw, '#6ce1ff');
          this.drawHandle(ctx, l.x - px * hw, l.y - py * hw, '#6ce1ff');
        } else if (l.type === 'spot') {
          const half = ((l.spread ?? 40) * 0.5 * Math.PI) / 180;
          const r = 58 * invZ;
          ctx.strokeStyle = 'rgba(108, 225, 255, 0.55)';
          ctx.lineWidth = 1.1 * invZ;
          ctx.setLineDash([3 * invZ, 3 * invZ]);
          for (const sgn of [-1, 1]) {
            const sx = l.x + Math.cos(rad + sgn * half) * r;
            const sy = l.y + Math.sin(rad + sgn * half) * r;
            ctx.beginPath();
            ctx.moveTo(l.x, l.y);
            ctx.lineTo(sx, sy);
            ctx.stroke();
            ctx.setLineDash([]);
            this.drawHandle(ctx, sx, sy, '#6ce1ff');
            ctx.setLineDash([3 * invZ, 3 * invZ]);
          }
          ctx.setLineDash([]);
        }
      }
      ctx.fillStyle = hex;
      ctx.strokeStyle = isSel ? '#6c8eff' : 'rgba(255,255,255,0.65)';
      ctx.lineWidth = (isSel ? 2.1 : 1.25) * invZ;
      ctx.globalAlpha = isSel ? 1 : 0.72;
      ctx.beginPath();
      ctx.arc(l.x, l.y, (isSel ? 5.2 : 4.2) * invZ, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.restore();
    }

    if (!forExport && this.boxSelect) {
      const x = Math.min(this.boxSelect.x0, this.boxSelect.x1);
      const y = Math.min(this.boxSelect.y0, this.boxSelect.y1);
      const w = Math.abs(this.boxSelect.x1 - this.boxSelect.x0);
      const h = Math.abs(this.boxSelect.y1 - this.boxSelect.y0);
      ctx.save();
      ctx.fillStyle = 'rgba(108, 142, 255, 0.12)';
      ctx.strokeStyle = 'rgba(108, 142, 255, 0.85)';
      ctx.lineWidth = 1.2 * invZ;
      ctx.setLineDash([4 * invZ, 3 * invZ]);
      ctx.fillRect(x, y, w, h);
      ctx.strokeRect(x, y, w, h);
      ctx.restore();
    }

    ctx.restore();
  }

  drawHandle(ctx, x, y, color = '#6c8eff') {
    const invZ = 1 / this.cam.zoom;
    ctx.save();
    ctx.fillStyle = color;
    ctx.strokeStyle = '#07090f';
    ctx.lineWidth = 1.4 * invZ;
    ctx.beginPath();
    ctx.arc(x, y, 4.2 * invZ, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    ctx.restore();
  }

  drawRotHandle(ctx, obj) {
    const rh = this.getRotateHandle(obj);
    if (!rh) return;
    const invZ = 1 / this.cam.zoom;
    ctx.save();
    ctx.strokeStyle = 'rgba(108, 142, 255, 0.72)';
    ctx.lineWidth = 1.2 * invZ;
    ctx.setLineDash([3 * invZ, 3 * invZ]);
    ctx.beginPath();
    ctx.moveTo(rh.cx, rh.cy);
    ctx.lineTo(rh.x, rh.y);
    ctx.stroke();
    ctx.setLineDash([]);
    this.drawHandle(ctx, rh.x, rh.y, '#ffd86b');
    ctx.restore();
  }

  drawFocusHandle(ctx, kind, obj) {
    const fh = this.getFocusHandle(kind, obj);
    if (!fh) return;
    const invZ = 1 / this.cam.zoom;
    const r = 5.5 * invZ;
    ctx.save();
    ctx.strokeStyle = 'rgba(100, 235, 200, 0.6)';
    ctx.lineWidth = 1.1 * invZ;
    ctx.setLineDash([2 * invZ, 3 * invZ]);
    ctx.beginPath();
    ctx.moveTo(fh.cx, fh.cy);
    ctx.lineTo(fh.x, fh.y);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = '#55f0c3';
    ctx.strokeStyle = '#07090f';
    ctx.lineWidth = 1.3 * invZ;
    ctx.beginPath();
    ctx.moveTo(fh.x, fh.y - r);
    ctx.lineTo(fh.x + r, fh.y);
    ctx.lineTo(fh.x, fh.y + r);
    ctx.lineTo(fh.x - r, fh.y);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = 'rgba(160, 255, 225, 0.9)';
    ctx.font = `${10 * invZ}px sans-serif`;
    ctx.fillText('f', fh.x + 7 * invZ, fh.y - 4 * invZ);
    ctx.restore();
  }

  arcParams(cx, cy, pS, pE, pM) {
    const n2 = Math.PI * 2;
    const norm = (a) => ((a % n2) + n2) % n2;
    const s = norm(Math.atan2(pS[1] - cy, pS[0] - cx));
    const e = norm(Math.atan2(pE[1] - cy, pE[0] - cx));
    const m = norm(Math.atan2(pM[1] - cy, pM[0] - cx));
    const ac = norm(m - s) > norm(e - s);
    return [s, e, ac];
  }

  objectOverlayColors(obj, isSel) {
    const col = obj?.color || [1, 1, 1];
    const r = Math.round(clamp(col[0] ?? 1, 0, 1) * 255);
    const g = Math.round(clamp(col[1] ?? 1, 0, 1) * 255);
    const b = Math.round(clamp(col[2] ?? 1, 0, 1) * 255);
    const t = clamp(obj?.transmissive ?? 1, 0, 1);
    const d = clamp(obj?.diffuse ?? 0, 0, 1);
    const rf = clamp(obj?.reflective ?? 0, 0, 1);
    const isColored = col[0] < 0.985 || col[1] < 0.985 || col[2] < 0.985;
    let fill;
    if (t > 0.01) {
      if (isColored) {
        fill = `rgba(${r}, ${g}, ${b}, ${(0.14 + 0.14 * t).toFixed(3)})`;
      } else {
        fill = `rgba(195, 220, 255, ${(0.04 + 0.03 * t).toFixed(3)})`;
      }
    } else if (d > 0.01) {
      fill = `rgba(${r}, ${g}, ${b}, ${(0.08 + 0.16 * d).toFixed(3)})`;
    } else if (rf > 0.01) {
      fill = `rgba(${r}, ${g}, ${b}, ${(0.05 + 0.07 * rf).toFixed(3)})`;
    } else {
      fill = 'rgba(18, 20, 28, 0.42)';
    }
    const stroke = isSel
      ? '#6c8eff'
      : isColored
      ? `rgba(${r}, ${g}, ${b}, ${t > 0.01 ? 0.68 : 0.78})`
      : t > 0.01
      ? 'rgba(220, 235, 255, 0.56)'
      : d > 0.01
      ? 'rgba(235, 238, 245, 0.72)'
      : rf > 0.01
      ? 'rgba(240, 246, 255, 0.85)'
      : 'rgba(170, 178, 198, 0.5)';
    return { fill, stroke };
  }

  drawLensOutline(ctx, lens, isSel) {
    const invZ = 1 / this.cam.zoom;
    if ((lens.rippleAmp ?? 0) > 0.005) {
      const wpts = lensWavyPoints(lens, 28);
      if (!wpts || wpts.length < 3) return;
      ctx.save();
      const oc = this.objectOverlayColors(lens, isSel);
      ctx.strokeStyle = oc.stroke;
      ctx.fillStyle = oc.fill;
      ctx.lineWidth = (isSel ? 2.2 : 1.3) * invZ;
      ctx.beginPath();
      ctx.moveTo(wpts[0].x, wpts[0].y);
      for (let i = 1; i < wpts.length; i++) ctx.lineTo(wpts[i].x, wpts[i].y);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
      ctx.restore();
      return;
    }
    const dx = lens.x1 - lens.x0, dy = lens.y1 - lens.y0;
    const L = Math.hypot(dx, dy);
    if (L <= 0.5) return;
    const cx = (lens.x0 + lens.x1) * 0.5, cy = (lens.y0 + lens.y1) * 0.5;
    const angle = Math.atan2(-dx, dy);
    const a = Math.max(L * 0.5, lens.r ?? 12);
    const f = lens.f ?? 800;
    const tt = Math.min(a, a * Math.min(1, Math.abs(f) / 2500));
    const isPlano = lens.shape === 'plano';

    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate(angle);
    const oc = this.objectOverlayColors(lens, isSel);
    ctx.strokeStyle = oc.stroke;
    ctx.fillStyle = oc.fill;
    ctx.lineWidth = (isSel ? 2.2 : 1.3) * invZ;
    ctx.beginPath();
    if (tt < 0.5) {
      ctx.rect(-0.5, -a, 1, 2 * a);
    } else if (f >= 0) {
      const R = (a * a + tt * tt) / (2 * tt);
      const c0 = (a * a - tt * tt) / (2 * tt);
      const p1 = this.arcParams(c0, 0, [0, a], [0, -a], [-tt, 0]);
      ctx.arc(c0, 0, R, p1[0], p1[1], p1[2]);
      if (isPlano) {
        ctx.lineTo(0, a);
      } else {
        const p2 = this.arcParams(-c0, 0, [0, -a], [0, a], [tt, 0]);
        ctx.arc(-c0, 0, R, p2[0], p2[1], p2[2]);
      }
      ctx.closePath();
    } else {
      const ct = Math.max(1.5, a * 0.06);
      const et = 2 * tt + ct;
      const rimX = et * 0.5;
      const cxF = (a * a + (et * et - ct * ct) / 4) / (ct - et);
      const R = Math.abs(cxF + ct / 2);
      const p1 = this.arcParams(cxF, 0, [-rimX, a], [-rimX, -a], [-ct / 2, 0]);
      ctx.arc(cxF, 0, R, p1[0], p1[1], p1[2]);
      if (isPlano) {
        ctx.lineTo(ct * 0.5, -a);
        ctx.lineTo(ct * 0.5, a);
      } else {
        ctx.lineTo(rimX, -a);
        const p2 = this.arcParams(-cxF, 0, [rimX, -a], [rimX, a], [ct / 2, 0]);
        ctx.arc(-cxF, 0, R, p2[0], p2[1], p2[2]);
      }
      ctx.closePath();
    }
    ctx.fill();
    ctx.stroke();
    ctx.restore();
  }

  updateStats() {
    if (!this.settings?.showStats) return;
    if (!this._statEls) {
      this._statEls = {
        rays: document.getElementById('statRays'),
        speed: document.getElementById('statSpeed'),
        fps: document.getElementById('statFPS'),
        ms: document.getElementById('statRenderMs'),
        objs: document.getElementById('statObjs'),
      };
      this._statLast = { rays: '', speed: '', fps: '', ms: '', objs: '' };
    }
    const start = Number.isFinite(this.startTime) ? this.startTime : performance.now();
    const elapsed = Math.max(0.05, (performance.now() - start) * 1e-3);
    const rays = Number.isFinite(this.raysTraced) ? Math.max(0, this.raysTraced) : 0;
    const speed = rays / elapsed;
    const fps = Number.isFinite(this.lastFPS) ? Math.max(0, Math.round(this.lastFPS)) : 0;
    const renderMs = Number.isFinite(this.lastRenderMs) ? Math.max(0, Math.round(this.lastRenderMs)) : 0;
    const objCount =
      (this.scene?.segments?.length || 0) +
      (this.scene?.lenses?.length || 0) +
      (this.scene?.prisms?.length || 0) +
      (this.scene?.mirrors?.length || 0) +
      (this.scene?.circles?.length || 0) +
      (this.scene?.apertures?.length || 0) +
      (this.scene?.shapes?.length || 0);
    const nextRays = this.formatCompactCount(rays);
    const nextSpeed = this.formatCompactCount(speed);
    const nextFps = String(fps);
    const nextMs = String(renderMs);
    const nextObjs = String(objCount);
    const els = this._statEls;
    const last = this._statLast;
    if (last.rays !== nextRays) { els.rays.textContent = nextRays; last.rays = nextRays; }
    if (last.speed !== nextSpeed) { els.speed.textContent = nextSpeed; last.speed = nextSpeed; }
    if (last.fps !== nextFps) { els.fps.textContent = nextFps; last.fps = nextFps; }
    if (last.ms !== nextMs) { els.ms.textContent = nextMs; last.ms = nextMs; }
    if (last.objs !== nextObjs) { els.objs.textContent = nextObjs; last.objs = nextObjs; }
  }
}

window.addEventListener('DOMContentLoaded', () => {
  window.photonLab = new PhotonLabApp();
});
