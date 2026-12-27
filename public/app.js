// Photon Lab — Modernized interactive controller (zero jQuery / zero CoffeeScript).

import {
  MATERIAL_PRESETS,
  clamp,
  hexToRgb,
  rgbToHex,
  prismVertices,
  parabolicMirrorPoints,
  traceInspectorRays,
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
      if (e.button !== 0 && e.pointerType === 'mouse') return;
      e.preventDefault();
      this.dragging = true;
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
      this.onEnd();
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
      this.updateRendererBadge();
      this.restartTrace();
    };
    this.tooltip = document.getElementById('inspectorTooltip');
    this.hintEl = document.getElementById('canvasHint');
    this.sensorCard = document.getElementById('sensorPlotCard');
    this.sensorCanvas = document.getElementById('sensorPlotCanvas');
    this.sensorCtx = this.sensorCanvas.getContext('2d');
    this.sensorMeta = document.getElementById('sensorPlotMeta');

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
      defaultQuality: 2,
      defaultDispersion: 10,
    };
    this.loadSettings();

    // Infinite optical bench camera (world coordinates at top-left corner + zoom scale)
    this.cam = { x: 0, y: 0, zoom: 1 };

    this.tool = 'segment';
    this.brush = {
      diffuse: 0.0,
      reflective: 0.0,
      transmissive: 1.0,
      ior: 1.517,
      f: 900,
      color: [1, 1, 1],
      gratingLines: 750,
    };

    this.scene = null;
    this.selected = null;
    this.multiSelected = [];
    this.selectedLightId = null;
    this.hoverLightId = null;
    this.boxSelect = null; // world-space { x0, y0, x1, y1 }
    this.undoStack = [];
    this.redoStack = [];
    this.dragState = null;
    this.inspectorCache = { rays: [], hits: [] };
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

    this.interactive = this.spawnWorker();
    this.batchWorkers = Array.from({ length: this.numBatchWorkers }, () => this.spawnWorker());

    this.initUI();
    this.applySettings();
    this.resize(false);
    this.updateRendererBadge();

    const fromHash = decodeSceneHash(document.location.hash);
    if (fromHash) {
      this.scene = this.normalizeScene(fromHash);
      this.selectFirstLight();
    } else {
      this.scene = buildPreset('prism-rainbow', this.width, this.height);
      this.scene.quality = this.settings.defaultQuality || 2;
      this.scene.bandCount = this.settings.defaultDispersion || 10;
      this.selectFirstLight();
      document.getElementById('presetSelect').value = 'prism-rainbow';
    }

    this.syncZoomUI();
    this.syncAllControls();
    this.restartTrace();
    this.drawOverlay();

    window.addEventListener('resize', () => this.resize(true));
    document.addEventListener('fullscreenchange', () => requestAnimationFrame(() => this.resize(true)));
    const workspace = document.getElementById('workspace');
    if (typeof ResizeObserver !== 'undefined') {
      this._resizeObs = new ResizeObserver(() => this.resize(true));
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

  toggleRenderer() {
    if (this.display.mode !== 'gpu-trace') return;
    this.forceCPU = !this.forceCPU;
    this.updateRendererBadge();
    this.restartTrace();
  }

  startGPULoop() {
    const tick = (now) => {
      if (this.usingGPUTrace() && this.scene && this.width > 0 && this.height > 0) {
        let didWork = false;
        if (this.gpuSceneDirty) {
          this.display.uploadScene(this.scene, this.width, this.height, this.getWorldBounds());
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
          const q = this.scene.quality || 2;
          const batch = q === 1 ? 8192 : q === 2 ? 16384 : 32768;
          this.display.traceBatch(batch, this.cam);
          this.raysTraced = this.display.raysTraced;
          this.gpuRenderDirty = true;
          didWork = true;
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
        const hasSensor = this.scene.segments?.some((s) => s.sensor);
        if (hasSensor && !this.sensorPending && (didWork || !this.lastSensorData) && now - this.lastSensorSampleTs > 140) {
          this.lastSensorSampleTs = now;
          this.sensorPending = true;
          this.interactive._pending++;
          this.interactive.postMessage({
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
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }

  // ---- Camera Helpers ----
  screenToWorld(sx, sy) {
    return [this.cam.x + sx / this.cam.zoom, this.cam.y + sy / this.cam.zoom];
  }

  worldToScreen(wx, wy) {
    return [(wx - this.cam.x) * this.cam.zoom, (wy - this.cam.y) * this.cam.zoom];
  }

  gridStep() {
    let step = BASE_GRID_STEP;
    while (step * this.cam.zoom < 18) step *= 2;
    while (step * this.cam.zoom > 84) step *= 0.5;
    return step;
  }

  getWorldBounds() {
    let minX = this.cam.x;
    let minY = this.cam.y;
    let maxX = this.cam.x + this.width / this.cam.zoom;
    let maxY = this.cam.y + this.height / this.cam.zoom;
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
    }
    const pad = Math.max(600, Math.max(this.width, this.height) / Math.max(0.2, this.cam.zoom) * 0.5);
    return { minX: minX - pad, minY: minY - pad, maxX: maxX + pad, maxY: maxY + pad };
  }

  zoomAt(sx, sy, nextZoom) {
    const z = clamp(nextZoom, MIN_ZOOM, MAX_ZOOM);
    if (Math.abs(z - this.cam.zoom) < 1e-4) return;
    const [wx, wy] = this.screenToWorld(sx, sy);
    this.cam.zoom = z;
    this.cam.x = wx - sx / z;
    this.cam.y = wy - sy / z;
    this.syncZoomUI();
    this.restartTrace();
  }

  resetView() {
    this.cam.x = 0;
    this.cam.y = 0;
    this.cam.zoom = 1;
    this.syncZoomUI();
    this.restartTrace();
  }

  syncZoomUI() {
    document.getElementById('zoomResetBtn').textContent = `${Math.round(this.cam.zoom * 100)}%`;
  }

  spawnWorker() {
    const w = new Worker('rayworker.js', { type: 'module' });
    w._pending = 0;
    w._cookie = 0;
    w.addEventListener('error', (e) => console.error('[Worker Error]', e.message));
    w.addEventListener('message', (e) => this.onWorkerMessage(w, e.data));
    return w;
  }

  reachedRayTarget() {
    const target = this.scene?.maxRays || 0;
    return target > 0 && this.raysTraced >= target;
  }

  onWorkerMessage(w, msg) {
    if (msg.job === 'error') {
      console.error('[Worker Job Error]', msg.error, msg.stack);
      w._pending = Math.max(0, w._pending - 1);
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
          this.display.presentRGBA(msg.pixels);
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
        const transfers = [msg.rgbBuf];
        for (const item of msg.sensorArr || []) transfers.push(item.buf);
        this.interactive.postMessage(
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

    if (this.usingGPUTrace()) return;
    if (this.interactive._pending === 0 && this.interactive._cookie < this.latestCookie) {
      this.sendFirstTrace();
    } else if (this.interactive._pending === 0 && this.needAsyncRender) {
      this.requestRender();
    } else if (this.interactive._pending === 0 && !this.paused && !this.reachedRayTarget()) {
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
    if (!this.usingGPUTrace() && this.interactive._pending === 0) {
      this.sendFirstTrace();
    }
  }

  sendFirstTrace() {
    if (this.usingGPUTrace()) return;
    const qf = QUALITY_FACTORS[(this.scene.quality || 2) - 1] || 1;
    const continuous = this.scene.continuousSpectrum !== false && (this.scene.bandCount || 1) > 1;
    const bandScale = continuous ? 1 : Math.max(1, Math.sqrt(this.scene.bandCount || 1));
    const numRays = Math.max(160, Math.round((this.speedEstimate / 26 / bandScale) * qf));
    this.interactive._pending++;
    this.interactive.postMessage({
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
    if (this.interactive._pending === 0) {
      this.interactive._pending++;
      this.needAsyncRender = false;
      this.interactive.postMessage({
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
    const continuous = this.scene.continuousSpectrum !== false && (this.scene.bandCount || 1) > 1;
    const bandScale = continuous ? 1 : Math.max(1, Math.sqrt(this.scene.bandCount || 1));
    const numRays = Math.round(
      clamp((this.raysTraced * 0.14 + this.speedEstimate * 0.12) * qf / bandScale, 250 * qf, 18000 * qf)
    );
    const bounds = this.getWorldBounds();
    const view = { ...this.cam };
    for (const w of this.batchWorkers) {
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
    return {
      id: l.id || nextId('light' + i),
      type: l.type || 'point',
      x: l.x ?? this.cam.x + (this.width * 0.5) / this.cam.zoom,
      y: l.y ?? this.cam.y + (this.height * 0.5) / this.cam.zoom,
      angle: l.angle ?? 0,
      spread: l.spread ?? 40,
      width: l.width ?? 100,
      color: Array.isArray(l.color) ? l.color.slice(0, 3) : [1, 1, 1],
      intensity: l.intensity ?? 1,
    };
  }

  normalizeScene(s) {
    return {
      lights: (s.lights || []).map((l, i) => this.normalizeLight(l, i)),
      segments: (s.segments || []).map((o) => ({ ...o, id: o.id || nextId('seg'), color: o.color || [1, 1, 1] })),
      lenses: (s.lenses || []).map((o) => ({ ...o, id: o.id || nextId('lens'), shape: o.shape || 'bi', color: o.color || [1, 1, 1] })),
      prisms: (s.prisms || []).map((o) => ({ ...o, id: o.id || nextId('prism'), color: o.color || [1, 1, 1] })),
      mirrors: (s.mirrors || []).map((o) => ({ ...o, id: o.id || nextId('mirror'), color: o.color || [1, 1, 1] })),
      circles: (s.circles || []).map((o) => ({ ...o, id: o.id || nextId('circle'), color: o.color || [1, 1, 1] })),
      exposure: clamp(s.exposure ?? 0.62, 0, 1),
      bandCount: clamp(Math.round(s.bandCount ?? 10), 1, 12),
      continuousSpectrum: s.continuousSpectrum !== undefined ? !!s.continuousSpectrum : true,
      dispersionStrength: clamp(s.dispersionStrength ?? 0.9, 0, 2),
      accurateDispersion: s.accurateDispersion !== undefined ? !!s.accurateDispersion : true,
      fresnel: s.fresnel !== undefined ? !!s.fresnel : true,
      toneMap: s.toneMap || 'aces',
      gamma: clamp(s.gamma ?? 2.2, 0.8, 3.2),
      bloom: clamp(s.bloom ?? 0.25, 0, 1.5),
      quality: clamp(Math.round(s.quality ?? 2), 1, 3),
      maxRays: clamp(Math.round(s.maxRays ?? 0), 0, 2000000),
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
    const map = {
      light: this.scene.lights,
      segment: this.scene.segments,
      lens: this.scene.lenses,
      prism: this.scene.prisms,
      mirror: this.scene.mirrors,
      circle: this.scene.circles,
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
    this.undoStack.push(structuredClone(this.scene));
    if (this.undoStack.length > 60) this.undoStack.shift();
  }

  undo() {
    if (!this.undoStack.length) return;
    this.redoStack.push(structuredClone(this.scene));
    this.scene = this.undoStack.pop();
    if (!this.getSelectedObject()) this.selected = null;
    this.multiSelected = this.multiSelected.filter((r) => this.findObject(r));
    if (!this.getSelectedLight()) this.selectFirstLight();
    this.syncAllControls();
    this.updateHash();
    this.restartTrace();
  }

  redo() {
    if (!this.redoStack.length) return;
    this.undoStack.push(structuredClone(this.scene));
    this.scene = this.redoStack.pop();
    if (!this.getSelectedObject()) this.selected = null;
    this.multiSelected = this.multiSelected.filter((r) => this.findObject(r));
    if (!this.getSelectedLight()) this.selectFirstLight();
    this.syncAllControls();
    this.updateHash();
    this.restartTrace();
  }

  updateHash() {
    try {
      const h = encodeSceneHash(this.scene);
      if (h.length < 18000) history.replaceState(null, '', '#' + h);
    } catch { /* ignore */ }
  }

  loadSettings() {
    try {
      const raw = localStorage.getItem(SETTINGS_KEY);
      if (raw) Object.assign(this.settings, JSON.parse(raw));
    } catch { /* ignore */ }
  }

  saveSettings() {
    try {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify(this.settings));
    } catch { /* ignore */ }
  }

  applySettings() {
    document.body.className = `theme-${this.settings.theme} ui-${this.settings.uiStyle}`;
    document.getElementById('themeSelect').value = this.settings.theme;
    document.getElementById('uiStyleSelect').value = this.settings.uiStyle;
    document.getElementById('defaultQualitySelect').value = String(this.settings.defaultQuality);
    document.getElementById('defaultDispersionSelect').value = String(this.settings.defaultDispersion);
    document.getElementById('toggleStats').checked = this.settings.showStats;
    document.getElementById('toggleOutlines').checked = this.settings.showOutlines;
    document.getElementById('toggleGrid').checked = this.settings.showGrid;
    document.getElementById('toggleSnap').checked = !!this.settings.snapToGrid;
    document.getElementById('toggleRayInspector').checked = this.settings.showRayInspector;
    document.getElementById('inspectorHudBtn').classList.toggle('active', this.settings.showRayInspector);
    document.getElementById('statsBar').style.display = this.settings.showStats ? 'flex' : 'none';
    requestAnimationFrame(() => this.resize(true));
  }

  setTool(t) {
    this.tool = t;
    document.querySelectorAll('#toolGrid .tool-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.tool === t);
    });
    const hints = {
      select: 'Select: click/box-select · drag focus ♦, rot ●, width/spread · Wheel zooms · R-drag pans',
      segment: 'Line: drag wall/mirror/filter · Shift snaps 15° · R-drag pans',
      lens: 'Bi-Lens: drag aperture · drag focus ♦ to bend curvature · R-drag pans',
      plano: 'Plano Lens: drag aperture · R flips flat/curved face · R-drag pans',
      prism: 'Prism: drag base edge to place equilateral glass prism',
      mirror: 'Parabolic Mirror: drag aperture · drag focus ♦ for focal length',
      circle: 'Circle: drag outward from center to place glass bubble',
      grating: 'Grating: drag diffraction grating · set Lines/mm in Materials',
      sensor: 'Sensor Screen: drag to place & plot live RGB spectrum graph',
      light: 'Light: click anywhere to place a light source (point/spot/beam)',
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
    presetSel.innerHTML = PRESET_LIST.map((p) => `<option value="${p.id}">${p.label}</option>`).join('');
    presetSel.addEventListener('change', () => {
      this.checkpoint();
      this.cam = { x: 0, y: 0, zoom: 1 };
      this.syncZoomUI();
      this.scene = this.normalizeScene(buildPreset(presetSel.value, this.width, this.height));
      this.selected = null;
      this.multiSelected = [];
      this.selectFirstLight();
      this.syncAllControls();
      this.updateHash();
      this.restartTrace();
    });

    document.getElementById('undoBtn').addEventListener('click', () => this.undo());
    document.getElementById('redoBtn').addEventListener('click', () => this.redo());
    document.getElementById('clearBtn').addEventListener('click', () => {
      this.checkpoint();
      this.scene.segments = [];
      this.scene.lenses = [];
      this.scene.prisms = [];
      this.scene.mirrors = [];
      this.scene.circles = [];
      this.scene.lights = [this.normalizeLight({ type: 'point' })];
      this.selected = null;
      this.multiSelected = [];
      this.selectFirstLight();
      this.syncAllControls();
      this.updateHash();
      this.restartTrace();
    });

    document.getElementById('workerBadge').addEventListener('click', () => this.toggleRenderer());

    const exportMenuBtn = document.getElementById('exportMenuBtn');
    const exportMenu = document.getElementById('exportMenu');
    const closeExportMenu = () => {
      exportMenu.classList.remove('open');
      exportMenuBtn.setAttribute('aria-expanded', 'false');
    };
    exportMenuBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const willOpen = !exportMenu.classList.contains('open');
      const hasSensor = !!this.scene?.segments?.some((s) => s.sensor);
      document.getElementById('expCsvBtn').disabled = !hasSensor;
      exportMenu.classList.toggle('open', willOpen);
      exportMenuBtn.setAttribute('aria-expanded', String(willOpen));
    });
    document.addEventListener('click', (e) => {
      if (!exportMenu.contains(e.target) && e.target !== exportMenuBtn) closeExportMenu();
    });
    document.getElementById('expPng1Btn').addEventListener('click', () => { this.exportPNG(1); closeExportMenu(); });
    document.getElementById('expPng2Btn').addEventListener('click', () => { this.exportPNG(2); closeExportMenu(); });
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
    const fileInput = document.getElementById('importJsonInput');
    document.getElementById('importJsonBtn').addEventListener('click', () => fileInput.click());
    fileInput.addEventListener('change', async () => {
      const file = fileInput.files?.[0];
      if (!file) return;
      try {
        const parsed = JSON.parse(await file.text());
        this.checkpoint();
        this.cam = { x: 0, y: 0, zoom: 1 };
        this.syncZoomUI();
        this.scene = this.normalizeScene(parsed.scene || parsed);
        this.selected = null;
        this.multiSelected = [];
        this.selectFirstLight();
        this.syncAllControls();
        this.updateHash();
        this.restartTrace();
      } catch (err) {
        console.error('Failed to import scene JSON:', err);
      }
      fileInput.value = '';
    });

    document.querySelectorAll('#toolGrid .tool-btn').forEach((btn) => {
      btn.addEventListener('click', () => this.setTool(btn.dataset.tool));
    });
    document.getElementById('flipBtn').addEventListener('click', () => this.flipSelected());
    document.getElementById('duplicateBtn').addEventListener('click', () => this.duplicateSelected());
    document.getElementById('deleteBtn').addEventListener('click', () => this.deleteSelected());
    document.getElementById('toggleSelectedSensor').addEventListener('change', (e) => {
      const obj = this.getSelectedObject();
      if (!obj || this.selected?.kind !== 'segment') return;
      this.checkpoint();
      obj.sensor = e.target.checked;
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
      this.checkpoint();
      l.color = rgb;
      this.syncLightControls();
      this.updateHash();
      this.restartTrace();
    };
    document.getElementById('lightColorPicker').addEventListener('input', (e) => syncLightColor(e.target.value));
    document.getElementById('lightColorInput').addEventListener('change', (e) => syncLightColor(e.target.value));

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
      dispersion: new BarSlider(document.getElementById('dispersionSlider'), {
        min: 1, max: 12, step: 1, value: 10, format: (v) => `${Math.round(v)}`,
        onBegin: () => this.checkpoint(),
        onChange: (v) => { this.scene.bandCount = Math.round(v); this.restartTrace(); },
        onEnd: () => this.updateHash(),
      }),
      dispersionStrength: new BarSlider(document.getElementById('dispersionStrengthSlider'), {
        min: 0, max: 2.0, step: 0.05, value: 0.9,
        onBegin: () => this.checkpoint(),
        onChange: (v) => { this.scene.dispersionStrength = v; this.restartTrace(); },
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
    };

    const syncMatColor = (hex) => {
      const rgb = hexToRgb(hex);
      if (!rgb) return;
      this.brush.color = rgb;
      document.getElementById('matColorInput').value = hex;
      document.getElementById('matColorPicker').value = hex;
      const obj = this.getSelectedObject();
      if (obj && this.selected?.kind !== 'light') {
        this.checkpoint();
        obj.color = rgb;
        this.updateHash();
        this.restartTrace();
      }
    };
    document.getElementById('matColorPicker').addEventListener('input', (e) => syncMatColor(e.target.value));
    document.getElementById('matColorInput').addEventListener('change', (e) => syncMatColor(e.target.value));

    document.getElementById('continuousSpectrumBtn').addEventListener('click', () => {
      this.checkpoint();
      this.scene.continuousSpectrum = !this.scene.continuousSpectrum;
      document.getElementById('continuousSpectrumBtn').classList.toggle('active', this.scene.continuousSpectrum);
      this.updateHash();
      this.restartTrace();
    });
    document.getElementById('accurateDispersionBtn').addEventListener('click', () => {
      this.checkpoint();
      this.scene.accurateDispersion = !this.scene.accurateDispersion;
      document.getElementById('accurateDispersionBtn').classList.toggle('active', this.scene.accurateDispersion);
      this.updateHash();
      this.requestRender();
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
      if (!on) this.tooltip.style.display = 'none';
      this.saveSettings();
      this.updateInspectorCache();
      this.drawOverlay();
    };
    document.getElementById('toggleRayInspector').addEventListener('change', (e) => setInspector(e.target.checked));
    document.getElementById('inspectorHudBtn').addEventListener('click', () => setInspector(!this.settings.showRayInspector));

    // Zoom HUD buttons
    document.getElementById('zoomInBtn').addEventListener('click', () => this.zoomAt(this.width * 0.5, this.height * 0.5, this.cam.zoom * 1.25));
    document.getElementById('zoomOutBtn').addEventListener('click', () => this.zoomAt(this.width * 0.5, this.height * 0.5, this.cam.zoom / 1.25));
    document.getElementById('zoomResetBtn').addEventListener('click', () => this.resetView());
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
    document.getElementById('defaultDispersionSelect').addEventListener('change', (e) => {
      this.settings.defaultDispersion = parseInt(e.target.value, 10);
      this.saveSettings();
    });

    const helpModal = document.getElementById('helpModal');
    document.getElementById('helpHudBtn').addEventListener('click', () => helpModal.classList.add('open'));
    document.getElementById('closeHelpBtn').addEventListener('click', () => helpModal.classList.remove('open'));
    helpModal.addEventListener('click', (e) => { if (e.target === helpModal) helpModal.classList.remove('open'); });
    document.getElementById('toggleSidebarBtn').addEventListener('click', () => this.toggleSidebar());

    this.canvas.addEventListener('contextmenu', (e) => e.preventDefault());
    this.canvas.addEventListener('wheel', (e) => this.onWheel(e), { passive: false });
    this.canvas.addEventListener('pointerdown', (e) => this.onPointerDown(e));
    this.canvas.addEventListener('pointerleave', () => {
      if (this.hoverLightId) { this.hoverLightId = null; this.drawOverlay(); }
      this.tooltip.style.display = 'none';
    });
    window.addEventListener('pointermove', (e) => this.onPointerMove(e));
    window.addEventListener('pointerup', () => this.onPointerUp());

    window.addEventListener('keydown', (e) => {
      if (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT' || e.target.tagName === 'TEXTAREA') return;
      const k = e.key.toLowerCase();
      if ((e.ctrlKey || e.metaKey) && k === 'z') { e.preventDefault(); e.shiftKey ? this.redo() : this.undo(); return; }
      if ((e.ctrlKey || e.metaKey) && k === 'y') { e.preventDefault(); this.redo(); return; }
      if ((e.ctrlKey || e.metaKey) && k === 'd') { e.preventDefault(); this.duplicateSelected(); return; }
      if (k === '0') { e.preventDefault(); this.resetView(); return; }
      if (k === '+' || k === '=') { this.zoomAt(this.width * 0.5, this.height * 0.5, this.cam.zoom * 1.2); return; }
      if (k === '-') { this.zoomAt(this.width * 0.5, this.height * 0.5, this.cam.zoom / 1.2); return; }
      if (k === ' ') { e.preventDefault(); this.togglePause(); return; }
      if (k === 'r' && this.selected) { e.preventDefault(); this.flipSelected(); return; }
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
      if (k === 'escape') { helpModal.classList.remove('open'); this.clearSelection(); return; }
      const toolMap = { v: 'select', w: 'segment', l: 'lens', b: 'plano', p: 'prism', m: 'mirror', o: 'circle', g: 'grating', d: 'sensor', s: 'light' };
      if (toolMap[k]) { this.setTool(toolMap[k]); return; }
      if (k === 'i') { setInspector(!this.settings.showRayInspector); return; }
      if (k === 'h') { helpModal.classList.toggle('open'); return; }
      if (k === 'f') { this.toggleSidebar(); return; }
      if (k === 'a') {
        this.checkpoint();
        this.scene.accurateDispersion = !this.scene.accurateDispersion;
        document.getElementById('accurateDispersionBtn').classList.toggle('active', this.scene.accurateDispersion);
        this.updateHash();
        this.requestRender();
        return;
      }
      if (k === 'q') {
        this.checkpoint();
        this.scene.quality = (this.scene.quality % 3) + 1;
        this.syncQualityButtons();
        this.updateHash();
        this.restartTrace();
      }
    });
  }

  onWheel(e) {
    e.preventDefault();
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
    btn.textContent = this.paused ? '▶' : '⏸';
    btn.classList.toggle('active', this.paused);
    if (!this.paused && !this.reachedRayTarget() && this.interactive._pending === 0) {
      this.startBatchJobs();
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
        if (obj && this.selected?.kind !== 'light') {
          obj.diffuse = this.brush.diffuse;
          obj.reflective = this.brush.reflective;
          obj.transmissive = this.brush.transmissive;
          this.restartTrace();
        }
      },
      onEnd: () => this.updateHash(),
    });
  }

  toggleSidebar() {
    const app = document.getElementById('app');
    const collapsed = app.classList.toggle('sidebar-collapsed');
    const btn = document.getElementById('toggleSidebarBtn');
    btn.textContent = collapsed ? '◨' : '◧';
    btn.title = collapsed ? 'Show side panel (F)' : 'Hide side panel (F)';
    btn.classList.toggle('active', collapsed);
    // Resize smoothly as the transition runs and completes
    const sync = () => this.resize(true);
    requestAnimationFrame(sync);
    setTimeout(sync, 180);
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
  }

  exportPNG(scale = 1) {
    const incOverlay = document.getElementById('expOverlaysChk')?.checked;
    const a = document.createElement('a');
    a.download = scale > 1 ? `photon-lab-${scale}x.png` : 'photon-lab.png';
    a.href = this.display.toDataURL(incOverlay ? this.overlay : null, scale);
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  }

  exportJSON() {
    const blob = new Blob([JSON.stringify({ app: 'Photon Lab', version: 13, scene: this.scene }, null, 2)], { type: 'application/json' });
    this.downloadBlob(blob, 'photon-lab-scene.json');
  }

  exportSensorCSV() {
    const sensors = this.scene?.segments?.filter((s) => s.sensor) || [];
    if (!sensors.length || !this.lastSensorData) return;
    const target = (this.selected?.kind === 'segment' && sensors.find((s) => s.id === this.selected.id)) || sensors[0];
    const data = this.lastSensorData[target.id];
    if (!data || !data.length) return;
    const bins = data.length / 3;
    const rows = ['position_pct,red,green,blue,luminance'];
    for (let i = 0; i < bins; i++) {
      const r = data[i * 3] || 0;
      const g = data[i * 3 + 1] || 0;
      const b = data[i * 3 + 2] || 0;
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
    const W = this.width;
    const H = this.height;
    const z = this.cam.zoom;
    const tx = (x) => ((x - this.cam.x) * z).toFixed(2);
    const ty = (y) => ((y - this.cam.y) * z).toFixed(2);
    const incOverlays = document.getElementById('expOverlaysChk')?.checked;
    const parts = [
      `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">`,
      `<rect width="${W}" height="${H}" fill="#08090f"/>`,
    ];

    // Grid
    if (incOverlays && this.settings.showGrid) {
      const step = this.gridStep();
      const maxWX = this.cam.x + W / z;
      const maxWY = this.cam.y + H / z;
      let gLines = '';
      for (let wx = Math.floor(this.cam.x / step) * step; wx <= maxWX; wx += step) {
        const sx = ((wx - this.cam.x) * z).toFixed(1);
        gLines += `M${sx} 0V${H}`;
      }
      for (let wy = Math.floor(this.cam.y / step) * step; wy <= maxWY; wy += step) {
        const sy = ((wy - this.cam.y) * z).toFixed(1);
        gLines += `M0 ${sy}H${W}`;
      }
      parts.push(`<path d="${gLines}" stroke="rgba(255,255,255,0.06)" stroke-width="1" fill="none"/>`);
    }

    // Crisp vector rays
    const traced = traceInspectorRays(this.scene, W, H, 36, this.getWorldBounds());
    parts.push('<g fill="none" stroke-linecap="round" stroke-linejoin="round" style="mix-blend-mode:screen">');
    for (const r of traced.rays) {
      if (!r.pts || r.pts.length < 2) continue;
      const col = rgbToHex(r.color);
      const pts = r.pts.map((p) => `${tx(p.x)},${ty(p.y)}`).join(' ');
      parts.push(`<polyline points="${pts}" stroke="${col}" stroke-width="1.35" stroke-opacity="0.72"/>`);
    }
    parts.push('</g>');

    if (incOverlays) {
      // Segments / gratings / sensors
      for (const s of this.scene.segments) {
        const col = s.sensor ? '#55f0c3' : s.grating ? '#82e1ff' : rgbToHex(s.color);
        const dash = s.grating ? ' stroke-dasharray="4 4"' : s.sensor ? ' stroke-dasharray="6 3"' : '';
        parts.push(`<line x1="${tx(s.x0)}" y1="${ty(s.y0)}" x2="${tx(s.x1)}" y2="${ty(s.y1)}" stroke="${col}" stroke-width="1.8"${dash}/>`);
      }
      // Parabolic mirrors
      for (const m of this.scene.mirrors) {
        const pts = parabolicMirrorPoints(m, 64);
        if (!pts) continue;
        parts.push(`<polyline points="${pts.map((p) => `${tx(p.x)},${ty(p.y)}`).join(' ')}" fill="none" stroke="#ffebbf" stroke-width="2"/>`);
      }
      // Prisms
      for (const p of this.scene.prisms) {
        const v = prismVertices(p);
        if (!v) continue;
        parts.push(`<polygon points="${v.map((pt) => `${tx(pt.x)},${ty(pt.y)}`).join(' ')}" fill="rgba(180,210,255,0.08)" stroke="#dcebff" stroke-width="1.5"/>`);
      }
      // Circles
      for (const c of this.scene.circles) {
        parts.push(`<circle cx="${tx(c.cx)}" cy="${ty(c.cy)}" r="${(c.r * z).toFixed(2)}" fill="rgba(180,220,255,0.06)" stroke="#dcf0ff" stroke-width="1.5"/>`);
      }
      // Lenses (sampled exact perimeter polyline)
      for (const l of this.scene.lenses) {
        const dx = l.x1 - l.x0, dy = l.y1 - l.y0;
        const L = Math.hypot(dx, dy);
        if (L < 1) continue;
        const cx = (l.x0 + l.x1) * 0.5, cy = (l.y0 + l.y1) * 0.5;
        const cs = dy / L, sn = -dx / L;
        const a = Math.max(L * 0.5, l.r ?? 12);
        const f = l.f ?? 800;
        const tt = Math.min(a, a * Math.min(1, Math.abs(f) / 2500));
        const toW = (lx, ly) => `${tx(cx + lx * cs - ly * sn)},${ty(cy + lx * sn + ly * cs)}`;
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
        parts.push(`<polygon points="${poly.join(' ')}" fill="rgba(180,215,255,0.08)" stroke="#dcebff" stroke-width="1.5"/>`);
      }
      // Lights
      for (const l of this.scene.lights) {
        parts.push(`<circle cx="${tx(l.x)}" cy="${ty(l.y)}" r="4.5" fill="${rgbToHex(l.color)}" stroke="#6c8eff" stroke-width="1.5"/>`);
      }
    }

    parts.push('</svg>');
    this.downloadBlob(new Blob([parts.join('\n')], { type: 'image/svg+xml;charset=utf-8' }), 'photon-lab.svg');
  }

  syncAllControls() {
    this.sliders.exposure.setValue(this.scene.exposure);
    this.sliders.gamma.setValue(this.scene.gamma);
    this.sliders.bloom.setValue(this.scene.bloom);
    this.sliders.dispersion.setValue(this.scene.bandCount);
    this.sliders.dispersionStrength.setValue(this.scene.dispersionStrength);
    this.sliders.ior.setValue(this.brush.ior);
    this.sliders.curvature.setValue(this.brush.f);
    this.sliders.diffuse.setValue(this.brush.diffuse);
    this.sliders.reflective.setValue(this.brush.reflective);
    this.sliders.transmissive.setValue(this.brush.transmissive);
    this.sliders.gratingLines.setValue(this.brush.gratingLines);
    const hex = rgbToHex(this.brush.color);
    document.getElementById('matColorInput').value = hex;
    document.getElementById('matColorPicker').value = hex;
    document.getElementById('toneMapSelect').value = this.scene.toneMap;
    document.getElementById('maxRaysSelect').value = String(this.scene.maxRays || 0);
    document.getElementById('continuousSpectrumBtn').classList.toggle('active', this.scene.continuousSpectrum !== false);
    document.getElementById('accurateDispersionBtn').classList.toggle('active', this.scene.accurateDispersion);
    document.getElementById('fresnelBtn').classList.toggle('active', this.scene.fresnel);
    this.syncQualityButtons();
    this.syncLightControls();
    this.syncSelectionUI();
    this.updateStats();
  }

  syncQualityButtons() {
    document.querySelectorAll('#qualityBtns button').forEach((b) => {
      b.classList.toggle('active', parseInt(b.dataset.q, 10) === this.scene.quality);
    });
  }

  syncLightControls() {
    const list = document.getElementById('lightsList');
    list.innerHTML = this.scene.lights
      .map((l, i) => {
        const sel = l.id === this.selectedLightId ? 'selected' : '';
        const typeLabel = l.type === 'beam' ? 'Beam' : l.type === 'spot' ? 'Spot' : 'Pt';
        return `<div class="light-item ${sel}" data-id="${l.id}">
          <span><span class="light-swatch" style="background:${rgbToHex(l.color)}"></span>L${i + 1} · ${typeLabel}</span>
          <span style="color:var(--text-faint)">${(l.intensity ?? 1).toFixed(1)}×</span>
        </div>`;
      })
      .join('');
    list.querySelectorAll('.light-item').forEach((el) => {
      el.addEventListener('click', () => {
        this.selectedLightId = el.dataset.id;
        this.selected = { kind: 'light', id: el.dataset.id };
        this.multiSelected = [];
        this.syncLightControls();
        this.syncSelectionUI();
        this.drawOverlay();
      });
    });

    const l = this.getSelectedLight();
    if (!l) return;
    document.getElementById('lightTypeSelect').value = l.type || 'point';
    const hex = rgbToHex(l.color);
    document.getElementById('lightColorInput').value = hex;
    document.getElementById('lightColorPicker').value = hex;
    this.sliders.lightIntensity.setValue(l.intensity ?? 1);
    this.sliders.lightAngle.setValue(l.angle ?? 0);
    this.sliders.lightSpread.setValue(l.spread ?? 40);
    this.sliders.lightWidth.setValue(l.width ?? 80);
    document.getElementById('lightAngleSlider').style.display = l.type === 'point' ? 'none' : 'flex';
    document.getElementById('lightSpreadSlider').style.display = l.type === 'spot' ? 'flex' : 'none';
    document.getElementById('lightWidthSlider').style.display = l.type === 'beam' ? 'flex' : 'none';
  }

  syncSelectionUI() {
    const obj = this.getSelectedObject();
    const actions = document.getElementById('selectionActions');
    const label = document.getElementById('selectionLabel');
    const gratingRow = document.getElementById('gratingLinesSlider');
    const angleRow = document.getElementById('objAngleSlider');
    const sensorRow = document.getElementById('sensorToggleRow');
    const flipBtn = document.getElementById('flipBtn');
    if (this.multiSelected.length > 1) {
      actions.style.display = 'flex';
      flipBtn.style.display = 'none';
      angleRow.style.display = 'none';
      sensorRow.style.display = 'none';
      gratingRow.style.display = 'none';
      label.textContent = `Selected: ${this.multiSelected.length} items (drag or Arrow keys)`;
      return;
    }
    if (!obj) {
      actions.style.display = 'none';
      angleRow.style.display = 'none';
      sensorRow.style.display = 'none';
      label.textContent = 'Drawing with active material & optics settings.';
      gratingRow.style.display = this.tool === 'grating' ? 'flex' : 'none';
      return;
    }
    actions.style.display = 'flex';
    const kind = this.selected.kind;
    if (kind === 'light') {
      label.textContent = `Selected: Light (${obj.type})`;
      gratingRow.style.display = 'none';
      angleRow.style.display = 'none';
      sensorRow.style.display = 'none';
      flipBtn.style.display = obj.type === 'point' ? 'none' : 'inline-flex';
      return;
    }
    flipBtn.style.display = 'x0' in obj ? 'inline-flex' : 'none';
    angleRow.style.display = 'x0' in obj ? 'flex' : 'none';
    sensorRow.style.display = kind === 'segment' ? 'flex' : 'none';
    if (kind === 'segment') document.getElementById('toggleSelectedSensor').checked = !!obj.sensor;
    if ('x0' in obj && this.sliders?.objAngle) {
      this.sliders.objAngle.setValue(this.getObjAngle(obj));
    }
    const labelName = obj.grating ? 'Diffraction grating' : obj.sensor ? 'Sensor screen' : kind;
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
    }
    if (obj.color) {
      this.brush.color = obj.color.slice();
      const hex = rgbToHex(obj.color);
      document.getElementById('matColorInput').value = hex;
      document.getElementById('matColorPicker').value = hex;
    }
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
    this.checkpoint();
    if (this.selected.kind === 'light') {
      if (obj.type !== 'point') {
        let a = (obj.angle ?? 0) + 180;
        if (a > 180) a -= 360;
        obj.angle = a;
        this.sliders.lightAngle.setValue(a);
      }
    } else if ('x0' in obj) {
      const tx = obj.x0, ty = obj.y0;
      obj.x0 = obj.x1; obj.y0 = obj.y1;
      obj.x1 = tx; obj.y1 = ty;
      this.sliders.objAngle.setValue(this.getObjAngle(obj));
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
      else { obj.x0 += dx; obj.y0 += dy; obj.x1 += dx; obj.y1 += dy; }
    }
    this.updateHash();
    this.restartTrace();
  }

  duplicateSelected() {
    const refs = this.activeSelectionRefs();
    if (!refs.length) return;
    this.checkpoint();
    const listMap = {
      light: this.scene.lights, segment: this.scene.segments, lens: this.scene.lenses,
      prism: this.scene.prisms, mirror: this.scene.mirrors, circle: this.scene.circles,
    };
    const nextRefs = [];
    for (const ref of refs) {
      const obj = this.findObject(ref);
      if (!obj) continue;
      const copy = structuredClone(obj);
      copy.id = nextId(ref.kind);
      if (ref.kind === 'light') { copy.x += 24; copy.y += 24; this.selectedLightId = copy.id; }
      else if (ref.kind === 'circle') { copy.cx += 28; copy.cy += 28; }
      else { copy.x0 += 28; copy.y0 += 28; copy.x1 += 28; copy.y1 += 28; }
      listMap[ref.kind].push(copy);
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
    };
    for (const ref of refs) {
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
    const step = Math.PI / 12;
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

  objectCenter(kind, obj) {
    if (kind === 'light') return [obj.x, obj.y];
    if (kind === 'circle') return [obj.cx, obj.cy];
    return [(obj.x0 + obj.x1) * 0.5, (obj.y0 + obj.y1) * 0.5];
  }

  hitTest(x, y) {
    const invZ = 1 / this.cam.zoom;
    const tol = (px) => px * invZ;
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
      if (Math.abs(Math.hypot(x - c.cx, y - c.cy) - c.r) < tol(12) || Math.hypot(x - c.cx, y - c.cy) < c.r * 0.45) {
        return { kind: 'circle', id: c.id, part: 'body' };
      }
    }
    for (const p of this.scene.prisms) {
      const v = prismVertices(p);
      if (!v) continue;
      for (let i = 0; i < 3; i++) {
        if (this.distToSeg(x, y, v[i].x, v[i].y, v[(i + 1) % 3].x, v[(i + 1) % 3].y) < tol(11)) {
          return { kind: 'prism', id: p.id, part: 'body' };
        }
      }
    }
    for (const l of this.scene.lenses) {
      if (this.distToSeg(x, y, l.x0, l.y0, l.x1, l.y1) < tol(16)) return { kind: 'lens', id: l.id, part: 'body' };
    }
    for (const m of this.scene.mirrors) {
      if (this.distToSeg(x, y, m.x0, m.y0, m.x1, m.y1) < tol(16)) return { kind: 'mirror', id: m.id, part: 'body' };
    }
    for (const s of this.scene.segments) {
      if (this.distToSeg(x, y, s.x0, s.y0, s.x1, s.y1) < tol(11)) return { kind: 'segment', id: s.id, part: 'body' };
    }
    return null;
  }

  onPointerDown(e) {
    // Middle-drag, Right-drag, or Alt+Left-drag pans the optical bench
    if (e.button === 1 || e.button === 2 || (e.button === 0 && e.altKey)) {
      e.preventDefault();
      const [sx, sy] = this.rawScreenXY(e);
      this.dragState = { mode: 'pan', startSX: sx, startSY: sy, origCamX: this.cam.x, origCamY: this.cam.y };
      this.overlay.parentElement.style.cursor = 'grabbing';
      return;
    }
    if (e.button !== 0 && e.pointerType === 'mouse') return;

    const [wx, wy] = this.rawWorldXY(e);
    const [sx, sy] = this.snapWorldXY(e);

    if (e.ctrlKey && this.tool !== 'select') {
      this.startDraw('lens', sx, sy);
      return;
    }

    const lightHit = this.scene.lights.find((l) => Math.hypot(wx - l.x, wy - l.y) < 14 / this.cam.zoom);
    if (this.tool === 'select' || (lightHit && this.tool !== 'light' && e.shiftKey)) {
      const hit = this.hitTest(wx, wy);
      if (hit) {
        this.checkpoint();
        if (hit.part === 'body' && this.multiSelected.length > 1 && this.isRefSelected(hit.kind, hit.id)) {
          const origs = this.multiSelected.map((r) => ({ ref: r, orig: structuredClone(this.findObject(r)) }));
          this.dragState = { mode: 'group', startX: sx, startY: sy, origs };
        } else {
          this.selected = { kind: hit.kind, id: hit.id };
          this.multiSelected = [];
          if (hit.kind === 'light') this.selectedLightId = hit.id;
          this.dragState = { mode: 'edit', hit, startX: sx, startY: sy, orig: structuredClone(this.getSelectedObject()) };
        }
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
        transmissive: this.brush.transmissive, color: this.brush.color.slice(),
      };
      this.scene.circles.push(obj);
    } else if (kind === 'lens' || kind === 'plano') {
      obj = {
        id, shape: kind === 'plano' ? 'plano' : 'bi',
        x0: x, y0: y, x1: x, y1: y, r: 12, f: this.brush.f,
        ior: this.brush.ior, diffuse: this.brush.diffuse, reflective: this.brush.reflective,
        transmissive: this.brush.transmissive, color: this.brush.color.slice(),
      };
      this.scene.lenses.push(obj);
      kind = 'lens';
    } else if (kind === 'prism') {
      obj = {
        id, x0: x, y0: y, x1: x, y1: y,
        ior: Math.max(1.517, this.brush.ior), diffuse: 0, reflective: 0, transmissive: 1,
        color: this.brush.color.slice(),
      };
      this.scene.prisms.push(obj);
    } else if (kind === 'mirror') {
      obj = {
        id, x0: x, y0: y, x1: x, y1: y, f: this.brush.f || -950,
        ior: 1.5, diffuse: 0, reflective: 1, transmissive: 0,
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
    if (this.dragState?.mode === 'pan') {
      const dx = (screenX - this.dragState.startSX) / this.cam.zoom;
      const dy = (screenY - this.dragState.startSY) / this.cam.zoom;
      this.cam.x = this.dragState.origCamX - dx;
      this.cam.y = this.dragState.origCamY - dy;
      this.restartTrace();
      return;
    }

    const [wx, wy] = this.screenToWorld(screenX, screenY);
    if (!this.dragState) {
      if (this.settings.showRayInspector) this.updateTooltip(screenX, screenY, wx, wy);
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

    const [sx, sy] = this.snapWorldXY(e);
    if (this.dragState.mode === 'group') {
      const dx = sx - this.dragState.startX;
      const dy = sy - this.dragState.startY;
      for (const item of this.dragState.origs) {
        const obj = this.findObject(item.ref);
        if (!obj) continue;
        if (item.ref.kind === 'light') { obj.x = item.orig.x + dx; obj.y = item.orig.y + dy; }
        else if (item.ref.kind === 'circle') { obj.cx = item.orig.cx + dx; obj.cy = item.orig.cy + dy; }
        else { obj.x0 = item.orig.x0 + dx; obj.y0 = item.orig.y0 + dy; obj.x1 = item.orig.x1 + dx; obj.y1 = item.orig.y1 + dy; }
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
      const { hit, startX, startY, orig } = this.dragState;
      const dx = sx - startX, dy = sy - startY;
      if (hit.kind === 'light') {
        if (hit.part === 'aim') {
          let deg = (Math.atan2(wy - obj.y, wx - obj.x) * 180) / Math.PI;
          if (e.shiftKey) deg = Math.round(deg / 15) * 15;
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
      } else {
        if (hit.part === 'focus') {
          this.setFocusFromPoint(hit.kind, obj, wx, wy);
        } else if (hit.part === 'rot') {
          const cx = (obj.x0 + obj.x1) * 0.5;
          const cy = (obj.y0 + obj.y1) * 0.5;
          let deg = (Math.atan2(wy - cy, wx - cx) * 180) / Math.PI + 90;
          if (e.shiftKey) deg = Math.round(deg / 15) * 15;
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

  onPointerUp() {
    if (!this.dragState) return;
    if (this.dragState.mode === 'pan') {
      this.overlay.parentElement.style.cursor = this.tool === 'select' ? 'default' : 'crosshair';
      this.dragState = null;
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

  updateInspectorCache() {
    if (!this.settings.showRayInspector || !this.scene) {
      this.inspectorCache = { rays: [], hits: [] };
      return;
    }
    this.inspectorCache = traceInspectorRays(this.scene, this.width, this.height, 18, this.getWorldBounds());
  }

  updateTooltip(screenX, screenY, wx, wy) {
    let best = null, bestD = 18 / this.cam.zoom;
    for (const h of this.inspectorCache.hits) {
      const d = Math.hypot(wx - h.x, wy - h.y);
      if (d < bestD) { bestD = d; best = h; }
    }
    if (!best) {
      this.tooltip.style.display = 'none';
      return;
    }
    this.tooltip.style.display = 'block';
    this.tooltip.style.left = `${Math.min(this.width - 150, screenX + 14)}px`;
    this.tooltip.style.top = `${Math.max(10, screenY - 48)}px`;
    this.tooltip.innerHTML =
      `<b>${best.tir ? 'Total Internal Refl.' : best.kind}</b><br>` +
      `θ<sub>i</sub> = ${best.angleDeg.toFixed(1)}°<br>` +
      `n: ${best.n1.toFixed(2)} → ${best.n2.toFixed(2)}`;
  }

  // ---- Live Sensor Screen Spectrum Plotter ----
  drawSensorPlot() {
    const sensors = this.scene?.segments?.filter((s) => s.sensor) || [];
    if (!sensors.length) {
      this.sensorCard.style.display = 'none';
      return;
    }
    this.sensorCard.style.display = 'block';
    const target = (this.selected?.kind === 'segment' && sensors.find((s) => s.id === this.selected.id)) || sensors[0];
    const data = this.lastSensorData?.[target.id];
    const ctx = this.sensorCtx;
    const W = this.sensorCanvas.width;
    const H = this.sensorCanvas.height;
    ctx.clearRect(0, 0, W, H);

    ctx.strokeStyle = 'rgba(255,255,255,0.08)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, H * 0.5); ctx.lineTo(W, H * 0.5);
    ctx.moveTo(W * 0.5, 0); ctx.lineTo(W * 0.5, H);
    ctx.stroke();

    if (!data || !data.length) {
      this.sensorMeta.textContent = 'Waiting…';
      return;
    }
    const bins = data.length / 3;
    let maxV = 1e-6;
    let peakIdx = 0;
    let peakLum = 0;
    for (let i = 0; i < bins; i++) {
      const r = data[i * 3], g = data[i * 3 + 1], b = data[i * 3 + 2];
      maxV = Math.max(maxV, r, g, b);
      const lum = r + g + b;
      if (lum > peakLum) { peakLum = lum; peakIdx = i; }
    }
    this.sensorMeta.textContent = peakLum > 1e-4 ? `Peak ${Math.round((peakIdx / (bins - 1)) * 100)}%` : 'No hits';

    const drawChannel = (offset, stroke, fill) => {
      ctx.beginPath();
      for (let i = 0; i < bins; i++) {
        const x = (i / (bins - 1)) * W;
        const y = H - 3 - (data[i * 3 + offset] / maxV) * (H - 8);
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
    const minWX = this.cam.x;
    const minWY = this.cam.y;
    const maxWX = minWX + this.width / z;
    const maxWY = minWY + this.height / z;
    const startX = Math.floor(minWX / step) * step;
    const startY = Math.floor(minWY / step) * step;
    const major = step * 4;

    ctx.save();
    ctx.lineWidth = 1;
    // Minor grid lines
    ctx.strokeStyle = 'rgba(255,255,255,0.045)';
    ctx.beginPath();
    for (let wx = startX; wx <= maxWX; wx += step) {
      const sx = Math.round((wx - minWX) * z) + 0.5;
      ctx.moveTo(sx, 0);
      ctx.lineTo(sx, this.height);
    }
    for (let wy = startY; wy <= maxWY; wy += step) {
      const sy = Math.round((wy - minWY) * z) + 0.5;
      ctx.moveTo(0, sy);
      ctx.lineTo(this.width, sy);
    }
    ctx.stroke();

    // Major grid lines
    ctx.strokeStyle = 'rgba(255,255,255,0.095)';
    ctx.beginPath();
    for (let wx = Math.floor(minWX / major) * major; wx <= maxWX; wx += major) {
      const sx = Math.round((wx - minWX) * z) + 0.5;
      ctx.moveTo(sx, 0);
      ctx.lineTo(sx, this.height);
    }
    for (let wy = Math.floor(minWY / major) * major; wy <= maxWY; wy += major) {
      const sy = Math.round((wy - minWY) * z) + 0.5;
      ctx.moveTo(0, sy);
      ctx.lineTo(this.width, sy);
    }
    ctx.stroke();

    // World origin axes (subtle blue crosshair)
    ctx.strokeStyle = 'rgba(108, 142, 255, 0.28)';
    ctx.beginPath();
    if (minWX <= 0 && maxWX >= 0) {
      const ox = Math.round(-minWX * z) + 0.5;
      ctx.moveTo(ox, 0); ctx.lineTo(ox, this.height);
    }
    if (minWY <= 0 && maxWY >= 0) {
      const oy = Math.round(-minWY * z) + 0.5;
      ctx.moveTo(0, oy); ctx.lineTo(this.width, oy);
    }
    ctx.stroke();
    ctx.restore();
  }

  // ---- Overlay Canvas Drawing ----
  drawOverlay() {
    const ctx = this.oCtx;
    ctx.clearRect(0, 0, this.width, this.height);
    if (!this.scene) return;

    if (this.settings.showGrid) this.drawGrid(ctx);

    const z = this.cam.zoom;
    const invZ = 1 / z;
    ctx.save();
    ctx.translate(-this.cam.x * z, -this.cam.y * z);
    ctx.scale(z, z);

    if (this.settings.showRayInspector) {
      ctx.save();
      ctx.lineWidth = 1.25 * invZ;
      for (const ray of this.inspectorCache.rays) {
        if (ray.pts.length < 2) continue;
        const [r, g, b] = ray.color.map((v) => Math.round(v * 255));
        ctx.strokeStyle = `rgba(${r},${g},${b},0.72)`;
        ctx.beginPath();
        ctx.moveTo(ray.pts[0].x, ray.pts[0].y);
        for (let i = 1; i < ray.pts.length; i++) ctx.lineTo(ray.pts[i].x, ray.pts[i].y);
        ctx.stroke();
      }
      ctx.strokeStyle = 'rgba(255, 220, 110, 0.55)';
      ctx.lineWidth = invZ;
      for (const h of this.inspectorCache.hits) {
        ctx.beginPath();
        ctx.moveTo(h.x - h.nx * 7 * invZ, h.y - h.ny * 7 * invZ);
        ctx.lineTo(h.x + h.nx * 10 * invZ, h.y + h.ny * 10 * invZ);
        ctx.stroke();
        ctx.fillStyle = h.tir ? '#ff6b6b' : '#ffd86b';
        ctx.beginPath();
        ctx.arc(h.x, h.y, 2 * invZ, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    }

    const showHandles = this.multiSelected.length <= 1;

    if (this.settings.showOutlines) {
      for (const s of this.scene.segments) {
        const isSel = this.isRefSelected('segment', s.id);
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
        ctx.moveTo(s.x0, s.y0);
        ctx.lineTo(s.x1, s.y1);
        ctx.stroke();
        if (isSel && showHandles) {
          this.drawHandle(ctx, s.x0, s.y0);
          this.drawHandle(ctx, s.x1, s.y1);
          this.drawRotHandle(ctx, s);
        }
        ctx.restore();
      }

      for (const m of this.scene.mirrors) {
        const pts = parabolicMirrorPoints(m, 64);
        if (!pts) continue;
        const isSel = this.isRefSelected('mirror', m.id);
        ctx.save();
        ctx.strokeStyle = isSel ? '#6c8eff' : 'rgba(255, 235, 190, 0.58)';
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
        const v = prismVertices(p);
        if (!v) continue;
        const isSel = this.isRefSelected('prism', p.id);
        ctx.save();
        ctx.strokeStyle = isSel ? '#6c8eff' : 'rgba(220, 235, 255, 0.55)';
        ctx.fillStyle = 'rgba(180, 210, 255, 0.05)';
        ctx.lineWidth = (isSel ? 2.2 : 1.3) * invZ;
        ctx.beginPath();
        ctx.moveTo(v[0].x, v[0].y);
        ctx.lineTo(v[1].x, v[1].y);
        ctx.lineTo(v[2].x, v[2].y);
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
        const isSel = this.isRefSelected('lens', l.id);
        this.drawLensOutline(ctx, l, isSel);
        if (isSel && showHandles) {
          this.drawHandle(ctx, l.x0, l.y0);
          this.drawHandle(ctx, l.x1, l.y1);
          this.drawRotHandle(ctx, l);
          this.drawFocusHandle(ctx, 'lens', l);
        }
      }

      for (const c of this.scene.circles) {
        const isSel = this.isRefSelected('circle', c.id);
        ctx.save();
        ctx.strokeStyle = isSel ? '#6c8eff' : 'rgba(220, 240, 255, 0.52)';
        ctx.fillStyle = 'rgba(180, 220, 255, 0.04)';
        ctx.lineWidth = (isSel ? 2.2 : 1.3) * invZ;
        ctx.beginPath();
        ctx.arc(c.cx, c.cy, c.r, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
        if (isSel && showHandles) this.drawHandle(ctx, c.cx + c.r, c.cy);
        ctx.restore();
      }
    }

    // Light indicators (hidden cleanly when deselected)
    for (const l of this.scene.lights) {
      const isSel = this.isRefSelected('light', l.id);
      const isHover = this.hoverLightId === l.id;
      const showDot = isSel || isHover || (this.tool === 'light' && this.settings.showOutlines);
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

    if (this.boxSelect) {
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

  drawLensOutline(ctx, lens, isSel) {
    const dx = lens.x1 - lens.x0, dy = lens.y1 - lens.y0;
    const L = Math.hypot(dx, dy);
    if (L <= 0.5) return;
    const cx = (lens.x0 + lens.x1) * 0.5, cy = (lens.y0 + lens.y1) * 0.5;
    const angle = Math.atan2(-dx, dy);
    const a = Math.max(L * 0.5, lens.r ?? 12);
    const f = lens.f ?? 800;
    const tt = Math.min(a, a * Math.min(1, Math.abs(f) / 2500));
    const isPlano = lens.shape === 'plano';
    const invZ = 1 / this.cam.zoom;

    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate(angle);
    ctx.strokeStyle = isSel ? '#6c8eff' : 'rgba(220, 235, 255, 0.5)';
    ctx.fillStyle = 'rgba(180, 215, 255, 0.05)';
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
    const elapsed = Math.max(0.05, (performance.now() - this.startTime) * 1e-3);
    const speed = Math.round(this.raysTraced / elapsed);
    const objCount =
      this.scene.segments.length +
      this.scene.lenses.length +
      this.scene.prisms.length +
      this.scene.mirrors.length +
      this.scene.circles.length;
    document.getElementById('statRays').textContent = this.raysTraced.toLocaleString();
    document.getElementById('statSpeed').textContent = speed.toLocaleString();
    document.getElementById('statFPS').textContent = String(this.lastFPS);
    document.getElementById('statRenderMs').textContent = String(this.lastRenderMs);
    document.getElementById('statObjs').textContent = String(objCount);
  }
}

window.addEventListener('DOMContentLoaded', () => {
  window.photonLab = new PhotonLabApp();
});
