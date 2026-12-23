// Drawing with WebGL2. Tiles sit in a texture array per stage; a page table says where, and the
// shader falls back to other resolutions where a tile is missing. `cli/paint.blood` does the same
// in software: keep them alike.

import * as blood from './blood.js'

const TILE = 512
const TABLE = 64
const MAX_LEVELS = 24
const canvas = document.getElementById('view')
export const gl = canvas.getContext('webgl2', { alpha: false, antialias: false, depth: false, powerPreference: 'high-performance' })

const VERTEX = `#version 300 es
void main() { gl_Position = vec4(gl_VertexID == 1 ? 3 : -1, gl_VertexID == 2 ? 3 : -1, 0, 1); }`

const fragment = (sampler) => `#version 300 es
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
uniform bool u_linear;
out vec4 color;

bool pixel(int level, ivec2 p, out vec4 v) {
  uint slot = texelFetch(u_table, ivec3((p >> 9) & ${TABLE - 1}, level), 0).r;
  if (slot == 0u) return false;
  v = vec4(texelFetch(u_tiles, ivec3(p & ${TILE - 1}, int(slot) - 1), 0));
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
  vec4 t = clamp((v - u_limits.x) / max(u_limits.y - u_limits.x, 1e-30), 0.0, 1.0);
  t = pow(t, vec4(u_gamma));
  if (u_comps == 1) color = vec4(texture(u_lut, vec2((t.r * 255.0 + 0.5) / 256.0, 0.5)).rgb, u_opacity);
  else color = vec4(t.rgb, u_opacity * (u_comps == 4 ? clamp(v.a / u_full, 0.0, 1.0) : 1.0));
}`

function compile(sampler) {
  const program = gl.createProgram()
  for (const [kind, source] of [[gl.VERTEX_SHADER, VERTEX], [gl.FRAGMENT_SHADER, fragment(sampler)]]) {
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
    this.shader = programs[sampler] ??= compile(sampler)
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
    // Like napari, the bottom layer never mixes with the canvas behind it.
    gl.blendEquation(d.blending === 'minimum' && !bottom ? gl.MIN : gl.FUNC_ADD)
    if (d.blending === 'opaque' || (bottom && d.blending === 'minimum')) gl.blendFunc(gl.ONE, gl.ZERO)
    else gl.blendFunc(gl.SRC_ALPHA, d.blending === 'additive' ? gl.ONE : gl.ONE_MINUS_SRC_ALPHA)
    gl.drawArrays(gl.TRIANGLES, 0, 3)
  }
}

const stages = new Map()

/** Draws a `Frame`. Textures are made when a stage first appears and freed when it is gone. */
export function draw(frame) {
  for (const [id, stage] of stages) {
    if (frame.stages.includes(id)) continue
    stage.free()
    stages.delete(id)
  }
  for (const id of frame.stages) if (!stages.has(id)) stages.set(id, new Stage(blood.sheet(id)))
  gl.viewport(0, 0, canvas.width, canvas.height)
  gl.clearColor(0, 0, 0, 1)
  gl.clear(gl.COLOR_BUFFER_BIT)
  frame.draws.forEach((d, i) => stages.get(d.stage).draw(d, i === 0))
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
