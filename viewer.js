// 3D viewer for scans: PLY reader and a WebGL2 renderer with orbit controls,
// surface/points display, colour modes and a two-point distance tool.
//
// Coordinates are the scanner's camera frame (mm: x right, y down, z away
// from the camera). The view starts roughly where the camera was.

// ---------------------------------------------------------------- PLY

const PLY_TYPES = {
  char: ['getInt8', 1], int8: ['getInt8', 1],
  uchar: ['getUint8', 1], uint8: ['getUint8', 1],
  short: ['getInt16', 2], int16: ['getInt16', 2],
  ushort: ['getUint16', 2], uint16: ['getUint16', 2],
  int: ['getInt32', 4], int32: ['getInt32', 4],
  uint: ['getUint32', 4], uint32: ['getUint32', 4],
  float: ['getFloat32', 4], float32: ['getFloat32', 4],
  double: ['getFloat64', 8], float64: ['getFloat64', 8],
};

/** Parse a PLY file (ascii or binary): vertices with optional colour, and
 * faces (polygons are fanned into triangles). */
export function parsePly(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const head = new TextDecoder('latin1').decode(u8.subarray(0, Math.min(u8.length, 65536)));
  const end = head.indexOf('end_header');
  if (!head.startsWith('ply') || end < 0) throw new Error('not a PLY file');
  let bodyStart = end + 'end_header'.length;
  if (head[bodyStart] === '\r') bodyStart++;
  bodyStart++; // newline
  let format = '';
  const elements = [];
  for (const line of head.slice(0, end).split(/\r?\n/)) {
    const t = line.trim().split(/\s+/);
    if (t[0] === 'format') format = t[1];
    else if (t[0] === 'element') elements.push({ name: t[1], count: Number(t[2]), props: [] });
    else if (t[0] === 'property') {
      const el = elements[elements.length - 1];
      if (t[1] === 'list') el.props.push({ name: t[4], list: true, countType: t[2], type: t[3] });
      else el.props.push({ name: t[2], type: t[1] });
    }
  }
  for (const el of elements) {
    for (const p of el.props) {
      for (const ty of [p.type, p.countType].filter(Boolean)) {
        if (!PLY_TYPES[ty]) throw new Error(`PLY property type ${ty} not supported`);
      }
    }
  }

  // Readers: next(type) returns the next value.
  let next;
  if (format === 'ascii') {
    const tokens = new TextDecoder('latin1').decode(u8.subarray(bodyStart)).split(/\s+/).filter(Boolean);
    let k = 0;
    next = () => Number(tokens[k++]);
  } else if (format === 'binary_little_endian' || format === 'binary_big_endian') {
    const dv = new DataView(u8.buffer, u8.byteOffset + bodyStart, u8.length - bodyStart);
    const little = format === 'binary_little_endian';
    let off = 0;
    next = (ty) => {
      const [get, size] = PLY_TYPES[ty];
      const v = dv[get](off, little);
      off += size;
      return v;
    };
  } else throw new Error(`PLY format ${format} not supported`);

  let positions = null;
  let colors = null;
  let tris = [];
  for (const el of elements) {
    if (el.name === 'vertex') {
      const n = el.count;
      positions = new Float32Array(n * 3);
      const col = ['red', 'green', 'blue'].map((c) => el.props.findIndex((p) => p.name === c));
      const gray = el.props.findIndex((p) => ['intensity', 'gray', 'grey', 'scalar_intensity'].includes(p.name));
      const hasColor = col.every((i) => i >= 0) || gray >= 0;
      if (hasColor) colors = new Uint8Array(n * 3);
      const xyz = ['x', 'y', 'z'].map((c) => el.props.findIndex((p) => p.name === c));
      if (xyz.some((i) => i < 0)) throw new Error('PLY vertices have no x, y, z');
      const vals = new Float64Array(el.props.length);
      const scale = el.props.map((p) => (p.type.startsWith('float') || p.type === 'double' ? 255 : 1));
      for (let i = 0; i < n; i++) {
        el.props.forEach((p, j) => {
          if (p.list) {
            const m = next(p.countType);
            for (let q = 0; q < m; q++) next(p.type);
          } else vals[j] = next(p.type);
        });
        positions[3 * i] = vals[xyz[0]];
        positions[3 * i + 1] = vals[xyz[1]];
        positions[3 * i + 2] = vals[xyz[2]];
        if (hasColor) {
          for (let c = 0; c < 3; c++) {
            const j = col[c] >= 0 ? col[c] : gray;
            colors[3 * i + c] = Math.max(0, Math.min(255, vals[j] * scale[j]));
          }
        }
      }
    } else {
      const idx = el.name === 'face' ? el.props.findIndex((p) => p.list && /vertex_ind(ex|ices)/.test(p.name)) : -1;
      if (idx >= 0) tris = new Uint32Array(el.count * 3);
      let t = 0;
      for (let i = 0; i < el.count; i++) {
        el.props.forEach((p, j) => {
          if (!p.list) return void next(p.type);
          const m = next(p.countType);
          if (j !== idx) {
            for (let q = 0; q < m; q++) next(p.type);
            return;
          }
          const v0 = next(p.type);
          let v1 = next(p.type);
          for (let q = 2; q < m; q++) {
            const v2 = next(p.type);
            if (t + 3 > tris.length) {
              const grown = new Uint32Array(tris.length * 2 + 3);
              grown.set(tris);
              tris = grown;
            }
            tris[t++] = v0;
            tris[t++] = v1;
            tris[t++] = v2;
            v1 = v2;
          }
        });
      }
      if (idx >= 0) tris = tris.subarray(0, t);
    }
  }
  if (!positions) throw new Error('PLY has no vertices');
  return { positions, colors, indices: tris.length ? tris : null };
}

// ---------------------------------------------------------------- math

const mat = {
  mul(a, b) {
    const o = new Float32Array(16);
    for (let c = 0; c < 4; c++)
      for (let r = 0; r < 4; r++) {
        let s = 0;
        for (let k = 0; k < 4; k++) s += a[k * 4 + r] * b[c * 4 + k];
        o[c * 4 + r] = s;
      }
    return o;
  },
  perspective(fovy, aspect, near, far) {
    const f = 1 / Math.tan(fovy / 2);
    const o = new Float32Array(16);
    o[0] = f / aspect;
    o[5] = f;
    o[10] = (far + near) / (near - far);
    o[11] = -1;
    o[14] = (2 * far * near) / (near - far);
    return o;
  },
  translate(x, y, z) {
    const o = mat.identity();
    o[12] = x;
    o[13] = y;
    o[14] = z;
    return o;
  },
  identity() {
    const o = new Float32Array(16);
    o[0] = o[5] = o[10] = o[15] = 1;
    return o;
  },
  rotX(a) {
    const o = mat.identity();
    const c = Math.cos(a);
    const s = Math.sin(a);
    o[5] = c;
    o[6] = s;
    o[9] = -s;
    o[10] = c;
    return o;
  },
  rotY(a) {
    const o = mat.identity();
    const c = Math.cos(a);
    const s = Math.sin(a);
    o[0] = c;
    o[2] = -s;
    o[8] = s;
    o[10] = c;
    return o;
  },
};
// Camera frame (y down, z forward) to a y-up, z-toward-viewer world.
const FLIP = new Float32Array([1, 0, 0, 0, 0, -1, 0, 0, 0, 0, -1, 0, 0, 0, 0, 1]);

// ---------------------------------------------------------------- viewer

// A uniform declared in both shaders must have the same precision there
// (Firefox refuses to link otherwise; Chrome lets it pass), so each uniform
// lives in one shader only, and the fragment shader states its precisions.
const VS = `#version 300 es
in vec3 pos; in vec3 col; in vec3 nrm;
uniform mat4 mvp, mv; uniform float psize; uniform vec2 zrange;
out vec3 vcol; out vec3 vn; out float vz;
void main() {
  gl_Position = mvp * vec4(pos, 1.0);
  gl_PointSize = psize;
  vcol = col; vn = mat3(mv) * nrm; vz = (pos.z - zrange.x) / (zrange.y - zrange.x);
}`;
const FS = `#version 300 es
precision highp float;
precision highp int;
in vec3 vcol; in vec3 vn; in float vz;
uniform int mode; uniform int lit; uniform vec3 flat_col;
out vec4 o;
vec3 turbo(float x) {
  // Polynomial fit of the Turbo colormap (Mikhailov, Google, 2019).
  x = clamp(x, 0.0, 1.0);
  vec4 v4 = vec4(1.0, x, x * x, x * x * x);
  vec2 v2 = v4.zw * v4.z;
  return clamp(vec3(
    dot(v4, vec4(0.13572138, 4.61539260, -42.66032258, 132.13108234)) + dot(v2, vec2(-152.94239396, 59.28637943)),
    dot(v4, vec4(0.09140261, 2.19418839, 4.84296658, -14.18503333)) + dot(v2, vec2(4.27729857, 2.82956604)),
    dot(v4, vec4(0.10667330, 12.64194608, -60.58204836, 110.36276771)) + dot(v2, vec2(-89.90310912, 27.34824973))),
    0.0, 1.0);
}
void main() {
  vec3 base = mode == 0 ? vec3(0.78, 0.76, 0.72) : mode == 1 ? vcol : mode == 2 ? turbo(vz) : flat_col;
  float shade = 1.0;
  if (lit == 1 && mode != 3) {
    vec3 n = normalize(vn);
    vec3 l1 = normalize(vec3(0.35, 0.55, 1.0));
    vec3 l2 = normalize(vec3(-0.6, -0.2, 0.5));
    shade = 0.18 + 0.7 * abs(dot(n, l1)) + 0.22 * abs(dot(n, l2));
    if (mode == 1) shade = mix(1.0, shade, 0.35);
  }
  o = vec4(base * shade, 1.0);
}`;

export class Viewer {
  constructor(canvas, onChange = () => {}) {
    this.canvas = canvas;
    this.onChange = onChange;
    const gl = canvas.getContext('webgl2', { antialias: true });
    if (!gl) throw new Error('WebGL2 is not available in this browser');
    this.gl = gl;
    this.prog = this.#program(VS, FS);
    this.loc = {};
    for (const u of ['mvp', 'mv', 'psize', 'mode', 'zrange', 'lit', 'flat_col']) this.loc[u] = gl.getUniformLocation(this.prog, u);
    this.attr = { pos: gl.getAttribLocation(this.prog, 'pos'), col: gl.getAttribLocation(this.prog, 'col'), nrm: gl.getAttribLocation(this.prog, 'nrm') };
    this.model = null;
    this.display = 'surface'; // or 'points'
    this.colorMode = 'shaded'; // 'photo' | 'depth'
    this.pointSize = 2;
    this.measuring = false;
    this.picks = [];
    this.markerVao = null;
    this.#controls();
    new ResizeObserver(() => this.redraw()).observe(canvas);
  }

  #program(vs, fs) {
    const gl = this.gl;
    const sh = (type, src) => {
      const s = gl.createShader(type);
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
      return s;
    };
    const p = gl.createProgram();
    gl.attachShader(p, sh(gl.VERTEX_SHADER, vs));
    gl.attachShader(p, sh(gl.FRAGMENT_SHADER, fs));
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
    return p;
  }

  #buffer(target, data) {
    const gl = this.gl;
    const b = gl.createBuffer();
    gl.bindBuffer(target, b);
    gl.bufferData(target, data, gl.STATIC_DRAW);
    return b;
  }

  /** Show a parsed PLY ({positions, colors, indices}). */
  setModel(m) {
    const gl = this.gl;
    if (this.model) {
      gl.deleteVertexArray(this.model.vao);
      this.model.buffers.forEach((b) => gl.deleteBuffer(b));
    }
    const n = m.positions.length / 3;
    const colors = m.colors ?? new Uint8Array(n * 3).fill(200);
    const normals = m.indices ? vertexNormals(m.positions, m.indices) : null;
    const vao = gl.createVertexArray();
    gl.bindVertexArray(vao);
    const buffers = [];
    const bind = (loc, data, size, type, norm) => {
      buffers.push(this.#buffer(gl.ARRAY_BUFFER, data));
      gl.enableVertexAttribArray(loc);
      gl.vertexAttribPointer(loc, size, type, norm, 0, 0);
    };
    bind(this.attr.pos, m.positions, 3, gl.FLOAT, false);
    bind(this.attr.col, colors, 3, gl.UNSIGNED_BYTE, true);
    if (normals) bind(this.attr.nrm, normals, 3, gl.FLOAT, false);
    else {
      gl.disableVertexAttribArray(this.attr.nrm);
      gl.vertexAttrib3f(this.attr.nrm, 0, 0, -1);
    }
    if (m.indices) buffers.push(this.#buffer(gl.ELEMENT_ARRAY_BUFFER, m.indices));
    gl.bindVertexArray(null);

    // Bounds: robust (2-98 %) for the depth colours and the initial view.
    const pct = (axis, q) => {
      const step = Math.max(1, Math.floor(n / 20000));
      const v = [];
      for (let i = 0; i < n; i += step) v.push(m.positions[3 * i + axis]);
      v.sort((a, b) => a - b);
      return v[Math.min(v.length - 1, Math.floor(q * v.length))];
    };
    const lo = [0, 1, 2].map((a) => pct(a, 0.02));
    const hi = [0, 1, 2].map((a) => pct(a, 0.98));
    const min = [Infinity, Infinity, Infinity];
    const max = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < n; i++)
      for (let a = 0; a < 3; a++) {
        const v = m.positions[3 * i + a];
        if (v < min[a]) min[a] = v;
        if (v > max[a]) max[a] = v;
      }
    this.model = {
      vao,
      buffers,
      n,
      triangles: m.indices ? m.indices.length / 3 : 0,
      indices: !!m.indices,
      normals: !!normals,
      positions: m.positions,
      zrange: [lo[2], hi[2] > lo[2] ? hi[2] : lo[2] + 1],
      center: [0, 1, 2].map((a) => (lo[a] + hi[a]) / 2),
      radius: Math.max(1, Math.hypot(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]) / 2),
      size: [0, 1, 2].map((a) => max[a] - min[a]),
    };
    if (!m.indices && this.display === 'surface') this.display = 'points';
    if (!normals && this.colorMode === 'shaded') this.colorMode = m.colors ? 'photo' : 'depth';
    this.picks = [];
    this.#updateMarkers();
    this.resetView();
    this.onChange();
  }

  info() {
    const m = this.model;
    if (!m) return null;
    return { points: m.n, triangles: m.triangles, size: m.size, picks: this.picks.map((p) => p.slice()), distance: this.distance() };
  }

  distance() {
    if (this.picks.length < 2) return null;
    const [a, b] = this.picks;
    return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
  }

  resetView() {
    const m = this.model;
    if (!m) return;
    this.target = m.center.slice();
    // From about where the scanner's camera was (the origin), at least far
    // enough to see the whole object.
    const fov = (40 * Math.PI) / 180;
    this.dist = Math.max(Math.hypot(...m.center), m.radius / Math.tan(fov / 2) * 1.1);
    this.yaw = 0;
    this.pitch = 0;
    this.redraw();
  }

  set(opts) {
    Object.assign(this, opts);
    if (!this.measuring && 'measuring' in opts) {
      this.picks = [];
      this.#updateMarkers();
    }
    this.redraw();
    this.onChange();
  }

  #matrices() {
    const c = this.canvas;
    const fov = (40 * Math.PI) / 180;
    const r = this.model.radius;
    const near = Math.max(0.1, this.dist - r * 3, this.dist * 0.02);
    const proj = mat.perspective(fov, c.width / c.height, near, this.dist + r * 4);
    const t = this.target;
    const world = mat.mul(FLIP, mat.translate(-t[0], -t[1], -t[2]));
    const rot = mat.mul(mat.rotX(this.pitch), mat.rotY(this.yaw));
    const mv = mat.mul(mat.translate(0, 0, -this.dist), mat.mul(rot, world));
    return { mv, mvp: mat.mul(proj, mv), rot, fov };
  }

  redraw() {
    if (this.frame) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      this.#draw();
    });
  }

  #draw() {
    const gl = this.gl;
    const c = this.canvas;
    const dpr = window.devicePixelRatio || 1;
    const w = Math.max(1, Math.round(c.clientWidth * dpr));
    const h = Math.max(1, Math.round(c.clientHeight * dpr));
    if (c.width !== w || c.height !== h) {
      c.width = w;
      c.height = h;
    }
    gl.viewport(0, 0, w, h);
    const dark = matchMedia('(prefers-color-scheme: dark)').matches;
    gl.clearColor(dark ? 0.09 : 0.93, dark ? 0.1 : 0.93, dark ? 0.11 : 0.94, 1);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    const m = this.model;
    if (!m) return;
    gl.enable(gl.DEPTH_TEST);
    gl.useProgram(this.prog);
    const { mv, mvp } = this.#matrices();
    gl.uniformMatrix4fv(this.loc.mvp, false, mvp);
    gl.uniformMatrix4fv(this.loc.mv, false, mv);
    gl.uniform1f(this.loc.psize, this.pointSize * dpr);
    gl.uniform1i(this.loc.mode, { shaded: 0, photo: 1, depth: 2 }[this.colorMode]);
    gl.uniform2f(this.loc.zrange, m.zrange[0], m.zrange[1]);
    gl.uniform1i(this.loc.lit, m.normals ? 1 : 0);
    gl.bindVertexArray(m.vao);
    if (this.display === 'surface' && m.indices) gl.drawElements(gl.TRIANGLES, m.triangles * 3, gl.UNSIGNED_INT, 0);
    else gl.drawArrays(gl.POINTS, 0, m.n);
    gl.bindVertexArray(null);
    if (this.markerVao && this.picks.length) {
      gl.disable(gl.DEPTH_TEST);
      gl.uniform1i(this.loc.mode, 3);
      gl.uniform3f(this.loc.flat_col, 1.0, 0.25, 0.2);
      gl.uniform1f(this.loc.psize, 9 * dpr);
      gl.bindVertexArray(this.markerVao);
      gl.drawArrays(gl.POINTS, 0, this.picks.length);
      if (this.picks.length === 2) gl.drawArrays(gl.LINES, 0, 2);
      gl.bindVertexArray(null);
    }
  }

  #updateMarkers() {
    const gl = this.gl;
    if (!this.markerVao) {
      this.markerVao = gl.createVertexArray();
      this.markerBuf = gl.createBuffer();
      gl.bindVertexArray(this.markerVao);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.markerBuf);
      gl.enableVertexAttribArray(this.attr.pos);
      gl.vertexAttribPointer(this.attr.pos, 3, gl.FLOAT, false, 0, 0);
      gl.disableVertexAttribArray(this.attr.col);
      gl.disableVertexAttribArray(this.attr.nrm);
      gl.bindVertexArray(null);
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, this.markerBuf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(this.picks.flat().length ? this.picks.flat() : [0, 0, 0]), gl.DYNAMIC_DRAW);
  }

  /** Front-most point within a few pixels of a canvas position (CSS px). */
  pick(x, y) {
    const m = this.model;
    if (!m) return null;
    const { mvp } = this.#matrices();
    const w = this.canvas.clientWidth;
    const h = this.canvas.clientHeight;
    const p = m.positions;
    const r2 = 7 * 7;
    let best = -1;
    let bestZ = Infinity;
    for (let i = 0; i < m.n; i++) {
      const X = p[3 * i], Y = p[3 * i + 1], Z = p[3 * i + 2];
      const cw = mvp[3] * X + mvp[7] * Y + mvp[11] * Z + mvp[15];
      if (cw <= 0) continue;
      const sx = ((mvp[0] * X + mvp[4] * Y + mvp[8] * Z + mvp[12]) / cw * 0.5 + 0.5) * w;
      const sy = (0.5 - (mvp[1] * X + mvp[5] * Y + mvp[9] * Z + mvp[13]) / cw * 0.5) * h;
      const d2 = (sx - x) ** 2 + (sy - y) ** 2;
      if (d2 > r2) continue;
      // Prefer the nearest surface: depth, with a small bias to the cursor.
      const z = cw + Math.sqrt(d2) * 0.02 * cw / 7;
      if (z < bestZ) {
        bestZ = z;
        best = i;
      }
    }
    return best < 0 ? null : [p[3 * best], p[3 * best + 1], p[3 * best + 2]];
  }

  #controls() {
    const c = this.canvas;
    const pointers = new Map();
    let moved = 0;
    let pinch = null;
    c.addEventListener('contextmenu', (e) => e.preventDefault());
    c.addEventListener('pointerdown', (e) => {
      c.setPointerCapture(e.pointerId);
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY, button: e.button, shift: e.shiftKey || e.ctrlKey || e.metaKey });
      moved = 0;
      pinch = null;
    });
    c.addEventListener('pointermove', (e) => {
      const p = pointers.get(e.pointerId);
      if (!p || !this.model) return;
      const dx = e.clientX - p.x;
      const dy = e.clientY - p.y;
      moved += Math.abs(dx) + Math.abs(dy);
      if (pointers.size === 2) {
        const [a, b] = [...pointers.values()];
        p.x = e.clientX;
        p.y = e.clientY;
        const d = Math.hypot(a.x - b.x, a.y - b.y);
        const mid = [(a.x + b.x) / 2, (a.y + b.y) / 2];
        if (pinch) {
          this.dist *= pinch.d / Math.max(1, d);
          this.#pan(mid[0] - pinch.mid[0], mid[1] - pinch.mid[1]);
        }
        pinch = { d, mid };
      } else {
        p.x = e.clientX;
        p.y = e.clientY;
        if (p.button === 2 || p.button === 1 || p.shift) this.#pan(dx, dy);
        else {
          this.yaw += dx * 0.008;
          this.pitch = Math.max(-1.55, Math.min(1.55, this.pitch + dy * 0.008));
        }
      }
      this.redraw();
    });
    const up = (e) => {
      const p = pointers.get(e.pointerId);
      pointers.delete(e.pointerId);
      if (p && moved < 4 && pointers.size === 0 && this.measuring && p.button === 0) {
        const r = c.getBoundingClientRect();
        const hit = this.pick(e.clientX - r.left, e.clientY - r.top);
        if (hit) {
          this.picks = this.picks.length >= 2 ? [hit] : [...this.picks, hit];
          this.#updateMarkers();
          this.redraw();
          this.onChange();
        }
      }
    };
    c.addEventListener('pointerup', up);
    c.addEventListener('pointercancel', up);
    c.addEventListener('wheel', (e) => {
      if (!this.model) return;
      e.preventDefault();
      this.dist *= Math.exp(e.deltaY * (e.deltaMode ? 0.05 : 0.0015));
      this.redraw();
    }, { passive: false });
    c.addEventListener('dblclick', (e) => {
      const r = c.getBoundingClientRect();
      const hit = this.model && this.pick(e.clientX - r.left, e.clientY - r.top);
      if (hit) this.orbitAround(hit);
      else this.resetView();
    });
  }

  /** Rotate around this point from now on, keeping the view direction. */
  orbitAround(point) {
    const { rot } = this.#matrices();
    const back = [rot[2], -rot[6], -rot[10]]; // view +z (toward the eye), camera frame
    const eye = this.target.map((t, a) => t + back[a] * this.dist);
    this.target = point.slice();
    this.dist = Math.max(1, Math.hypot(...eye.map((e, a) => e - point[a])));
    this.redraw();
  }

  #pan(dx, dy) {
    const { rot, fov } = this.#matrices();
    const k = (this.dist * 2 * Math.tan(fov / 2)) / this.canvas.clientHeight;
    // Rows of the rotation are the view axes in the flipped world; FLIP
    // maps them back to the camera frame (negate y and z).
    const right = [rot[0], -rot[4], -rot[8]];
    const up = [rot[1], -rot[5], -rot[9]];
    for (let a = 0; a < 3; a++) this.target[a] -= (right[a] * dx - up[a] * dy) * k;
  }
}

/** Area-weighted vertex normals. */
function vertexNormals(p, idx) {
  const n = new Float32Array(p.length);
  for (let t = 0; t < idx.length; t += 3) {
    const a = 3 * idx[t], b = 3 * idx[t + 1], c = 3 * idx[t + 2];
    const ux = p[b] - p[a], uy = p[b + 1] - p[a + 1], uz = p[b + 2] - p[a + 2];
    const vx = p[c] - p[a], vy = p[c + 1] - p[a + 1], vz = p[c + 2] - p[a + 2];
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    for (const v of [a, b, c]) {
      n[v] += nx;
      n[v + 1] += ny;
      n[v + 2] += nz;
    }
  }
  for (let i = 0; i < n.length; i += 3) {
    const l = Math.hypot(n[i], n[i + 1], n[i + 2]) || 1;
    n[i] /= l;
    n[i + 1] /= l;
    n[i + 2] /= l;
  }
  return n;
}
