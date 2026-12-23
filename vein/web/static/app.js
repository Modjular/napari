// The page around the viewer model. `vein.wasm`, written in Blood, decides what to load and draw;
// this file moves bytes: it fetches tiles, feeds WebGL2 and keeps the controls in step.

const TILE = 512
const TABLE = 64
const MAX_LEVELS = 24
const $ = (id) => document.getElementById(id)
const canvas = $('view')

// ── Server ──────────────────────────────────────────────────────────────────────────────────

// The token arrives in the address once and then stays with this tab, out of the history.
const address = new URL(location.href)
if (address.searchParams.has('token')) {
  sessionStorage.setItem('token', address.searchParams.get('token'))
  address.searchParams.delete('token')
  history.replaceState(null, '', address)
}
const headers = { Authorization: `Bearer ${sessionStorage.getItem('token') ?? ''}` }

class Refused extends Error {}

function notice(text) {
  $('notice').textContent = text
  $('notice').hidden = false
}

const pause = (ms) => new Promise((done) => setTimeout(done, ms))

/** Fetches from the API, waiting out a busy server or a dropped connection. */
async function api(path) {
  for (let wait = 250; ; wait = Math.min(wait * 2, 4000)) {
    let answer
    try {
      answer = await fetch(path, { headers })
      if (answer.ok) {
        const body = await answer.arrayBuffer()
        $('trouble').textContent = ''
        return body
      }
    } catch {
      $('trouble').textContent = 'no connection to the server, trying again…'
      await pause(wait)
      continue
    }
    if (answer.status === 401) {
      notice('This address is not valid any more. Open the one vein printed in the terminal, including its token.')
      throw new Refused('not authorized')
    }
    if (answer.status !== 503) throw new Refused((await answer.text()).trim())
    await pause(wait)
  }
}

const json = async (path) => JSON.parse(new TextDecoder().decode(await api(path)))

// ── Blood ───────────────────────────────────────────────────────────────────────────────────

let blood
let viewer

/** Lends `bytes` to a call as pointer and length. */
function lend(bytes, call) {
  const at = blood.blood_alloc(bytes.length, 16) >>> 0
  new Uint8Array(blood.memory.buffer, at, bytes.length).set(bytes)
  const result = call(at, bytes.length)
  blood.blood_free(at, bytes.length)
  return result
}

/** Copies out the `size` bytes the last call left behind. */
function take(size) {
  const at = blood.blood_alloc(size, 16) >>> 0
  blood.vein_read(viewer, at, size)
  const bytes = new Uint8Array(blood.memory.buffer, at, size).slice()
  blood.blood_free(at, size)
  return bytes
}

const takeJson = (size) => JSON.parse(new TextDecoder().decode(take(size)))

/** Calls `vein_<name>` on the viewer and draws again. */
function tell(name, ...rest) {
  blood[`vein_${name}`](viewer, ...rest)
  redraw()
}

function tellName(layer, what, text) {
  lend(new TextEncoder().encode(text), (at, size) => blood.vein_name(viewer, layer, what, at, size))
  redraw()
}

// ── WebGL ───────────────────────────────────────────────────────────────────────────────────

const gl = canvas.getContext('webgl2', { alpha: false, antialias: false, depth: false, powerPreference: 'high-performance' })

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
  uint8: [Uint8Array, 'usampler', gl.UNSIGNED_BYTE, { 1: gl.R8UI, 3: gl.RGB8UI, 4: gl.RGBA8UI }],
  int8: [Int8Array, 'isampler', gl.BYTE, { 1: gl.R8I, 3: gl.RGB8I, 4: gl.RGBA8I }],
  uint16: [Uint16Array, 'usampler', gl.UNSIGNED_SHORT, { 1: gl.R16UI, 3: gl.RGB16UI, 4: gl.RGBA16UI }],
  int16: [Int16Array, 'isampler', gl.SHORT, { 1: gl.R16I, 3: gl.RGB16I, 4: gl.RGBA16I }],
  uint32: [Uint32Array, 'usampler', gl.UNSIGNED_INT, { 1: gl.R32UI, 3: gl.RGB32UI, 4: gl.RGBA32UI }],
  int32: [Int32Array, 'isampler', gl.INT, { 1: gl.R32I, 3: gl.RGB32I, 4: gl.RGBA32I }],
  float32: [Float32Array, 'sampler', gl.FLOAT, { 1: gl.R32F, 3: gl.RGB32F, 4: gl.RGBA32F }],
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

/** One image layer's textures, and a copy of its pixels for the status bar. */
class GpuLayer {
  constructor(meta, slots) {
    this.meta = meta
    const [Kind, sampler, type, sized] = formats[meta.dtype]
    Object.assign(this, { Kind, type, slots, pixels: [], lut: 0 })
    this.layout = layouts[sampler === 'sampler' ? 'float' : 'whole'][meta.comps]
    this.shader = programs[sampler] ??= compile(sampler)
    this.tiles = texture(gl.TEXTURE_2D_ARRAY, gl.NEAREST)
    gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 1, sized[meta.comps], TILE, TILE, slots)
    this.table = texture(gl.TEXTURE_2D_ARRAY, gl.NEAREST)
    gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 1, gl.R16UI, TABLE, TABLE, meta.levels.length)
    this.colors = texture(gl.TEXTURE_2D, gl.LINEAR)
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, 256, 1)
    this.sizes = new Int32Array(meta.levels.flatMap((l) => [l.w, l.h]))
    this.factors = new Float32Array(meta.levels.flatMap((l) => [l.fx, l.fy]))
  }

  store({ slot, level, ty, tx }, bytes) {
    const { w, h } = this.meta.levels[level]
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
    if (d.lut !== this.lut) {
      this.lut = d.lut
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 256, 1, gl.RGBA, gl.UNSIGNED_BYTE, take(blood.vein_lut(viewer, d.layer)))
    }
    gl.activeTexture(gl.TEXTURE1)
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.table)
    if (d.table) {
      const entries = new Uint16Array(take(blood.vein_table(viewer, d.layer)).buffer)
      gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, 0, TABLE, TABLE, this.meta.levels.length, gl.RED_INTEGER, gl.UNSIGNED_SHORT, entries)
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
    gl.uniform1i(at.u_levels, this.meta.levels.length)
    gl.uniform1i(at.u_comps, this.meta.comps)
    gl.uniform2iv(at.u_size, this.sizes)
    gl.uniform2fv(at.u_factor, this.factors)
    gl.uniform2f(at.u_limits, d.lo, d.hi)
    gl.uniform1f(at.u_gamma, d.gamma)
    gl.uniform1f(at.u_opacity, d.opacity)
    gl.uniform1f(at.u_full, { uint8: 255, uint16: 65535 }[this.meta.dtype] ?? 1)
    gl.uniform1i(at.u_linear, d.linear ? 1 : 0)
    // Like napari, the bottom layer never mixes with the canvas behind it.
    gl.blendEquation(d.blending === 'minimum' && !bottom ? gl.MIN : gl.FUNC_ADD)
    if (d.blending === 'opaque' || (bottom && d.blending === 'minimum')) gl.blendFunc(gl.ONE, gl.ZERO)
    else gl.blendFunc(gl.SRC_ALPHA, d.blending === 'additive' ? gl.ONE : gl.ONE_MINUS_SRC_ALPHA)
    gl.drawArrays(gl.TRIANGLES, 0, 3)
  }

  /** The value at a probe, or null while its tile is loading. */
  value({ slot, y, x, w }) {
    const pixels = slot === null ? undefined : this.pixels[slot]
    if (!pixels) return null
    const n = this.meta.comps
    return Array.from(pixels.subarray((y * w + x) * n, (y * w + x + 1) * n))
  }
}

// ── Frames ──────────────────────────────────────────────────────────────────────────────────

let meta
let gpu = []
let scheduled = false

function redraw() {
  if (scheduled || !viewer) return
  scheduled = true
  requestAnimationFrame(render)
}

function render(now) {
  scheduled = false
  const frame = takeJson(blood.vein_frame(viewer, now))
  gl.viewport(0, 0, canvas.width, canvas.height)
  gl.clearColor(0, 0, 0, 1)
  gl.clear(gl.COLOR_BUFFER_BIT)
  frame.draws.forEach((d, i) => gpu[d.layer].draw(d, i === 0))
  frame.loads.forEach(load)
  frame.ranges.forEach((layer) => range(layer, `/api/range/${layer}`, false))
  showProbe(frame.probe)
  document.body.classList.toggle('busy', frame.busy)
  if (frame.changed) showPanel(takeJson(blood.vein_panel(viewer)))
  if (frame.again) redraw()
}

async function load(l) {
  let ok = 0
  try {
    const bytes = await api(`/api/tile/${l.layer}/${l.level}/${l.ty}/${l.tx}?i=${l.index}&v=${meta.session}`)
    gpu[l.layer].store(l, bytes)
    ok = 1
  } catch (error) {
    $('trouble').textContent = error.message
  }
  tell('loaded', l.id, ok)
}

async function range(layer, path, apply) {
  try {
    const { lo, hi } = await json(path)
    tell('range', layer, lo, hi, apply ? 1 : 0)
  } catch (error) {
    $('trouble').textContent = error.message
  }
}

/** Fits the contrast limits to the slice on screen. */
function autoContrast() {
  const layer = panel.selected
  const size = blood.vein_current(viewer, layer)
  if (size >= 0) range(layer, `/api/range/${layer}?i=${new TextDecoder().decode(take(size))}`, true)
}

// ── Controls ────────────────────────────────────────────────────────────────────────────────

let panel
const short = (x) => (Number.isInteger(x) ? String(x) : String(Number(x.toPrecision(5))))

function showProbe(probe) {
  let text = ''
  if (probe) {
    const value = gpu[probe.layer].value(probe)
    text = probe.label
    if (value) text += `: ${probe.mean ? '≈ ' : ''}${value.map(short).join(', ')}`
  }
  $('probe').textContent = text
}

const EYE = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>'
const PLAY = '<svg viewBox="0 0 12 12" aria-hidden="true"><path d="M2 1l9 5-9 5z"/></svg>'
const STOP = '<svg viewBox="0 0 12 12" aria-hidden="true"><path d="M2 2h8v8H2z"/></svg>'

/** Creates the rows that never change in number: one per layer and one per axis. */
function buildPanel() {
  // The topmost layer comes first, as in napari.
  meta.layers.forEach((layer, i) => {
    const row = document.createElement('li')
    const eye = document.createElement('button')
    eye.className = 'eye'
    eye.innerHTML = EYE
    eye.title = 'Show or hide (V)'
    eye.setAttribute('aria-label', `show ${layer.name}`)
    eye.onclick = () => tell('set', i, 0, panel.layers[i].visible ? 0 : 1)
    const color = document.createElement('canvas')
    color.width = 1
    color.height = 256
    const name = document.createElement('button')
    name.className = 'name'
    name.textContent = name.title = layer.name
    name.onclick = () => tell('select', i)
    row.append(eye, color, name)
    $('layers').prepend(row)
  })
  for (const [i, axis] of panel.axes.entries()) {
    const row = document.createElement('div')
    row.className = 'axis'
    const play = document.createElement('button')
    play.onclick = () => tell('play', i)
    const title = document.createElement('span')
    title.className = 'title'
    title.textContent = axis.name
    const slider = document.createElement('input')
    Object.assign(slider, { type: 'range', min: 0, max: axis.len - 1, step: 1 })
    slider.setAttribute('aria-label', `axis ${axis.name}`)
    slider.oninput = () => tell('axis', i, slider.valueAsNumber)
    row.append(play, title, slider, document.createElement('output'))
    row.hidden = axis.len < 2
    $('axes').append(row)
  }
}

/** Sets a control's value unless the person is typing into it. */
function put(input, value) {
  if (document.activeElement !== input || input.type === 'range') input.value = value
}

function paintColors(target, layer, upright) {
  const colors = take(blood.vein_lut(viewer, layer))
  const image = new ImageData(new Uint8ClampedArray(colors.buffer), upright ? 1 : 256, upright ? 256 : 1)
  target.getContext('2d').putImageData(image, 0, 0)
}

function showPanel(next) {
  const first = !panel
  const before = panel
  panel = next
  if (first) {
    buildPanel()
    $('colormap').append(...panel.colormaps.map((name) => new Option(name)))
    if (panel.layers.some((l) => l.colormap === 'custom')) $('colormap').append(new Option('custom'))
    $('controls').hidden = panel.layers.length === 0
  }
  panel.axes.forEach((axis, i) => {
    const row = $('axes').children[i]
    const [play, , slider, out] = row.children
    const playing = panel.playing === i
    slider.value = axis.at
    out.textContent = `${axis.at} / ${axis.len - 1}`
    row.classList.toggle('focus', panel.focus === i && panel.axes.length > 1)
    play.innerHTML = playing ? STOP : PLAY
    play.setAttribute('aria-label', `${playing ? 'stop' : 'play'} axis ${axis.name}`)
  })
  panel.layers.forEach((l, i) => {
    const row = $('layers').children[panel.layers.length - 1 - i]
    row.classList.toggle('selected', i === panel.selected)
    row.children[0].setAttribute('aria-pressed', l.visible)
    row.children[1].hidden = l.rgb
    if (first || before.layers[i].colormap !== l.colormap) paintColors(row.children[1], i, true)
  })
  const l = panel.layers[panel.selected]
  if (l) showControls(l)
  $('scale').textContent = `${short(Number((panel.zoom * 100).toPrecision(3)))}%`
}

function showControls(l) {
  $('about-name').textContent = l.name
  $('about').textContent = l.about
  put($('opacity'), l.opacity)
  $('opacity-out').textContent = l.opacity.toFixed(2)
  put($('gamma'), l.gamma)
  $('gamma-out').textContent = l.gamma.toFixed(2)
  put($('blending'), l.blending)
  put($('interpolation'), l.linear ? 'linear' : 'nearest')
  for (const part of document.querySelectorAll('.mono')) part.hidden = l.rgb
  put($('colormap'), l.colormap)
  paintColors($('swatch'), panel.selected, false)
  $('limits').inert = !l.limits
  if (!l.limits) return
  const { lo, hi } = l.range
  const whole = !meta.layers[panel.selected].dtype.startsWith('float') && hi - lo > 1
  for (const id of ['low', 'high']) Object.assign($(id), { min: lo, max: hi, step: whole ? 1 : 'any' })
  $('low').value = l.limits.lo
  $('high').value = l.limits.hi
  put($('low-number'), short(l.limits.lo))
  put($('high-number'), short(l.limits.hi))
  const share = (x) => ((x - lo) / (hi - lo)) * 100
  const [from, to] = [share(l.limits.lo), share(l.limits.hi)]
  const track = document.querySelector('.pair .track')
  track.style.backgroundSize = `${to - from}% 100%`
  track.style.backgroundPosition = `${to - from >= 100 ? 0 : (from / (100 - (to - from))) * 100}% 0`
  // When both thumbs sit at the top end, the lower one must stay reachable.
  $('low').style.zIndex = from > 50 ? 1 : 0
}

const setting = (what, id) => ($(id).oninput = () => tell('set', panel.selected, what, $(id).valueAsNumber))
setting(1, 'opacity')
setting(2, 'gamma')
$('low').oninput = () => tell('set', panel.selected, 3, Math.min($('low').valueAsNumber, panel.layers[panel.selected].limits.hi))
$('high').oninput = () => tell('set', panel.selected, 4, Math.max($('high').valueAsNumber, panel.layers[panel.selected].limits.lo))
for (const [what, id] of [[3, 'low-number'], [4, 'high-number']]) {
  $(id).onchange = () => {
    const x = Number($(id).value)
    $(id).blur()
    if ($(id).value.trim() !== '' && Number.isFinite(x)) tell('set', panel.selected, what, x)
    else showControls(panel.layers[panel.selected])
  }
}
$('colormap').onchange = () => tellName(panel.selected, 0, $('colormap').value)
$('blending').onchange = () => tellName(panel.selected, 1, $('blending').value)
$('interpolation').onchange = () => tell('set', panel.selected, 5, $('interpolation').value === 'linear' ? 1 : 0)
$('auto').onclick = autoContrast
$('home').onclick = () => tell('reset')

// ── Pointer and keys ────────────────────────────────────────────────────────────────────────

const pointers = new Map()
const place = (event) => {
  const box = canvas.getBoundingClientRect()
  return [event.clientX - box.left, event.clientY - box.top]
}
const middle = () => {
  const all = [...pointers.values()]
  const [x, y] = [0, 1].map((k) => all.reduce((sum, p) => sum + p[k], 0) / all.length)
  return { x, y, spread: all.length > 1 ? Math.hypot(all[0][0] - all[1][0], all[0][1] - all[1][1]) : 0 }
}

canvas.onpointerdown = (event) => {
  if (event.button > 1) return
  canvas.setPointerCapture(event.pointerId)
  pointers.set(event.pointerId, place(event))
}
canvas.onpointermove = (event) => {
  if (!viewer) return
  const at = place(event)
  if (pointers.has(event.pointerId)) {
    const before = middle()
    pointers.set(event.pointerId, at)
    const after = middle()
    tell('pan', after.x - before.x, after.y - before.y)
    if (before.spread > 0 && after.spread > 0) tell('zoom', after.x, after.y, after.spread / before.spread)
  }
  tell('point', ...at, 1)
}
canvas.onpointerup = canvas.onpointercancel = (event) => pointers.delete(event.pointerId)
canvas.onpointerleave = () => viewer && tell('point', 0, 0, 0)
canvas.ondblclick = (event) => viewer && tell('zoom', ...place(event), event.altKey ? 0.5 : 2)

let turned = 0
canvas.addEventListener('wheel', (event) => {
  event.preventDefault()
  if (!viewer) return
  const unit = [1, 33, 400][event.deltaMode]
  // Browsers turn shift and the wheel into a sideways scroll.
  const amount = (event.deltaY || event.deltaX) * unit
  if (event.shiftKey) {
    turned += amount
    const steps = Math.trunc(turned / 50)
    turned -= steps * 50
    if (steps) tell('step', steps)
  } else {
    // Pinching a trackpad arrives as a wheel with ctrl and much smaller steps.
    tell('zoom', ...place(event), Math.exp(-amount * (event.ctrlKey ? 0.01 : 0.0015)))
  }
}, { passive: false })

addEventListener('keydown', (event) => {
  if (!viewer || event.ctrlKey || event.metaKey) return
  const typing = event.target.matches?.('input, select')
  if (event.altKey) {
    if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      event.preventDefault()
      tell('focus', event.key === 'ArrowUp' ? -1 : 1)
    }
    return
  }
  if (typing) return
  const box = canvas.getBoundingClientRect()
  const act = {
    ArrowLeft: () => tell('step', -1),
    ArrowRight: () => tell('step', 1),
    Home: () => tell('reset'),
    '+': () => tell('zoom', box.width / 2, box.height / 2, 1.25),
    '=': () => tell('zoom', box.width / 2, box.height / 2, 1.25),
    '-': () => tell('zoom', box.width / 2, box.height / 2, 0.8),
    v: () => tell('set', panel.selected, 0, panel.layers[panel.selected].visible ? 0 : 1),
    c: autoContrast,
  }[event.key]
  if (!act) return
  event.preventDefault()
  act()
})

function fit() {
  const ratio = devicePixelRatio || 1
  const box = canvas.getBoundingClientRect()
  canvas.width = Math.max(Math.round(box.width * ratio), 1)
  canvas.height = Math.max(Math.round(box.height * ratio), 1)
  blood.vein_resize(viewer, canvas.width, canvas.height, ratio)
  // Resizing clears the canvas, so draw before the browser shows it.
  render(performance.now())
}

// ── Start ───────────────────────────────────────────────────────────────────────────────────

async function start() {
  if (!gl) return notice('This browser has no WebGL2, which vein needs to draw images.')
  canvas.addEventListener('webglcontextlost', () => location.reload())
  gl.enable(gl.BLEND)
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1)
  const wasm = WebAssembly.instantiateStreaming(fetch('vein.wasm'), {})
  const body = new Uint8Array(await api('/api/meta'))
  meta = JSON.parse(new TextDecoder().decode(body))
  blood = (await wasm).instance.exports
  blood.__wasm_call_ctors?.()
  viewer = lend(body, (at, size) => blood.vein_open(at, size))
  if (!viewer) return notice('The viewer could not read the image description.')
  document.title = `${meta.title} · vein`
  gpu = takeJson(blood.vein_panel(viewer)).layers.map((l, i) => new GpuLayer(meta.layers[i], l.slots))
  if (gl.getError() === gl.OUT_OF_MEMORY) notice('This device does not have enough graphics memory for these layers.')
  new ResizeObserver(fit).observe(canvas)
}

start().catch((error) => {
  if (error instanceof Refused && !$('notice').hidden) return
  notice(`vein could not start: ${error.message}`)
})
