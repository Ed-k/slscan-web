// Browser front end: webcam via getUserMedia, patterns in popup windows that
// go fullscreen on the LCD / projector, and everything else in WebAssembly.
//
// Add ?sim=<profile> (ideal | realistic) to use simulated hardware instead,
// with optional &scale=0.5 (camera resolution) and &samples=2 (render quality).

import init, { Scanner, SimRig } from './pkg/slscan_web.js';
import { Viewer, parsePly } from './viewer.js';

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const SIM = params.get('sim');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const yieldUI = () => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));

function log(msg) {
  const el = $('log');
  el.textContent += msg + '\n';
  el.scrollTop = el.scrollHeight;
  console.log(msg);
}

function status(msg, progress) {
  $('status').textContent = msg;
  if (progress !== undefined) $('progress').value = progress;
}

let scanner = null;
let sim = null;
let camera = null;
let busy = false;
let lastFrame = null; // { gray, w, h }
let corners = null;
const popups = {}; // 'lcd' | 'projector' -> Window

// ---------------------------------------------------------------- cameras

function toGray(rgba, n) {
  const g = new Uint8Array(n);
  for (let i = 0, j = 0; i < n; i++, j += 4) {
    g[i] = (rgba[j] * 77 + rgba[j + 1] * 150 + rgba[j + 2] * 29) >> 8;
  }
  return g;
}

class Webcam {
  static async open(deviceId, w, h) {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: {
        deviceId: deviceId ? { exact: deviceId } : undefined,
        width: { ideal: w },
        height: { ideal: h },
        frameRate: { ideal: 30 },
      },
    });
    const video = $('video');
    video.srcObject = stream;
    await video.play();
    const [vw, vh] = [video.videoWidth, video.videoHeight];
    if (vw !== w || vh !== h) {
      stream.getTracks().forEach((t) => t.stop());
      throw new Error(
        `the camera delivers ${vw}x${vh}, but rig.json says ${w}x${h}. ` +
          `Set the camera resolution in the rig settings to ${vw}x${vh} (or pick another camera).`,
      );
    }
    return new Webcam(video, stream.getVideoTracks()[0], w, h);
  }

  constructor(video, track, w, h) {
    this.video = video;
    this.track = track;
    this.w = w;
    this.h = h;
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    this.ctx = c.getContext('2d', { willReadFrequently: true });
  }

  nextFrame() {
    return new Promise((r) => this.video.requestVideoFrameCallback(() => r()));
  }

  read() {
    this.ctx.drawImage(this.video, 0, 0);
    return toGray(this.ctx.getImageData(0, 0, this.w, this.h).data, this.w * this.h);
  }

  // A frame that started after this call: skip the first new frame, which
  // may have been exposing already.
  async grab() {
    await this.nextFrame();
    await this.nextFrame();
    return this.read();
  }

  capabilities() {
    return this.track.getCapabilities ? this.track.getCapabilities() : {};
  }

  async lock() {
    const caps = this.capabilities();
    const s = this.track.getSettings();
    const adv = {};
    if (caps.exposureMode?.includes('manual')) {
      adv.exposureMode = 'manual';
      if (s.exposureTime) adv.exposureTime = s.exposureTime;
    }
    if (caps.whiteBalanceMode?.includes('manual')) {
      adv.whiteBalanceMode = 'manual';
      if (s.colorTemperature) adv.colorTemperature = s.colorTemperature;
    }
    if (caps.focusMode?.includes('manual')) {
      adv.focusMode = 'manual';
      if (s.focusDistance != null) adv.focusDistance = s.focusDistance;
    }
    if (!Object.keys(adv).length) {
      log("This browser doesn't expose manual exposure for this camera. Lock exposure in the camera's own settings app, or use the native `slscan capture` tool.");
      return;
    }
    await this.track.applyConstraints({ advanced: [adv] });
    log('locked: ' + JSON.stringify(adv));
    if (caps.exposureTime) {
      const r = $('exposure');
      r.min = caps.exposureTime.min;
      r.max = caps.exposureTime.max;
      r.step = caps.exposureTime.step || 1;
      r.value = this.track.getSettings().exposureTime ?? r.min;
      $('exposure-value').textContent = r.value;
      $('exposure-row').hidden = false;
    }
  }

  async setExposure(v) {
    await this.track.applyConstraints({ advanced: [{ exposureMode: 'manual', exposureTime: v }] });
  }
}

// Simulated camera: returns the simulator's image of whichever pattern was
// "on screen" `latency` ms before the frame, at a fixed frame period.
class SimCamera {
  constructor(simRig, w, h) {
    this.sim = simRig;
    this.w = w;
    this.h = h;
    this.latency = 40;
    this.period = 16;
    this.shown = [];
    this.white = 0;
  }
  noteShown(i) {
    this.shown.push([performance.now(), i]);
    if (this.shown.length > 1000) this.shown.splice(0, 500);
  }
  async grab() {
    await sleep(this.period);
    const t = performance.now() - this.latency;
    let p = this.white;
    for (const [ts, i] of this.shown) if (ts <= t) p = i;
    return this.sim.frame(p);
  }
}

// ---------------------------------------------------------------- displays

function openPopup(target) {
  const [w, h] = scanner.target_size(target === 'lcd' ? 'lcd' : 'board');
  const win = window.open(
    `display.html?role=${target === 'lcd' ? 'LCD' : 'projector'}`,
    `slscan-${target}`,
    `popup,width=${Math.round(w / 2)},height=${Math.round(h / 2)}`,
  );
  if (!win) {
    log('the popup was blocked: allow popups for this page');
    return;
  }
  popups[target] = win;
  log(`opened the ${target} window: drag it to the ${target === 'lcd' ? 'LCD' : 'projector'} and click it to go fullscreen`);
}

// A function that shows pattern i of a stage and resolves once it is on screen.
function patternShower(stage) {
  if (sim) return async (i) => camera.noteShown(i);
  const target = scanner.target_name(stage);
  const win = popups[target];
  if (!win || win.closed || !win.slscan) {
    throw new Error(`open the ${target} window first (and make it fullscreen on the ${target})`);
  }
  const [tw, th] = scanner.target_size(stage);
  const [pw, ph] = win.slscan.size();
  if (pw !== tw || ph !== th) {
    throw new Error(
      `the ${target} window is ${pw}x${ph} device pixels but rig.json says ${tw}x${th}. ` +
        `Make it fullscreen on the ${target}, at native resolution and 100 % scaling (devicePixelRatio ${win.slscan.dpr()}).`,
    );
  }
  if (!win.slscan.fullscreen()) log(`warning: the ${target} window is not fullscreen`);
  return async (i) => {
    const rgba = scanner.pattern_rgba(stage, i);
    await win.slscan.show(rgba, tw, th);
  };
}

async function showIdle(stage) {
  try {
    const idle = scanner.plain_pattern(stage, stage === 'sheet');
    await patternShower(stage)(idle);
  } catch {
    // no window yet
  }
}

// ---------------------------------------------------------------- capture

async function captureStack(stage) {
  if (!camera) throw new Error('start the camera first');
  const show = patternShower(stage);
  const seq = scanner.sequencer(stage);
  const [w, h] = scanner.camera_size();
  let frame;
  for (;;) {
    const a = seq.next(frame, performance.now());
    frame = undefined;
    status(`capturing ${stage}`, seq.progress());
    if (a.startsWith('show:')) await show(Number(a.slice(5)));
    else if (a.startsWith('wait:')) await sleep(Number(a.slice(5)));
    else if (a === 'grab') {
      frame = await camera.grab();
      lastFrame = { gray: frame, w, h };
    } else if (a === 'done') break;
    else throw new Error(a.slice(7));
  }
  const r = seq.finish(w, h);
  const meta = JSON.parse(r.meta());
  log(
    `  latency ${meta.latency_ms?.toFixed(0) ?? '?'} ms, settle ${meta.settle_ms.toFixed(0)} ms, motion ${meta.motion.toFixed(3)}`,
  );
  if (meta.motion > 0.05) {
    log('  warning: the first and last white images differ: something moved, or exposure is not locked');
  }
  return { frames: r.frames(), w, h, meta };
}

async function guarded(label, fn) {
  if (busy) return;
  busy = true;
  document.querySelectorAll('button').forEach((b) => (b.dataset.was = b.disabled, (b.disabled = true)));
  try {
    return await fn();
  } catch (e) {
    log(`${label}: ${e.message ?? e}`);
    status(`${label} failed`);
    throw e;
  } finally {
    busy = false;
    document.querySelectorAll('button').forEach((b) => (b.disabled = b.dataset.was === 'true'));
  }
}

function updateCounts() {
  document.querySelectorAll('.stage').forEach((el) => {
    el.querySelector('.count').textContent = scanner.count(el.dataset.stage);
  });
}

async function capture(stage) {
  return guarded('capture', async () => {
    if (sim) {
      const n = sim.pose_count(stage);
      const pose = stage === 'scan' ? Number($('sim-scene').value) : scanner.count(stage) % n;
      status(`rendering simulated ${stage} pose ${pose + 1}...`, 0);
      await yieldUI();
      sim.prepare(stage, pose);
      camera.white = scanner.plain_pattern(stage, false);
    }
    log(`capturing ${stage} pose ${scanner.count(stage) + 1}`);
    const cap = await captureStack(stage);
    status('decoding...', 1);
    await yieldUI();
    let summary;
    try {
      summary = JSON.parse(scanner.add_capture(stage, cap.frames, cap.w, cap.h));
    } finally {
      showIdle(stage);
    }
    log(`  ${summary.decoded_pixels} pixels decoded${summary.corners ? `, ${summary.corners} corners` : ''}`);
    updateCounts();
    status('Idle', 0);
    return summary;
  });
}

// ---------------------------------------------------------------- results

function truth() {
  return sim ? JSON.parse(sim.truth_json()) : null;
}

function showResult(title, obj, extra = '') {
  $('results').textContent = `${title}\n${extra}${JSON.stringify(obj, null, 1).slice(0, 1500)}`;
}

async function calibrateCamera() {
  return guarded('camera calibration', async () => {
    status('calibrating camera...');
    await yieldUI();
    const r = JSON.parse(scanner.calibrate_camera());
    const l = r.lens;
    log(
      `camera: fx ${l.fx.toFixed(2)} fy ${l.fy.toFixed(2)} cx ${l.cx.toFixed(2)} cy ${l.cy.toFixed(2)}, ` +
        `residual ${r.rms_px.toFixed(3)} px, glass ${r.glass_thickness.toFixed(3)} mm`,
    );
    showResult('Camera', r);
    status('Idle');
    return r;
  });
}

async function measureSquare() {
  return guarded('square measurement', async () => {
    status('measuring the square size...');
    await yieldUI();
    const r = JSON.parse(scanner.measure_square());
    if (r.measurement) {
      const radio = document.querySelector('input[name="square-mode"][value="lcd"]');
      radio.checked = true;
      radio.dispatchEvent(new Event('change'));
    }
    let extra = '';
    const t = truth();
    if (t) extra = `error vs simulation truth: ${(100 * (r.square / t.square - 1)).toFixed(4)} %\n`;
    log(`square size ${r.square.toFixed(4)} mm (${r.source}) ${extra.trim()}`);
    showResult('Square size', r, extra);
    status('Idle');
    return r;
  });
}

function squareMode() {
  return document.querySelector('input[name="square-mode"]:checked').value;
}

function useEnteredSquare() {
  const mm = Number($('square-mm').value);
  const r = JSON.parse(scanner.set_square(mm));
  const t = truth();
  const extra = t ? ` (error vs simulation truth: ${(100 * (r.square / t.square - 1)).toFixed(4)} %)` : '';
  log(`square size ${r.square.toFixed(4)} mm, entered${extra}`);
  return r;
}

async function calibrateProjector() {
  return guarded('projector calibration', async () => {
    if (squareMode() === 'entered') useEnteredSquare();
    else if (!JSON.parse(scanner.calibration_json()).square?.measurement) {
      throw new Error('measure the square size on the LCD first, or choose "Enter it"');
    }
    status('calibrating projector...');
    await yieldUI();
    const r = JSON.parse(scanner.calibrate_projector());
    const p = r.rig.projector;
    let extra = '';
    const t = truth();
    if (t) extra = `scale error vs simulation truth: ${(100 * (r.baseline_mm / t.baseline_mm - 1)).toFixed(4)} %\n`;
    log(
      `projector: fx ${p.fx.toFixed(1)} fy ${p.fy.toFixed(1)} cx ${p.cx.toFixed(1)} cy ${p.cy.toFixed(1)}, ` +
        `baseline ${r.baseline_mm.toFixed(2)} mm, residual ${r.rms_projector_px.toFixed(3)} px ${extra.trim()}`,
    );
    showResult('Projector', r, extra);
    status('Idle');
    return r;
  });
}

function download(name, data, type) {
  const url = URL.createObjectURL(new Blob([data], { type }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.textContent = name;
  a.className = 'download';
  return a;
}

async function scan() {
  return guarded('scan', async () => {
    const name = sim ? $('sim-scene').selectedOptions[0].textContent : $('scan-name').value || 'scan';
    if (sim) {
      status('rendering simulated scene...', 0);
      await yieldUI();
      sim.prepare('scan', Number($('sim-scene').value));
      camera.white = scanner.plain_pattern('scan', false);
    }
    log(`scanning ${name}`);
    const cap = await captureStack('scan');
    status('triangulating...', 1);
    await yieldUI();
    const r = scanner.scan(cap.frames, cap.w, cap.h);
    showIdle('scan');
    log(`  ${r.points} points, ${r.triangles} triangles`);
    drawDepth(r, cap.w, cap.h);
    const mesh = r.mesh_ply();
    const i = addModel(name, mesh);
    const out = $('scan-out');
    const row = document.createElement('div');
    row.className = 'row';
    const view = document.createElement('button');
    view.textContent = 'View';
    view.onclick = () => showModel(i);
    row.append(
      `${name}: ${r.points} points `,
      view,
      download(`${name}-points.ply`, r.ply(), 'application/octet-stream'),
      download(`${name}-mesh.ply`, mesh, 'application/octet-stream'),
    );
    out.prepend(row);
    status('Idle', 0);
    return r.points;
  });
}

// ---------------------------------------------------------------- preview

const preview = $('preview');
const pctx = preview.getContext('2d');
let depthUntil = 0;

function drawGray(gray, w, h) {
  if (preview.width !== w || preview.height !== h) {
    preview.width = w;
    preview.height = h;
  }
  const img = pctx.createImageData(w, h);
  const d = img.data;
  for (let i = 0, j = 0; i < gray.length; i++, j += 4) {
    const g = gray[i];
    if (g >= 250) {
      d[j] = 255;
      d[j + 1] = 0;
      d[j + 2] = 0;
    } else {
      d[j] = d[j + 1] = d[j + 2] = g;
    }
    d[j + 3] = 255;
  }
  pctx.putImageData(img, 0, 0);
  if (corners && $('show-corners').checked) {
    pctx.strokeStyle = '#2f2';
    pctx.lineWidth = Math.max(1, w / 640);
    const s = 5 * pctx.lineWidth;
    pctx.beginPath();
    for (let k = 0; k < corners.length; k += 2) {
      const [x, y] = [corners[k], corners[k + 1]];
      pctx.moveTo(x - s, y);
      pctx.lineTo(x + s, y);
      pctx.moveTo(x, y - s);
      pctx.lineTo(x, y + s);
    }
    pctx.stroke();
  }
}

function drawDepth(r, w, h) {
  const px = r.pixels();
  const z = r.depth();
  if (!px.length) return;
  let lo = Infinity;
  let hi = -Infinity;
  for (const v of z) {
    lo = Math.min(lo, v);
    hi = Math.max(hi, v);
  }
  preview.width = w;
  preview.height = h;
  const img = pctx.createImageData(w, h);
  const d = img.data;
  for (let i = 3; i < d.length; i += 4) d[i] = 255;
  for (let k = 0; k < px.length; k++) {
    const t = (z[k] - lo) / Math.max(1e-6, hi - lo);
    const j = px[k] * 4;
    d[j] = 255 * (1 - t);
    d[j + 1] = 120 + 100 * (1 - Math.abs(t - 0.5) * 2);
    d[j + 2] = 255 * t;
  }
  pctx.putImageData(img, 0, 0);
  depthUntil = performance.now() + 8000;
}

let lastDetect = 0;
function previewLoop() {
  if (performance.now() > depthUntil) {
    if (!busy && camera && !sim) {
      lastFrame = { gray: camera.read(), w: camera.w, h: camera.h };
    }
    if (lastFrame) {
      if (!busy && $('show-corners').checked && performance.now() - lastDetect > 1000) {
        lastDetect = performance.now();
        const c = scanner.detect_corners(lastFrame.gray, lastFrame.w, lastFrame.h);
        corners = c.length ? c : null;
      }
      drawGray(lastFrame.gray, lastFrame.w, lastFrame.h);
    }
  }
  setTimeout(previewLoop, 150);
}

// ---------------------------------------------------------------- 3D view

let viewer = null;
const models = []; // { name, bytes }

function addModel(name, bytes) {
  models.push({ name, bytes });
  const o = document.createElement('option');
  o.value = models.length - 1;
  o.textContent = name;
  $('view-model').append(o);
  showModel(models.length - 1);
  return models.length - 1;
}

function showModel(i) {
  if (!viewer) return;
  try {
    const m = parsePly(models[i].bytes);
    viewer.setModel(m);
    $('view-model').value = i;
    $('view-empty').hidden = true;
    $('view-display').querySelector('[value="surface"]').disabled = !m.indices;
    $('view-color').querySelector('[value="shaded"]').disabled = !m.indices;
    $('view-color').querySelector('[value="photo"]').disabled = !m.colors;
  } catch (e) {
    log(`3D view: ${models[i].name}: ${e.message ?? e}`);
  }
}

function updateView() {
  const info = viewer?.info();
  $('view-display').value = viewer?.display ?? 'surface';
  $('view-color').value = viewer?.colorMode ?? 'shaded';
  $('view-psize-label').hidden = viewer?.display !== 'points';
  $('view-measure').setAttribute('aria-pressed', String(!!viewer?.measuring));
  $('viewer-wrap').classList.toggle('measuring', !!viewer?.measuring);
  const dist = $('view-distance');
  dist.hidden = !viewer?.measuring;
  if (viewer?.measuring) {
    dist.textContent =
      info?.distance != null ? `${info.distance.toFixed(2)} mm` : `click ${info?.picks.length ? 'a second' : 'a first'} point`;
  }
  if (!info) return;
  const [x, y, z] = info.size.map((v) => v.toFixed(0));
  $('view-info').textContent =
    `${info.points.toLocaleString()} points` +
    (info.triangles ? `, ${info.triangles.toLocaleString()} triangles` : '') +
    `; extent ${x} x ${y} x ${z} mm`;
}

function wireViewer() {
  try {
    viewer = new Viewer($('viewer'), updateView);
  } catch (e) {
    log(`3D view unavailable: ${e.message ?? e}`);
    return;
  }
  $('view-model').onchange = (e) => showModel(Number(e.target.value));
  $('view-display').onchange = (e) => viewer.set({ display: e.target.value });
  $('view-color').onchange = (e) => viewer.set({ colorMode: e.target.value });
  $('view-psize').oninput = (e) => viewer.set({ pointSize: Number(e.target.value) });
  $('view-measure').onclick = () => viewer.set({ measuring: !viewer.measuring });
  $('view-reset').onclick = () => viewer.resetView();
  $('view-full').onclick = () => {
    if (document.fullscreenElement) document.exitFullscreen();
    else $('viewer-wrap').requestFullscreen?.();
  };
  $('view-open').onchange = async (e) => {
    const f = e.target.files[0];
    e.target.value = '';
    if (f) addModel(f.name.replace(/\.ply$/i, ''), new Uint8Array(await f.arrayBuffer()));
  };
  updateView();
}

// ---------------------------------------------------------------- setup

function setRig(json) {
  scanner = new Scanner(json);
  $('rig').value = scanner.rig_json();
  updateCounts();
  showSizes(true);
}

// Fill the LCD-size and square-size fields from the rig settings.
function showSizes(square) {
  const rig = JSON.parse(scanner.rig_json());
  const { width_px: w, height_px: h, pitch } = rig.lcd;
  $('lcd-pitch').textContent = `${w}x${h} px, pitch ${pitch.toFixed(5)} mm`;
  if ($('lcd-size-unit').value === 'in') $('lcd-size').value = ((pitch * Math.hypot(w, h)) / 25.4).toFixed(1);
  else $('lcd-size').value = (pitch * w).toFixed(1);
  $('lcd-size').dataset.shown = $('lcd-size').value;
  if (!square) return;
  const { nx } = rig.board;
  $('square-mm').value = rig.board.square;
  $('ruler-n').value = nx % 2 === 0 ? nx - 2 : nx;
  $('ruler-hint').textContent = $('ruler-n').value;
  $('ruler-mm').value = '';
}

async function startWebcam() {
  return guarded('camera', async () => {
    const [w, h] = scanner.camera_size();
    camera = await Webcam.open($('camera-select').value, w, h);
    const caps = camera.capabilities();
    log(
      `camera started at ${w}x${h}; manual controls: ` +
        ['exposureMode', 'whiteBalanceMode', 'focusMode']
          .filter((k) => caps[k]?.includes('manual'))
          .join(', ') || 'none',
    );
    $('camera-lock').disabled = false;
    $('camera-lock').dataset.was = 'false';
    const devices = await navigator.mediaDevices.enumerateDevices();
    const sel = $('camera-select');
    const current = camera.track.getSettings().deviceId;
    sel.innerHTML = '';
    for (const d of devices.filter((d) => d.kind === 'videoinput')) {
      const o = document.createElement('option');
      o.value = d.deviceId;
      o.textContent = d.label || d.deviceId.slice(0, 8);
      o.selected = d.deviceId === current;
      sel.append(o);
    }
  });
}

function wire() {
  document.querySelectorAll('.stage').forEach((el) => {
    const stage = el.dataset.stage;
    el.querySelector('.capture').onclick = () => capture(stage).catch(() => {});
    el.querySelector('.undo').onclick = () => {
      scanner.remove_last(stage);
      updateCounts();
    };
  });
  $('solve-camera').onclick = () => calibrateCamera().catch(() => {});
  $('solve-square').onclick = () => measureSquare().catch(() => {});
  $('solve-projector').onclick = () => calibrateProjector().catch(() => {});
  $('scan-btn').onclick = () => scan().catch(() => {});
  $('camera-start').onclick = () => startWebcam().catch(() => {});
  $('camera-lock').onclick = () => camera?.lock().catch((e) => log(`lock: ${e.message}`));
  $('exposure').oninput = (e) => {
    $('exposure-value').textContent = e.target.value;
    camera?.setExposure(Number(e.target.value)).catch((err) => log(`exposure: ${err.message}`));
  };
  $('open-lcd').onclick = () => openPopup('lcd');
  $('open-projector').onclick = () => openPopup('projector');
  $('rig-apply').onclick = () => {
    try {
      setRig($('rig').value);
      log('rig settings applied');
    } catch (e) {
      log(`rig settings: ${e.message ?? e}`);
    }
  };
  $('lcd-size-unit').onchange = () => showSizes(false);
  $('lcd-size-set').onclick = () => {
    try {
      const rig = JSON.parse(scanner.rig_json());
      const { width_px: w, height_px: h } = rig.lcd;
      if ($('lcd-size').value === $('lcd-size').dataset.shown) return; // unchanged
      const size = Number($('lcd-size').value);
      if (!(size > 0)) throw new Error('enter the screen size');
      const pitch = $('lcd-size-unit').value === 'in' ? (size * 25.4) / Math.hypot(w, h) : size / w;
      const had = scanner.count('lcd') + scanner.count('sheet');
      rig.lcd.pitch = Number(pitch.toFixed(6));
      setRig(JSON.stringify(rig));
      log(`LCD pitch set to ${rig.lcd.pitch} mm${had ? '; LCD captures cleared, capture them again' : ''}`);
    } catch (e) {
      log(`LCD size: ${e.message ?? e}`);
    }
  };
  document.querySelectorAll('input[name="square-mode"]').forEach((r) => {
    r.onchange = () => {
      const lcd = squareMode() === 'lcd';
      $('square-lcd').hidden = !lcd;
      $('square-entered').hidden = lcd;
    };
  });
  const fromRuler = () => {
    const mm = Number($('ruler-mm').value);
    const n = Number($('ruler-n').value);
    if (mm > 0 && n > 0) $('square-mm').value = (mm / n).toFixed(4);
  };
  $('ruler-mm').oninput = fromRuler;
  $('ruler-n').oninput = fromRuler;
  $('board-pdf').onclick = () => {
    try {
      const pdf = scanner.checkerboard_pdf($('paper').value);
      download(`checkerboard-${$('paper').value}.pdf`, pdf, 'application/pdf').click();
    } catch (e) {
      log(`checkerboard: ${e.message ?? e}`);
    }
  };
  $('save-cal').onclick = () => {
    const a = download('calibration.json', scanner.calibration_json(), 'application/json');
    a.click();
  };
  $('load-cal').onchange = async (e) => {
    const f = e.target.files[0];
    if (!f) return;
    try {
      scanner.load_calibration(await f.text());
      log(`loaded ${f.name}`);
    } catch (err) {
      log(`load calibration: ${err.message ?? err}`);
    }
  };
}

async function main() {
  await init();
  wire();
  wireViewer();
  if (SIM) {
    const scale = Number(params.get('scale') || 0.5);
    const samples = Number(params.get('samples') || 2);
    sim = new SimRig(SIM, scale, samples);
    const rig = JSON.parse(sim.rig_json());
    // The simulated camera responds quickly: shorter waits.
    rig.capture.settle_ms = 30;
    rig.capture.level_wait_ms = 150;
    setRig(JSON.stringify(rig));
    const [w, h] = scanner.camera_size();
    camera = new SimCamera(sim, w, h);
    $('mode').textContent = `Simulated hardware: ${SIM} profile, camera ${w}x${h}`;
    $('real-hw').hidden = true;
    $('sim-hw').hidden = false;
    $('scan-name').parentElement.hidden = true;
    const sel = $('sim-scene');
    sel.hidden = false;
    sim.scan_names().forEach((n, i) => {
      const o = document.createElement('option');
      o.value = i;
      o.textContent = n;
      sel.append(o);
    });
  } else {
    setRig(Scanner.default_rig_json());
    $('mode').textContent = 'Webcam + LCD + projector';
  }
  log('ready');
  previewLoop();
}

window.slscanApp = {
  capture, calibrateCamera, measureSquare, calibrateProjector, scan, truth, log, setRig,
  addModel, showModel, get viewer() { return viewer; },
};
main().catch((e) => log(`startup failed: ${e.message ?? e}`));
