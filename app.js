// Browser front end: webcam via getUserMedia, patterns in popup windows that
// go fullscreen on the LCD / projector, and everything else in WebAssembly.
//
// Add ?sim=<profile> (ideal | realistic) to use simulated hardware instead,
// with optional &scale=0.5 (camera resolution) and &samples=2 (render quality).

import init, { Scanner, SimRig, reject_names } from './pkg/slscan_web.js';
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

  // Let auto exposure settle on `showWhite` (the target lit white), then
  // lock it, once per target (LCD or projector: they differ in brightness).
  // Leaves a lock the user set (button or slider) alone.
  async autoLock(target, showWhite) {
    if (this.lockedFor === 'user' || this.lockedFor === target) return;
    const caps = this.capabilities();
    if (!caps.exposureMode?.includes('manual')) return;
    if (caps.exposureMode.includes('continuous')) {
      await this.track.applyConstraints({ advanced: [{ exposureMode: 'continuous' }] });
    }
    await showWhite();
    log(`setting the exposure for the ${target}: auto exposure on a white screen for 2 s, then locked`);
    await sleep(2000);
    await this.lock(target);
  }

  async lock(by = 'user') {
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
    this.lockedFor = by;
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
    this.lockedFor = 'user';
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
  if (!sim && camera.autoLock) {
    await camera.autoLock(scanner.target_name(stage), () => show(scanner.plain_pattern(stage, false)));
  }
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
    `  latency ${meta.latency_ms?.toFixed(0) ?? '?'} ms, settle ${meta.settle_ms.toFixed(0)} ms, motion ${meta.motion.toFixed(3)}` +
      (meta.regrabs ? `, ${meta.regrabs} late frame(s) grabbed again` : ''),
  );
  for (const w of meta.warnings) log(`  warning: ${w}`);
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
    const pose = scanner.count(stage) + 1;
    const keepMaps = (failed) => {
      const m = scanner.take_last_maps();
      if (!m) return null;
      return addMapScan(`${stage} pose ${pose}${failed ? ' (failed)' : ''}`, m, cap, stage);
    };
    try {
      summary = JSON.parse(scanner.add_capture(stage, cap.frames, cap.w, cap.h));
      const i = keepMaps(false);
      if (i != null) logCapture(mapScans[i].stats);
    } catch (e) {
      // Show the image the checkerboard was looked for in.
      const i = keepMaps(true);
      if (i != null) logCapture(mapScans[i].stats);
      if (i != null) {
        const names = mapScans[i].names;
        const k = names.indexOf(stage === 'sheet' ? 'black' : 'white');
        showMaps(i, 'frame', k);
        log(`  Maps shows this capture: the ${names[k]} frame (red: saturated), and its decoded u and v`);
      }
      throw e;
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
    log(`  camera pixels: ${r.summary}`);
    drawDepth(r, cap.w, cap.h);
    const mi = addMapScan(name, r, cap);
    {
      const st = mapScans[mi].stats;
      const q = (x, d = 0) => (x ? `${x.p1.toFixed(d)}..${x.p99.toFixed(d)}` : 'none');
      log(
        `  u ${q(st.u)} of ${st.projector_size[0]}, v ${q(st.v)} of ${st.projector_size[1]} px; ` +
          `epipolar median ${st.epipolar_px ? st.epipolar_px.median.toFixed(3) : '?'} px; depth ${q(st.kept_depth_mm)} mm (1-99 %)`,
      );
      logCapture(st);
      for (const w of describeStats(mapScans[mi])) log(`  warning: ${w}`);
    }
    const mesh = r.mesh_ply();
    const i = addModel(name, mesh);
    const out = $('scan-out');
    const row = document.createElement('div');
    row.className = 'row';
    const view = document.createElement('button');
    view.textContent = 'View';
    view.onclick = () => showModel(i);
    const maps = document.createElement('button');
    maps.textContent = 'Maps';
    maps.title = 'Decoded projector column and row, depth, epipolar error and captured frames, per camera pixel';
    maps.onclick = () => showMaps(mi, 'u');
    const why = document.createElement('button');
    why.textContent = 'Why missing';
    why.title = 'Colour each camera pixel by why it has no 3D point';
    why.onclick = () => showMaps(mi, 'reason');
    row.append(
      `${name}: ${r.points} points `,
      view,
      maps,
      why,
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

// ---------------------------------------------------------------- scan maps

// Per scan: everything needed to show its intermediate results.
const mapScans = []; // { name, w, h, u, v, xyz, epi, reasons, white, black, frames, names, stats }
const KEEP_FRAMES = 3; // captured frames are large: keep them for the last few scans only

// Colours for ScanResult.reasons codes (see reject_names()).
const REASON_COLORS = [
  [60, 150, 80], // ok: has a point
  [25, 45, 110], // low contrast: not lit, or too dark
  [140, 90, 210], // darker than neighbour
  [235, 50, 50], // saturated
  [250, 150, 30], // weak modulation
  [245, 220, 60], // unwrap error
  [110, 110, 110], // eroded (edge of a region)
  [50, 195, 225], // epipolar
  [250, 100, 190], // depth jump
];
const NONE_RGB = [32, 32, 32];

// What the decoder saw in the captures themselves (brightness drift, phase
// steps that fit badly), to the log.
function logCapture(stats) {
  const c = stats.capture;
  if (!c) return;
  for (const l of c.lines) log(`  ${l}`);
  for (const w of c.warnings) log(`  warning: ${w}`);
}

// Per capture, in capture order: the camera's brightness (measured on the
// Gray-code pairs, interpolated for phase steps) and, for phase steps, how
// badly they fit the pixels' sinusoids (red: left out of the fit).
function drawTimeline(m) {
  const c = m.stats.capture;
  const cv = $('map-timeline');
  $('timeline').hidden = !c;
  if (!c) return;
  const dpr = window.devicePixelRatio || 1;
  const W = cv.clientWidth || 600;
  const H = 120;
  cv.width = W * dpr;
  cv.height = H * dpr;
  const ctx = cv.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, W, H);
  const n = m.names.length;
  const x = (k) => 34 + ((k + 0.5) / n) * (W - 40);
  // Top half: brightness, ±range.
  const g = c.frame_gain.map((v) => (v == null ? null : 100 * (v - 1)));
  const gr = Math.max(2, ...g.filter((v) => v != null).map(Math.abs));
  const top = (v) => 30 - (v / gr) * 24;
  ctx.font = '10px sans-serif';
  ctx.fillStyle = '#888';
  ctx.fillText(`+${gr.toFixed(1)}%`, 0, 10);
  ctx.fillText(`−${gr.toFixed(1)}%`, 0, 56);
  ctx.strokeStyle = '#bbb';
  ctx.beginPath();
  ctx.moveTo(34, top(0));
  ctx.lineTo(W - 6, top(0));
  ctx.stroke();
  ctx.strokeStyle = '#2a7fd4';
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  let started = false;
  g.forEach((v, k) => {
    if (v == null) return;
    if (started) ctx.lineTo(x(k), top(v));
    else ctx.moveTo(x(k), top(v));
    started = true;
  });
  ctx.stroke();
  ctx.fillStyle = '#2a7fd4';
  g.forEach((v, k) => {
    if (v != null && !m.names[k].startsWith('phase')) ctx.fillRect(x(k) - 1.5, top(v) - 1.5, 3, 3);
  });
  // Bottom half: phase step misfit.
  const f = c.step_misfit.map((v) => (v == null ? null : 100 * v));
  const fr = Math.max(10, ...f.filter((v) => v != null));
  const base = H - 14;
  ctx.fillStyle = '#888';
  ctx.fillText(`${fr.toFixed(0)}%`, 0, 72);
  ctx.fillText('0', 0, base);
  const bw = Math.max(2, (W - 40) / n - 1);
  f.forEach((v, k) => {
    if (v == null) return;
    ctx.fillStyle = c.dropped.includes(k) ? '#d33' : '#999';
    const hgt = (v / fr) * 50;
    ctx.fillRect(x(k) - bw / 2, base - hgt, bw, hgt);
  });
  ctx.fillStyle = '#666';
  ctx.fillText('capture order →', W - 90, H - 2);
  cv.onmousemove = (e) => {
    const rect = cv.getBoundingClientRect();
    const k = Math.floor(((e.clientX - rect.left - 34) / (rect.width - 40)) * n);
    if (k < 0 || k >= n) return;
    const parts = [`${k + 1}/${n}: ${m.names[k]}`];
    if (g[k] != null) parts.push(`brightness ${g[k] >= 0 ? '+' : ''}${g[k].toFixed(2)} %${m.names[k].startsWith('phase') ? ' (interpolated)' : ''}`);
    if (f[k] != null) parts.push(`misfit ${f[k].toFixed(1)} %${c.dropped.includes(k) ? ', left out of the fit' : ''}`);
    $('timeline-readout').textContent = parts.join(', ');
  };
}

// `r`: a ScanResult (scans) or CaptureMaps (calibration captures, which
// have no 3D points but may have checkerboard corners).
function addMapScan(name, r, cap, stage = 'scan') {
  const n = cap.w * cap.h;
  const fr = cap.frames;
  const names = scanner.pattern_names(stage);
  const iw = names.indexOf('white');
  const ib = names.indexOf('black');
  mapScans.push({
    name,
    w: cap.w,
    h: cap.h,
    u: r.u(),
    v: r.v(),
    stage,
    xyz: r.xyz ? r.xyz() : null,
    epi: r.epipolar ? r.epipolar() : null,
    corners: r.corners ? r.corners() : null,
    misfit: r.misfit(),
    reasons: r.reasons(),
    white: fr.slice(iw * n, (iw + 1) * n),
    black: fr.slice(ib * n, (ib + 1) * n),
    frames: fr,
    names,
    stats: JSON.parse(r.stats),
  });
  mapScans.forEach((m, k) => {
    if (k < mapScans.length - KEEP_FRAMES) m.frames = null;
  });
  const o = document.createElement('option');
  o.value = mapScans.length - 1;
  o.textContent = name;
  $('map-scan').append(o);
  lastMapOf[stage] = mapScans.length - 1;
  return mapScans.length - 1;
}

const lastMapOf = {}; // stage -> index of its latest entry

// Checkerboard corners over the map: numbered dots, rows joined in detection
// order (first corner and row ringed), so a mis-ordered grid shows.
function drawCorners(ctx, m) {
  const c = m.corners;
  if (!c?.length || !$('map-corners').checked) return;
  const cols = m.stats.board_inner?.[0] || c.length / 2;
  const n = c.length / 2;
  const r = Math.max(2, m.w / 320);
  ctx.lineWidth = Math.max(1, m.w / 640);
  for (let k = 0; k < n; k++) {
    const t = k / Math.max(1, n - 1);
    const col = `hsl(${300 * t}, 90%, 55%)`;
    const [x, y] = [c[2 * k], c[2 * k + 1]];
    if (k % cols) {
      ctx.strokeStyle = col;
      ctx.beginPath();
      ctx.moveTo(c[2 * k - 2], c[2 * k - 1]);
      ctx.lineTo(x, y);
      ctx.stroke();
    }
    ctx.fillStyle = col;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, 2 * Math.PI);
    ctx.fill();
  }
  ctx.strokeStyle = '#fff';
  ctx.lineWidth = Math.max(1.5, m.w / 400);
  ctx.beginPath();
  ctx.arc(c[0], c[1], 3 * r, 0, 2 * Math.PI);
  ctx.stroke();
  ctx.font = `${Math.round(6 * r)}px sans-serif`;
  ctx.fillStyle = '#fff';
  ctx.fillText('0', c[0] + 3.5 * r, c[1] - 3.5 * r);
}

function turbo(t) {
  t = Math.min(1, Math.max(0, t));
  const r = 0.13572138 + t * (4.6153926 + t * (-42.66032258 + t * (132.13108234 + t * (-152.94239396 + t * 59.28637943))));
  const g = 0.09140261 + t * (2.19418839 + t * (4.84296658 + t * (-14.18503333 + t * (4.27729857 + t * 2.82956604))));
  const b = 0.1066733 + t * (12.64194608 + t * (-60.58204836 + t * (110.36276771 + t * (-89.90310912 + t * 27.34824973))));
  return [255 * Math.min(1, Math.max(0, r)), 255 * Math.min(1, Math.max(0, g)), 255 * Math.min(1, Math.max(0, b))];
}

// Cyclic rainbow: t and t + 1 look the same.
function cyclic(t) {
  const a = 2 * Math.PI * (t - Math.floor(t));
  return [0, 1, 2].map((k) => 255 * (0.5 + 0.5 * Math.cos(a - (2 * Math.PI * k) / 3)));
}

// Blue - white - red, t in -1..1.
function diverging(t) {
  t = Math.min(1, Math.max(-1, t));
  return t < 0 ? [255 * (1 + t), 255 * (1 + 0.6 * t), 255] : [255, 255 * (1 - 0.6 * t), 255 * (1 - t)];
}

function mapValues(m, kind) {
  const n = m.w * m.h;
  if (kind === 'u') return m.u;
  if (kind === 'v') return m.v;
  if (kind === 'epi') return m.epi;
  if (kind === 'misfit') return m.misfit.map((x) => 100 * x);
  const k = { x: 0, y: 1, z: 2 }[kind];
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = m.xyz[3 * i + k];
  return out;
}

function quantiles(vals, qs) {
  const v = Array.from(vals).filter(Number.isFinite);
  if (!v.length) return qs.map(() => NaN);
  v.sort((a, b) => a - b);
  return qs.map((q) => v[Math.round((v.length - 1) * q)]);
}

// Value minus its 9x9 mean.
function highPass(vals, w, h) {
  const r = 4;
  const sum = new Float64Array((w + 1) * (h + 1));
  const cnt = new Float64Array((w + 1) * (h + 1));
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const v = vals[y * w + x];
      const ok = Number.isFinite(v);
      const j = (y + 1) * (w + 1) + x + 1;
      sum[j] = (ok ? v : 0) + sum[j - 1] + sum[j - w - 1] - sum[j - w - 2];
      cnt[j] = (ok ? 1 : 0) + cnt[j - 1] + cnt[j - w - 1] - cnt[j - w - 2];
    }
  }
  const out = new Float32Array(w * h).fill(NaN);
  for (let y = 0; y < h; y++) {
    const y0 = Math.max(0, y - r);
    const y1 = Math.min(h, y + r + 1);
    for (let x = 0; x < w; x++) {
      const v = vals[y * w + x];
      if (!Number.isFinite(v)) continue;
      const x0 = Math.max(0, x - r);
      const x1 = Math.min(w, x + r + 1);
      const a = (i, j) => i * (w + 1) + j;
      const s = sum[a(y1, x1)] - sum[a(y0, x1)] - sum[a(y1, x0)] + sum[a(y0, x0)];
      const c = cnt[a(y1, x1)] - cnt[a(y0, x1)] - cnt[a(y1, x0)] + cnt[a(y0, x0)];
      // Only where the whole window is valid: next to an edge the mean is
      // lopsided and the result would just outline the edge.
      if (c === (x1 - x0) * (y1 - y0)) out[y * w + x] = v - s / c;
    }
  }
  return out;
}

const UNITS = { u: 'px', v: 'px', x: 'mm', y: 'mm', z: 'mm', epi: 'px', misfit: '%' };

function drawMap() {
  const m = mapScans[Number($('map-scan').value)];
  if (!m) return;
  const kind = $('map-kind').value;
  const mode = $('map-mode').value;
  const canvas = $('map-canvas');
  canvas.width = m.w;
  canvas.height = m.h;
  const ctx = canvas.getContext('2d');
  const img = ctx.createImageData(m.w, m.h);
  const d = img.data;
  const n = m.w * m.h;
  const put = (i, c) => {
    d[4 * i] = c[0];
    d[4 * i + 1] = c[1];
    d[4 * i + 2] = c[2];
    d[4 * i + 3] = 255;
  };
  const numeric = kind in UNITS;
  $('map-mode').disabled = !numeric;
  $('map-wrap-label').hidden = !numeric || mode !== 'wrap';
  $('map-wrap-unit').textContent = UNITS[kind] ?? '';
  $('map-frame-row').hidden = kind !== 'frame';
  $('legend').hidden = kind !== 'reason';
  $('map-corners-label').hidden = !m.corners?.length;
  $('map-scale').hidden = !numeric;
  let bar = null;
  if (kind === 'frame') {
    if (!m.frames) {
      ctx.clearRect(0, 0, m.w, m.h);
      $('map-frame-name').textContent = 'frames are kept for the last few scans only';
      return;
    }
    const k = Number($('map-frame').value);
    $('map-frame').max = m.names.length - 1;
    $('map-frame-name').textContent = `${k + 1}/${m.names.length}: ${m.names[k]}`;
    const f = m.frames.subarray(k * n, (k + 1) * n);
    for (let i = 0; i < n; i++) put(i, f[i] >= 250 ? [255, 40, 40] : [f[i], f[i], f[i]]);
  } else if (kind === 'reason') {
    const count = new Array(REASON_COLORS.length).fill(0);
    for (let i = 0; i < n; i++) {
      count[m.reasons[i]]++;
      put(i, REASON_COLORS[m.reasons[i]] ?? NONE_RGB);
    }
    const legend = $('legend');
    legend.innerHTML = '';
    reject_names().forEach((name, k) => {
      if (!count[k]) return;
      const s = document.createElement('span');
      const sw = document.createElement('i');
      sw.style.background = `rgb(${REASON_COLORS[k].join(',')})`;
      s.append(sw, `${k === 0 ? 'has a point' : name} ${((100 * count[k]) / n).toFixed(1)} %`);
      legend.append(s);
    });
  } else {
    let vals = mapValues(m, kind);
    if (mode === 'detail') {
      vals = highPass(vals, m.w, m.h);
      const [a] = quantiles(vals.map(Math.abs), [0.98]);
      const s = a > 0 ? a : 1;
      for (let i = 0; i < n; i++) put(i, Number.isFinite(vals[i]) ? diverging(vals[i] / s) : NONE_RGB);
      bar = [diverging, -s, s];
    } else if (mode === 'wrap') {
      const p = Math.max(1e-6, Number($('map-wrap').value) || 1);
      for (let i = 0; i < n; i++) put(i, Number.isFinite(vals[i]) ? cyclic(vals[i] / p) : NONE_RGB);
      bar = [cyclic, 0, p];
    } else {
      let [lo, hi] = quantiles(vals, [0.01, 0.99]);
      if (kind === 'epi' || kind === 'misfit') lo = 0;
      if (!(hi > lo)) hi = lo + 1;
      for (let i = 0; i < n; i++) put(i, Number.isFinite(vals[i]) ? turbo((vals[i] - lo) / (hi - lo)) : NONE_RGB);
      bar = [turbo, lo, hi];
    }
  }
  ctx.putImageData(img, 0, 0);
  drawCorners(ctx, m);
  if (bar) {
    const [f, lo, hi] = bar;
    const bc = $('map-bar').getContext('2d');
    const bi = bc.createImageData(256, 1);
    for (let k = 0; k < 256; k++) {
      const t = k / 255;
      const c = f === turbo ? turbo(t) : f === cyclic ? cyclic(t) : diverging(2 * t - 1);
      bi.data.set([c[0], c[1], c[2], 255], 4 * k);
    }
    bc.putImageData(bi, 0, 0);
    const unit = UNITS[kind];
    const fmt = (x) => `${Math.abs(hi - lo) < 10 ? x.toFixed(2) : x.toFixed(0)} ${unit}`;
    $('map-lo').textContent = mode === 'detail' ? `−${fmt(hi)}` : fmt(lo);
    $('map-hi').textContent = mode === 'detail' ? `+${fmt(hi)}` : mode === 'wrap' ? `${fmt(hi)} (repeats)` : fmt(hi);
  }
}

function describeStats(m) {
  const s = m.stats;
  const r = (q, unit, digits = 1) =>
    q ? `${q.min.toFixed(digits)} .. ${q.max.toFixed(digits)} ${unit} (1-99 %: ${q.p1.toFixed(digits)} .. ${q.p99.toFixed(digits)}, median ${q.median.toFixed(digits)}), ${q.n.toLocaleString()} pixels` : 'none';
  if (s.target) {
    // A calibration capture.
    const [tw, th] = s.target_size;
    const lines = [
      `${s.target} ${tw} x ${th}`,
      `u (column)       ${r(s.u, 'px')}`,
      `v (row)          ${r(s.v, 'px')}`,
      `decoded          ${s.decoded.toLocaleString()} pixels`,
    ];
    if (s.corners_expected) lines.push(`corners          ${s.corners} of ${s.corners_expected} (${s.board_inner[0]} x ${s.board_inner[1]} inner)`);
    $('map-stats').textContent = lines.join('\n');
    const warn = [];
    const out = (q, size) => q && (q.p1 < -2 || q.p99 > size + 2);
    if (out(s.u, tw) || out(s.v, th))
      warn.push(`Decoded positions fall outside the ${tw} x ${th} ${s.target}: its resolution in the rig settings doesn't match the pattern window, or the patterns are scaled.`);
    if (s.corners_expected && !s.corners)
      warn.push(`The checkerboard (${s.board_inner[0]} x ${s.board_inner[1]} inner corners) wasn't found. Check in the captured frames that all of it is in view and not blown out, and that the board size in the rig settings matches the printout.`);
    if (s.capture) {
      $('map-stats').textContent += '\n' + s.capture.lines.join('\n');
      warn.push(...s.capture.warnings.map((w) => w[0].toUpperCase() + w.slice(1) + '.'));
    }
    $('map-warn').hidden = !warn.length;
    $('map-warn').textContent = warn.join(' ');
    return;
  }
  const [pw, ph] = s.projector_size;
  const lines = [
    `projector ${pw} x ${ph}`,
    `u (column)       ${r(s.u, 'px')}`,
    `v (row)          ${r(s.v, 'px')}`,
    `epipolar error   ${r(s.epipolar_px, 'px', 3)}`,
    `depth, all       ${r(s.depth_mm, 'mm')}`,
    `depth, kept      ${r(s.kept_depth_mm, 'mm')}`,
    `baseline         ${s.baseline_mm.toFixed(2)} mm`,
    `camera    fx ${s.camera.fx.toFixed(1)} fy ${s.camera.fy.toFixed(1)} cx ${s.camera.cx.toFixed(1)} cy ${s.camera.cy.toFixed(1)}`,
    `projector fx ${s.projector.fx.toFixed(1)} fy ${s.projector.fy.toFixed(1)} cx ${s.projector.cx.toFixed(1)} cy ${s.projector.cy.toFixed(1)}`,
  ];
  $('map-stats').textContent = lines.join('\n');
  const warn = [];
  const out = (q, size) => q && (q.p1 < -2 || q.p99 > size + 2);
  if (out(s.u, pw) || out(s.v, ph))
    warn.push(`Decoded positions fall outside the ${pw} x ${ph} projector: the projector resolution in the rig settings doesn't match the pattern window, or the patterns are scaled.`);
  if (s.epipolar_px && s.epipolar_px.median > 0.5)
    warn.push(`Camera and projector rays miss each other by ${s.epipolar_px.median.toFixed(2)} px (median): the calibration doesn't fit this setup. Did the camera or projector move, or change zoom or focus, since calibrating?`);
  if (s.depth_mm && (s.depth_mm.p1 < 0 || s.depth_mm.median > 20 * s.baseline_mm))
    warn.push('Depths are implausible (behind the camera or very far): check the calibration and the baseline.');
  const own = [...warn];
  if (s.capture) {
    $('map-stats').textContent += '\n' + s.capture.lines.join('\n');
    warn.push(...s.capture.warnings.map((w) => w[0].toUpperCase() + w.slice(1) + '.'));
  }
  $('map-warn').hidden = !warn.length;
  $('map-warn').textContent = warn.join(' ');
  return own;
}

// A wrap length giving stripes ~12 camera pixels wide: finer would alias.
function niceWrap(m, kind) {
  const vals = mapValues(m, kind);
  const g = [];
  for (let i = 0; i + m.w + 1 < vals.length; i += 7) {
    const a = Math.abs(vals[i + 1] - vals[i]);
    const b = Math.abs(vals[i + m.w] - vals[i]);
    if (Number.isFinite(a) && Number.isFinite(b)) g.push(Math.hypot(a, b));
  }
  if (!g.length) return 8;
  g.sort((a, b) => a - b);
  const want = 12 * g[g.length >> 1];
  const e = 10 ** Math.floor(Math.log10(want));
  return [1, 2, 5, 10].map((k) => k * e).find((x) => x >= want) ?? 10 * e;
}

function showMaps(i, kind, frame) {
  $('maps').hidden = false;
  $('map-scan').value = i;
  const m = mapScans[i];
  for (const k of ['x', 'y', 'z', 'epi']) $('map-kind').querySelector(`[value="${k}"]`).disabled = !m.xyz;
  if (!kind && !m.xyz && ['x', 'y', 'z', 'epi'].includes($('map-kind').value)) kind = 'u';
  if (kind) $('map-kind').value = kind;
  if (frame != null) $('map-frame').value = frame;
  if (kind === 'u' || kind === 'v') {
    $('map-mode').value = 'wrap';
    $('map-wrap').value = niceWrap(mapScans[i], kind);
  }
  describeStats(mapScans[i]);
  drawMap();
  drawTimeline(mapScans[i]);
  $('maps').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function readout(e) {
  const m = mapScans[Number($('map-scan').value)];
  if (!m) return;
  const c = $('map-canvas');
  const rect = c.getBoundingClientRect();
  const x = Math.floor(((e.clientX - rect.left) / rect.width) * m.w);
  const y = Math.floor(((e.clientY - rect.top) / rect.height) * m.h);
  if (x < 0 || y < 0 || x >= m.w || y >= m.h) return;
  const i = y * m.w + x;
  const f = (v, d, unit) => (Number.isFinite(v) ? `${v.toFixed(d)}${unit}` : '—');
  let t = `x ${x}, y ${y}: u ${f(m.u[i], 2, '')}, v ${f(m.v[i], 2, '')}, `;
  if (m.xyz) {
    t +=
      `point (${f(m.xyz[3 * i], 1, '')}, ${f(m.xyz[3 * i + 1], 1, '')}, ${f(m.xyz[3 * i + 2], 1, '')}) mm, ` +
      `epipolar ${f(m.epi[i], 3, ' px')}, `;
  }
  if (Number.isFinite(m.misfit[i])) t += `fringe misfit ${(100 * m.misfit[i]).toFixed(1)} %, `;
  t += `white ${m.white[i]}, black ${m.black[i]}, ${m.reasons[i] ? reject_names()[m.reasons[i]] : m.xyz ? 'has a point' : 'decoded'}`;
  if (m.corners?.length) {
    let best = -1;
    let bd = 25;
    for (let k = 0; k < m.corners.length / 2; k++) {
      const d = (m.corners[2 * k] - x - 0.5) ** 2 + (m.corners[2 * k + 1] - y - 0.5) ** 2;
      if (d < bd) [bd, best] = [d, k];
    }
    if (best >= 0) {
      const cols = m.stats.board_inner[0];
      t += `; corner ${best} (row ${Math.floor(best / cols)}, column ${best % cols}) at ${m.corners[2 * best].toFixed(2)}, ${m.corners[2 * best + 1].toFixed(2)}`;
    }
  }
  if ($('map-kind').value === 'frame' && m.frames) {
    const k = Number($('map-frame').value);
    t += `, this frame ${m.frames[k * m.w * m.h + i]}`;
  }
  $('map-readout').textContent = t;
}

function wireMaps() {
  $('map-scan').onchange = () => showMaps(Number($('map-scan').value));
  for (const id of ['map-mode', 'map-wrap', 'map-frame', 'map-corners']) $(id).oninput = drawMap;
  document.querySelectorAll('.stage').forEach((el) => {
    const b = el.querySelector('.maps');
    if (!b) return;
    b.onclick = () => {
      const i = lastMapOf[el.dataset.stage];
      if (i == null) log(`no ${el.dataset.stage} capture yet`);
      else showMaps(i, 'frame', mapScans[i].names.indexOf(el.dataset.stage === 'sheet' ? 'black' : 'white'));
    };
  });
  $('map-kind').oninput = () => {
    const m = mapScans[Number($('map-scan').value)];
    const kind = $('map-kind').value;
    if (m && kind in UNITS && kind !== 'epi') $('map-wrap').value = niceWrap(m, kind);
    drawMap();
  };
  $('map-canvas').onmousemove = readout;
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
    const msg = `3D view unavailable: ${e.message ?? e}`;
    log(msg);
    $('view-empty').textContent = msg;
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
  wireMaps();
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
