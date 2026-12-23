// Drawing with WebGL2. Tiles sit in a texture array per stage; a page table says where, and the
// shader falls back to other resolutions where a tile is missing. Marks arrive as thick lines and
// triangles. `cli/paint.blood` and `cli/strokes.blood` do the same in software: keep them alike.

import * as blood from './blood.js'

const TILE = 512
const TABLE = 64
const MAX_LEVELS = 24
const canvas = document.getElementById('view')
export const gl = canvas.getContext('webgl2', { alpha: false, antialias: false, depth: false, powerPreference: 'high-performance' })

const WHOLE = `#version 300 es
void main() { gl_Position = vec4(gl_VertexID == 1 ? 3 : -1, gl_VertexID == 2 ? 3 : -1, 0, 1); }`

const tiled = (sampler) => `#version 300 es
precision highp float;
precision highp int;
uniform highp ${sampler}2DArray u_tiles;
uniform highp usampler2DArray u_table;
uniform sampler2D u_lut;
uniform float u_high;
uniform ivec2 u_base;
uniform vec2 u_off, u_step;
uniform int u_level, u_levels, u_comps;
uniform ivec2 u_size[${MAX_LEVELS}];
uniform vec2 u_factor[${MAX_LEVELS}];
uniform vec2 u_limits;
uniform float u_gamma, u_opacity, u_full;
uniform bool u_linear, u_labels;
out vec4 color;

bool pixel(int level, ivec2 p, out vec4 v) {
  uint slot = texelFetch(u_table, ivec3((p >> 9) & ${TABLE - 1}, level), 0).r;
  if (slot == 0u) return false;
  highp ${sampler === 'sampler' ? '' : sampler[0]}vec4 raw = texelFetch(u_tiles, ivec3(p & ${TILE - 1}, int(slot) - 1), 0);
  v = vec4(raw);
  ${sampler === 'usampler' ? '// Large labels do not fit a float; their colors repeat anyway.\n  if (u_labels && raw.r > 0u) v.r = float((raw.r - 1u) % 255u + 1u);' : ''}
  return true;
}

// The value at \`f\` pixels from pixel corner \`base\`.
bool look(int level, ivec2 base, vec2 f, out vec4 v) {
  ivec2 last = u_size[level] - 1;
  if (u_linear) {
    vec2 g = f - 0.5;
    ivec2 i = base + ivec2(floor(g));
    vec2 w = g - floor(g);
    vec4 a, b, c, d;
    if (pixel(level, clamp(i, ivec2(0), last), a) && pixel(level, clamp(i + ivec2(1, 0), ivec2(0), last), b)
      && pixel(level, clamp(i + ivec2(0, 1), ivec2(0), last), c) && pixel(level, clamp(i + 1, ivec2(0), last), d)) {
      v = mix(mix(a, b, w.x), mix(c, d, w.x), w.y);
      return true;
    }
  }
  return pixel(level, clamp(base + ivec2(floor(f)), ivec2(0), last), v);
}

bool elsewhere(int level, vec2 full, out vec4 v) {
  return look(level, ivec2(0), full / u_factor[level], v);
}

void main() {
  vec2 f = u_off + vec2(gl_FragCoord.x, u_high - gl_FragCoord.y) * u_step;
  ivec2 p = u_base + ivec2(floor(f));
  if (any(lessThan(p, ivec2(0))) || any(greaterThanEqual(p, u_size[u_level]))) discard;
  vec4 v;
  bool found = look(u_level, u_base, f, v);
  if (!found) {
    vec2 full = (vec2(u_base) + f) * u_factor[u_level];
    for (int k = u_level + 1; k < u_levels && !found; k++) found = elsewhere(k, full, v);
    for (int k = u_level - 1; k >= max(u_level - 2, 0) && !found; k--) found = elsewhere(k, full, v);
  }
  if (!found || isnan(v.r)) discard;
  if (u_labels) {
    if (v.r == 0.0) discard;
    color = vec4(texelFetch(u_lut, ivec2(int(v.r), 0), 0).rgb, u_opacity);
    return;
  }
  vec4 t = clamp((v - u_limits.x) / max(u_limits.y - u_limits.x, 1e-30), 0.0, 1.0);
  t = pow(t, vec4(u_gamma));
  if (u_comps == 1) color = vec4(texture(u_lut, vec2((t.r * 255.0 + 0.5) / 256.0, 0.5)).rgb, u_opacity);
  else color = vec4(t.rgb, u_opacity * (u_comps == 4 ? clamp(v.a / u_full, 0.0, 1.0) : 1.0));
}`

// A stroke is a box around a line; the distance to the line decides what is drawn.
const STROKE_VERTEX = `#version 300 es
layout(location = 0) in vec3 a_from;
layout(location = 1) in vec3 a_to;
layout(location = 2) in vec3 a_look;
layout(location = 3) in vec4 a_inside;
layout(location = 4) in vec4 a_edge;
uniform vec2 u_canvas;
flat out vec4 v_line;
flat out vec3 v_look;
flat out vec4 v_inside, v_edge;
void main() {
  vec2 along = a_to.xy - a_from.xy;
  float len = length(along);
  // Squares and crosses stand upright; everything else has no length then.
  vec2 u = len > 0.0 ? along / len : vec2(1, 0);
  vec2 corner = vec2(gl_VertexID & 1, gl_VertexID >> 1);
  float reach = a_look.x + 1.0;
  vec2 p = mix(a_from.xy - u * reach, a_to.xy + u * reach, corner.x) + vec2(-u.y, u.x) * reach * (corner.y * 2.0 - 1.0);
  v_line = vec4(a_from.xy, a_to.xy);
  v_look = a_look;
  v_inside = a_inside;
  v_edge = a_edge;
  gl_Position = vec4(p / u_canvas * vec2(2, -2) + vec2(-1, 1), 0, 1);
}`

const STROKE_FRAGMENT = `#version 300 es
precision highp float;
flat in vec4 v_line;
flat in vec3 v_look;
flat in vec4 v_inside, v_edge;
uniform vec2 u_canvas;
out vec4 color;
void main() {
  vec2 p = vec2(gl_FragCoord.x, u_canvas.y - gl_FragCoord.y);
  vec2 line = v_line.zw - v_line.xy;
  float len = dot(line, line);
  float t = len > 0.0 ? clamp(dot(p - v_line.xy, line) / len, 0.0, 1.0) : 0.0;
  vec2 e = abs(p - v_line.xy - line * t);
  float half_ = v_look.x;
  float d = v_look.z == 1.0 ? max(e.x, e.y) - half_
    : v_look.z == 2.0 ? max(min(e.x, e.y) - half_ * 0.3, max(e.x, e.y) - half_) : length(e) - half_;
  float covered = clamp(0.5 - d, 0.0, 1.0);
  if (covered == 0.0) discard;
  float inner = v_look.y > 0.0 ? clamp(0.5 - d - v_look.y, 0.0, 1.0) : 1.0;
  color = vec4(v_inside.rgb * v_inside.a * inner + v_edge.rgb * (1.0 - inner), v_inside.a * inner + 1.0 - inner) * covered;
}`

const CORNER_VERTEX = `#version 300 es
layout(location = 0) in vec3 a_at;
layout(location = 1) in vec4 a_color;
uniform vec2 u_canvas;
out vec4 v_color;
void main() {
  v_color = a_color;
  gl_Position = vec4(a_at.xy / u_canvas * vec2(2, -2) + vec2(-1, 1), 0, 1);
}`

const CORNER_FRAGMENT = `#version 300 es
precision highp float;
in vec4 v_color;
out vec4 color;
void main() { color = v_color; }`

// Lays a finished film of marks over the canvas.
const FILM_FRAGMENT = `#version 300 es
precision highp float;
uniform sampler2D u_film;
uniform float u_opacity;
uniform int u_blending;
out vec4 color;
void main() {
  vec4 c = texelFetch(u_film, ivec2(gl_FragCoord.xy), 0);
  if (c.a == 0.0) discard;
  color = u_blending == 2 ? vec4(c.rgb + 1.0 - c.a, 1) : u_blending == 3 ? c : c * u_opacity;
}`

function compile(vertex, fragment) {
  const program = gl.createProgram()
  for (const [kind, source] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]]) {
    const shader = gl.createShader(kind)
    gl.shaderSource(shader, source)
    gl.compileShader(shader)
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(shader))
    gl.attachShader(program, shader)
  }
  gl.linkProgram(program)
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program))
  const at = {}
  for (let i = 0; i < gl.getProgramParameter(program, gl.ACTIVE_UNIFORMS); i++) {
    const name = gl.getActiveUniform(program, i).name.replace('[0]', '')
    at[name] = gl.getUniformLocation(program, name)
  }
  return { program, at }
}

const programs = {}

// The array type, sampler, component type and texture formats for 1, 3 and 4 samples.
const formats = gl && {
  U8: [Uint8Array, 'usampler', gl.UNSIGNED_BYTE, { 1: gl.R8UI, 3: gl.RGB8UI, 4: gl.RGBA8UI }],
  I8: [Int8Array, 'isampler', gl.BYTE, { 1: gl.R8I, 3: gl.RGB8I, 4: gl.RGBA8I }],
  U16: [Uint16Array, 'usampler', gl.UNSIGNED_SHORT, { 1: gl.R16UI, 3: gl.RGB16UI, 4: gl.RGBA16UI }],
  I16: [Int16Array, 'isampler', gl.SHORT, { 1: gl.R16I, 3: gl.RGB16I, 4: gl.RGBA16I }],
  U32: [Uint32Array, 'usampler', gl.UNSIGNED_INT, { 1: gl.R32UI, 3: gl.RGB32UI, 4: gl.RGBA32UI }],
  I32: [Int32Array, 'isampler', gl.INT, { 1: gl.R32I, 3: gl.RGB32I, 4: gl.RGBA32I }],
  F32: [Float32Array, 'sampler', gl.FLOAT, { 1: gl.R32F, 3: gl.RGB32F, 4: gl.RGBA32F }],
}
const layouts = gl && {
  float: { 1: gl.RED, 3: gl.RGB, 4: gl.RGBA },
  whole: { 1: gl.RED_INTEGER, 3: gl.RGB_INTEGER, 4: gl.RGBA_INTEGER },
}

function texture(target, filter) {
  const made = gl.createTexture()
  gl.bindTexture(target, made)
  gl.texParameteri(target, gl.TEXTURE_MIN_FILTER, filter)
  gl.texParameteri(target, gl.TEXTURE_MAG_FILTER, filter)
  gl.texParameteri(target, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
  gl.texParameteri(target, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
  return made
}

/** The textures of one stage, and a copy of its pixels for the status bar. */
class Stage {
  constructor({ dtype, comps, slots, levels }) {
    const [Kind, sampler, type, sized] = formats[dtype]
    Object.assign(this, { Kind, type, comps, levels, pixels: [], named: '' })
    this.full = { U8: 255, U16: 65535 }[dtype] ?? 1
    this.layout = layouts[sampler === 'sampler' ? 'float' : 'whole'][comps]
    this.shader = programs[sampler] ??= compile(WHOLE, tiled(sampler))
    this.tiles = texture(gl.TEXTURE_2D_ARRAY, gl.NEAREST)
    gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 1, sized[comps], TILE, TILE, slots)
    this.table = texture(gl.TEXTURE_2D_ARRAY, gl.NEAREST)
    gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 1, gl.R16UI, TABLE, TABLE, levels.length)
    this.colors = texture(gl.TEXTURE_2D, gl.LINEAR)
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, 256, 1)
    this.sizes = new Int32Array(levels.flatMap((l) => [l.w, l.h]))
    this.factors = new Float32Array(levels.flatMap((l) => [l.fx, l.fy]))
  }

  free() {
    for (const t of [this.tiles, this.table, this.colors]) gl.deleteTexture(t)
  }

  store({ slot, level, ty, tx }, bytes) {
    const { w, h } = this.levels[level]
    const pixels = new this.Kind(bytes)
    const size = [Math.min(w - tx * TILE, TILE), Math.min(h - ty * TILE, TILE)]
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.tiles)
    gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, slot, ...size, 1, this.layout, this.type, pixels)
    this.pixels[slot] = pixels
  }

  /** Sets the pixels of a brush stroke on a tile that is here. */
  blot({ slot, width, value, runs }) {
    const pixels = this.pixels[slot]
    if (!pixels) return
    let [first, last] = [Infinity, 0]
    for (const { y, x0, x1 } of runs) {
      pixels.fill(value, y * width + x0, y * width + x1)
      first = Math.min(first, y)
      last = Math.max(last, y + 1)
    }
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.tiles)
    gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, first, slot, width, last - first, 1, this.layout, this.type, pixels, first * width)
  }

  draw(d, bottom) {
    const { program, at } = this.shader
    gl.useProgram(program)
    gl.activeTexture(gl.TEXTURE2)
    gl.bindTexture(gl.TEXTURE_2D, this.colors)
    if (d.colors !== this.named) {
      this.named = d.colors
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 256, 1, gl.RGBA, gl.UNSIGNED_BYTE, blood.colors(d.layer))
    }
    gl.activeTexture(gl.TEXTURE1)
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.table)
    if (d.table) {
      gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, 0, TABLE, TABLE, this.levels.length, gl.RED_INTEGER, gl.UNSIGNED_SHORT, blood.table(d.stage))
    }
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.tiles)
    gl.uniform1i(at.u_tiles, 0)
    gl.uniform1i(at.u_table, 1)
    gl.uniform1i(at.u_lut, 2)
    gl.uniform1f(at.u_high, canvas.height)
    gl.uniform2i(at.u_base, d.base_x, d.base_y)
    gl.uniform2f(at.u_off, d.off_x, d.off_y)
    gl.uniform2f(at.u_step, d.step_x, d.step_y)
    gl.uniform1i(at.u_level, d.level)
    gl.uniform1i(at.u_levels, this.levels.length)
    gl.uniform1i(at.u_comps, this.comps)
    gl.uniform2iv(at.u_size, this.sizes)
    gl.uniform2fv(at.u_factor, this.factors)
    gl.uniform2f(at.u_limits, d.lo, d.hi)
    gl.uniform1f(at.u_gamma, d.gamma)
    gl.uniform1f(at.u_opacity, d.opacity)
    gl.uniform1f(at.u_full, this.full)
    gl.uniform1i(at.u_linear, d.linear ? 1 : 0)
    gl.uniform1i(at.u_labels, d.labels ? 1 : 0)
    // Like napari, the bottom layer never mixes with the canvas behind it.
    gl.blendEquation(d.blending === 'minimum' && !bottom ? gl.MIN : gl.FUNC_ADD)
    if (d.blending === 'opaque' || (bottom && d.blending === 'minimum')) gl.blendFunc(gl.ONE, gl.ZERO)
    else gl.blendFunc(gl.SRC_ALPHA, d.blending === 'additive' ? gl.ONE : gl.ONE_MINUS_SRC_ALPHA)
    gl.drawArrays(gl.TRIANGLES, 0, 3)
  }
}

// ── Marks ───────────────────────────────────────────────────────────────────────────────────

let pens
const sketches = new Map()
const film = { wide: 0, high: 0 }

/** A vertex array over one buffer: per attribute its size, type and offset. */
function reader(stride, each, attributes) {
  const buffer = gl.createBuffer()
  const array = gl.createVertexArray()
  gl.bindVertexArray(array)
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
  attributes.forEach(([size, type, offset], i) => {
    gl.enableVertexAttribArray(i)
    gl.vertexAttribPointer(i, size, type, type === gl.UNSIGNED_BYTE, stride, offset)
    gl.vertexAttribDivisor(i, each)
  })
  gl.bindVertexArray(null)
  return { buffer, array, count: 0, stride }
}

function fill(into, bytes) {
  gl.bindBuffer(gl.ARRAY_BUFFER, into.buffer)
  gl.bufferData(gl.ARRAY_BUFFER, bytes, gl.DYNAMIC_DRAW)
  into.count = bytes.length / into.stride
}

/** A layer of marks: drawn on a film of its own first, so its opacity counts once. */
class Marks {
  constructor() {
    pens ??= { strokes: compile(STROKE_VERTEX, STROKE_FRAGMENT), corners: compile(CORNER_VERTEX, CORNER_FRAGMENT), film: compile(WHOLE, FILM_FRAGMENT) }
    this.strokes = reader(44, 1, [[3, gl.FLOAT, 0], [3, gl.FLOAT, 12], [3, gl.FLOAT, 24], [4, gl.UNSIGNED_BYTE, 36], [4, gl.UNSIGNED_BYTE, 40]])
    this.corners = reader(16, 0, [[3, gl.FLOAT, 0], [4, gl.UNSIGNED_BYTE, 12]])
  }

  free() {
    for (const { buffer, array } of [this.strokes, this.corners]) {
      gl.deleteBuffer(buffer)
      gl.deleteVertexArray(array)
    }
  }

  load(layer) {
    const { strokes, corners } = blood.sketch(layer)
    fill(this.strokes, strokes)
    fill(this.corners, corners)
  }

  draw({ opacity, blending }) {
    if (!this.strokes.count && !this.corners.count) return
    if (film.wide !== canvas.width || film.high !== canvas.height) {
      gl.deleteTexture(film.texture)
      film.target ??= gl.createFramebuffer()
      film.texture = texture(gl.TEXTURE_2D, gl.NEAREST)
      gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, canvas.width, canvas.height)
      gl.bindFramebuffer(gl.FRAMEBUFFER, film.target)
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, film.texture, 0)
      Object.assign(film, { wide: canvas.width, high: canvas.height })
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, film.target)
    gl.clearColor(0, 0, 0, 0)
    gl.clear(gl.COLOR_BUFFER_BIT)
    gl.blendEquation(gl.FUNC_ADD)
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
    for (const [kind, { array, count }] of [['corners', this.corners], ['strokes', this.strokes]]) {
      gl.useProgram(pens[kind].program)
      gl.uniform2f(pens[kind].at.u_canvas, canvas.width, canvas.height)
      gl.bindVertexArray(array)
      if (kind === 'corners') gl.drawArrays(gl.TRIANGLES, 0, count)
      else gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, count)
    }
    gl.bindVertexArray(null)
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    gl.useProgram(pens.film.program)
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, film.texture)
    gl.uniform1i(pens.film.at.u_film, 0)
    gl.uniform1f(pens.film.at.u_opacity, opacity)
    gl.uniform1i(pens.film.at.u_blending, ['translucent', 'additive', 'minimum', 'opaque'].indexOf(blending))
    gl.blendEquation(blending === 'minimum' ? gl.MIN : gl.FUNC_ADD)
    gl.blendFunc(gl.ONE, blending === 'additive' ? gl.ONE : gl.ONE_MINUS_SRC_ALPHA)
    gl.drawArrays(gl.TRIANGLES, 0, 3)
  }
}

// ── Pictures ────────────────────────────────────────────────────────────────────────────────

const PICTURE_FRAGMENT = `#version 300 es
precision highp float;
uniform sampler2D u_picture;
uniform vec2 u_canvas;
out vec4 color;
void main() { color = vec4(texture(u_picture, vec2(gl_FragCoord.x, u_canvas.y - gl_FragCoord.y) / u_canvas).rgb, 1); }`

let picture

/** Takes a picture from the server for the frames to come. */
export function hang(bitmap) {
  picture ??= { shader: compile(WHOLE, PICTURE_FRAGMENT), texture: texture(gl.TEXTURE_2D, gl.LINEAR) }
  gl.bindTexture(gl.TEXTURE_2D, picture.texture)
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, bitmap)
  bitmap.close()
}

function show() {
  gl.useProgram(picture.shader.program)
  gl.activeTexture(gl.TEXTURE0)
  gl.bindTexture(gl.TEXTURE_2D, picture.texture)
  gl.uniform1i(picture.shader.at.u_picture, 0)
  gl.uniform2f(picture.shader.at.u_canvas, canvas.width, canvas.height)
  gl.blendEquation(gl.FUNC_ADD)
  gl.blendFunc(gl.ONE, gl.ZERO)
  gl.drawArrays(gl.TRIANGLES, 0, 3)
}

const stages = new Map()

/** Draws a `Frame`. Textures are made when a stage first appears and freed when it is gone. */
export function draw(frame) {
  for (const [id, stage] of stages) {
    if (frame.stages.includes(id)) continue
    stage.free()
    stages.delete(id)
  }
  const drawn = frame.draws.flatMap((d) => (d.Marks ? [d.Marks.layer] : []))
  for (const [id, marks] of sketches) {
    if (drawn.includes(id)) continue
    marks.free()
    sketches.delete(id)
  }
  for (const id of frame.stages) if (!stages.has(id)) stages.set(id, new Stage(blood.sheet(id)))
  for (const blot of frame.blots) stages.get(blot.stage)?.blot(blot)
  gl.viewport(0, 0, canvas.width, canvas.height)
  gl.clearColor(0, 0, 0, 1)
  gl.clear(gl.COLOR_BUFFER_BIT)
  if (frame.solid && picture) show()
  frame.draws.forEach(({ Tiles, Marks: marks }, i) => {
    if (Tiles) return stages.get(Tiles.draw.stage).draw(Tiles.draw, i === 0)
    const known = sketches.get(marks.layer)
    const sketch = known ?? new Marks()
    sketches.set(marks.layer, sketch)
    if (marks.fresh || !known) sketch.load(marks.layer)
    sketch.draw(marks)
  })
}

/** Puts the pixels of a finished `Load` on the GPU, unless its stage is gone. */
export function store(load, bytes) {
  stages.get(load.stage)?.store(load, bytes)
}

/** The value at a `Probe`, or null while its tile is loading. */
export function value({ stage, slot, y, x, w }) {
  const { pixels, comps } = stages.get(stage) ?? {}
  if (slot === null || !pixels?.[slot]) return null
  return Array.from(pixels[slot].subarray((y * w + x) * comps, (y * w + x + 1) * comps))
}

/** Prepares the context. Returns whether there is one. */
export function start() {
  if (!gl) return false
  canvas.addEventListener('webglcontextlost', () => location.reload())
  gl.enable(gl.BLEND)
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1)
  return true
}
