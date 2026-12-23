// The controls around the canvas. They show the shared scene and turn input into edits.

import * as blood from './blood.js'
import { $, bytes, refused, trouble } from './link.js'
import { make, send, tell } from './app.js'

let scene
let playing
let using = 'Pan'
const short = (x) => (Number.isInteger(x) ? String(x) : String(Number(x.toPrecision(5))))
const chosen = () => scene?.layers.find((l) => l.id === scene.selected)
const set = (layer, to) => make({ Set: { layer: layer.id, to } })
const change = (to) => chosen() && set(chosen(), to)

export const toggleSelected = () => chosen() && change({ Visible: { on: !chosen().visible } })
export const solid = () => !!scene?.solid
/** The tool in use. In 3D, and without a layer to work on, that is `Pan`. */
export const tool = () => (!solid() && toolsOf(chosen()).includes(using) ? using : 'Pan')
export function use(name) {
  // At once, not with the next frame: a click may follow right away.
  using = name
  tell({ Use: { tool: name } })
}
/** Removes the selected items, or the layer when none are. */
export const remove = () => {
  const items = chosen()?.marks?.chosen ?? []
  if (items.length && tool() !== 'Pan') make({ Erase: { layer: scene.selected, items } })
  else if (chosen()) make({ Remove: { layer: scene.selected } })
}
export const undo = (again) => chosen()?.kind === 'Labels' && make({ [again ? 'Redo' : 'Undo']: { layer: scene.selected } })
/** Takes the label under the pointer for the brush. */
export const pick = async () => {
  const [n] = await valueOf(under)
  if (n !== undefined) change({ Label: { n: Number(n) } })
}
/** Fits the contrast limits to the slice on screen. */
export const autoContrast = () => chosen()?.kind === 'Image' && send(`/api/contrast/${scene.selected}?slice=1`)

/** The place under the pointer, and the last answer about one. */
let under
let answer = {}
let asking = false
const placeOf = (probe) => (probe?.at.length ? `/api/value/${probe.layer}?at=${probe.at}&v=${probe.version}` : '')

/** The samples of the pixel at a `Probe`, which only the server knows. */
async function valueOf(probe) {
  const place = placeOf(probe)
  if (!place) return []
  if (place !== answer.place) answer = { place, value: JSON.parse(new TextDecoder().decode((await bytes(place)).body)) }
  return answer.value
}

/** Names the place under the pointer, once its value is known: the two always belong together. */
export async function showProbe(probe) {
  under = probe
  const place = placeOf(probe)
  if (!place || place === answer.place) {
    const value = place ? answer.value.join(', ') : probe?.value
    $('probe').textContent = probe ? probe.label + (value ? `: ${value}` : '') : ''
  } else if (!asking) {
    asking = true
    await valueOf(probe).catch(refused)
    asking = false
    // Not again for one the server has no answer to.
    if (placeOf(under) !== place || answer.place === place) showProbe(under)
  }
}

/** Makes an element with properties and children. */
function element(tag, properties = {}, ...children) {
  const made = Object.assign(document.createElement(tag), properties)
  made.append(...children)
  return made
}

const EYE = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>'
const PLAY = '<svg viewBox="0 0 12 12" aria-hidden="true"><path d="M2 1l9 5-9 5z"/></svg>'
const STOP = '<svg viewBox="0 0 12 12" aria-hidden="true"><path d="M2 2h8v8H2z"/></svg>'

/** The layer a row shows now; the scene is replaced on every change. */
const layerOf = (row) => scene.layers.find((l) => l.id === row.layer)

function layerRow(id) {
  const row = element('li', { layer: id, draggable: true })
  row.append(
    element('button', { className: 'eye', innerHTML: EYE, title: 'Show or hide (V)', onclick: () => set(layerOf(row), { Visible: { on: !layerOf(row).visible } }) }),
    element('canvas', { width: 1, height: 256 }),
    element('button', {
      className: 'name',
      onclick: () => make({ Select: { layer: id } }),
      ondblclick: () => {
        const text = prompt('Layer name', layerOf(row).name)
        if (text) set(layerOf(row), { Name: { text } })
      },
    }),
  )
  row.ondragstart = (event) => event.dataTransfer.setData('text/plain', id)
  row.ondragover = (event) => event.preventDefault()
  row.ondrop = (event) => {
    event.preventDefault()
    const layer = Number(event.dataTransfer.getData('text/plain'))
    if (layer && layer !== id) make({ Move: { layer, to: scene.layers.findIndex((l) => l.id === id) } })
  }
  return row
}

function axisRow(axis) {
  const slider = element('input', { type: 'range', min: 0, step: 1, oninput: () => tell({ Slide: { axis, to: slider.valueAsNumber } }) })
  const play = element('button', { onclick: () => tell({ Play: { axis } }) })
  return element('div', { className: 'axis' }, play, element('span', { className: 'title' }), slider, element('output'))
}

/** Keeps the children of `list` in step with `keys`, reusing the rows that stay. */
function rows(list, keys, build) {
  const old = new Map([...list.children].map((row) => [row.key, row]))
  const next = keys.map((key) => old.get(key) ?? Object.assign(build(key), { key }))
  if (next.length !== list.children.length || next.some((row, i) => row !== list.children[i])) list.replaceChildren(...next)
}

/** Sets a control's value unless the person is typing into it. */
function put(input, text) {
  if (document.activeElement !== input || input.type === 'range') input.value = text
}

/** Paints a colormap into a canvas when it is not there yet. */
function paintColors(target, layer) {
  const named = `${layer.kind} ${layer.colormap} ${layer.tint}`
  if (target.named === named) return
  target.named = named
  target.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(blood.colors(layer.id).buffer), target.width, target.height), 0, 0)
}

const hasColors = (l) => l.raster?.comps === 1 || !!l.marks

/** The tools that fit a layer. */
const toolsOf = (l) => (scene?.solid ? [] : {
  Labels: ['Pan', 'Paint', 'Erase', 'Fill', 'Pick'],
  Points: ['Pan', 'Add', 'Select'],
  Shapes: ['Pan', 'Select', 'Polygon', 'Rectangle', 'Ellipse', 'Line', 'Path'],
  Vectors: ['Pan', 'Select'],
  Tracks: ['Pan', 'Select'],
}[l?.kind] ?? [])

export function showPanel(panel) {
  ;({ scene, playing, tool: using } = panel)
  document.title = `${scene.title} · vein`
  if (!$('colormap').length) $('colormap').append(...[...blood.colormaps(), 'custom'].map((name) => new Option(name)))
  // The topmost layer comes first, as in napari.
  rows($('layers'), scene.layers.map((l) => l.id).reverse(), layerRow)
  for (const row of $('layers').children) {
    const l = layerOf(row)
    const [eye, color, name] = row.children
    row.classList.toggle('selected', l.id === scene.selected)
    eye.setAttribute('aria-pressed', l.visible)
    eye.setAttribute('aria-label', `show ${l.name}`)
    name.textContent = name.title = l.name
    color.hidden = !hasColors(l)
    if (hasColors(l)) paintColors(color, l)
  }
  const shown = scene.order.slice(scene.solid ? -3 : -2)
  rows($('axes'), scene.axes.map((_, i) => i).filter((i) => scene.axes[i].len > 1 && !shown.includes(i)), axisRow)
  for (const row of $('axes').children) {
    const axis = scene.axes[row.key]
    const [play, title, slider, out] = row.children
    title.textContent = axis.name
    slider.max = axis.len - 1
    slider.value = axis.at
    slider.setAttribute('aria-label', `axis ${axis.name}`)
    out.textContent = `${axis.at} / ${axis.len - 1}`
    row.classList.toggle('focus', scene.focus === row.key && $('axes').children.length > 1)
    play.innerHTML = playing === row.key ? STOP : PLAY
    play.setAttribute('aria-label', `${playing === row.key ? 'stop' : 'play'} axis ${axis.name}`)
  }
  $('roll').hidden = $('solid').hidden = scene.axes.length < 3
  $('solid').setAttribute('aria-pressed', scene.solid)
  $('controls').hidden = !chosen()
  $('save').disabled = !chosen() || chosen().kind === 'Image'
  $('view').classList.toggle('tool', tool() !== 'Pan')
  if (chosen()) showControls(chosen())
  $('scale').textContent = `${short(Number(panel.percent.toPrecision(3)))}%`
}

const hex = (rgb) => `#${rgb.toString(16).padStart(6, '0')}`
const rgb = (text) => parseInt(text.slice(1), 16)

function showControls(l) {
  $('about-name').textContent = l.name
  $('about').textContent = l.about
  put($('opacity'), l.opacity)
  $('opacity-out').textContent = l.opacity.toFixed(2)
  put($('gamma'), l.gamma)
  $('gamma-out').textContent = l.gamma.toFixed(2)
  put($('blending'), l.blending)
  put($('interpolation'), l.linear ? 'linear' : 'nearest')
  const image = l.kind === 'Image'
  const parts = {
    mono: image,
    colored: hasColors(l) && l.kind !== 'Labels',
    pixels: image && !scene.solid,
    solid: image && scene.solid,
    sized: l.kind === 'Points' || l.kind === 'Labels',
    lined: !!l.marks,
    edged: l.kind === 'Points' || l.kind === 'Shapes',
    dotted: l.kind === 'Points',
    timed: l.kind === 'Tracks',
    labeled: l.kind === 'Labels',
    countable: l.raster?.source > 0 && l.raster.comps === 1 && l.raster.dtype !== 'F32',
  }
  for (const [name, on] of Object.entries(parts)) for (const part of document.querySelectorAll(`.${name}`)) part.hidden = !on
  rows($('tools'), solid() ? [] : toolsOf(l), (name) => element('button', { textContent: name === 'Pan' ? 'move' : name.toLowerCase(), onclick: () => use(name) }))
  for (const button of $('tools').children) button.setAttribute('aria-pressed', button.key === tool())
  const { style } = l
  $('size').max = Math.max(100, style.size)
  $('size').step = style.size < 1 ? 'any' : 1
  put($('size'), style.size)
  $('size-out').textContent = short(style.size)
  $('width').max = Math.max(20, style.width)
  put($('width'), style.width)
  $('width-out').textContent = short(style.width)
  put($('edge'), hex(style.edge))
  $('filled').checked = style.filled
  put($('symbol'), style.symbol)
  $('tail').max = Math.max(100, style.tail)
  put($('tail'), style.tail)
  $('tail-out').textContent = style.tail
  put($('kind'), l.kind)
  put($('rendering'), style.rendering)
  if (l.kind === 'Labels') {
    put($('label'), style.label)
    const at = style.label ? ((style.label - 1) % 255 + 1) * 4 : 0
    const [r, g, b, a] = blood.colors(l.id).subarray(at, at + 4)
    $('label-color').style.background = a ? `rgb(${r}, ${g}, ${b})` : 'none'
  }
  put($('colormap'), l.colormap)
  if (hasColors(l)) paintColors($('swatch'), l)
  $('tint').hidden = l.colormap !== 'custom'
  put($('tint'), hex(l.tint))
  $('limits').inert = !l.limits
  if (!l.limits || !image) return
  const { lo, hi } = l.range
  const whole = l.raster?.dtype !== 'F32' && hi - lo > 1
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

$('opacity').oninput = () => change({ Opacity: { x: $('opacity').valueAsNumber } })
$('gamma').oninput = () => change({ Gamma: { x: $('gamma').valueAsNumber } })
$('low').oninput = () => change({ Limits: { lo: Math.min($('low').valueAsNumber, chosen().limits.hi), hi: chosen().limits.hi } })
$('high').oninput = () => change({ Limits: { lo: chosen().limits.lo, hi: Math.max($('high').valueAsNumber, chosen().limits.lo) } })
for (const id of ['low-number', 'high-number']) {
  $(id).onchange = () => {
    const x = Number($(id).value)
    $(id).blur()
    const { lo, hi } = chosen().limits
    if ($(id).value.trim() === '' || !Number.isFinite(x)) showControls(chosen())
    // Typing one limit past the other takes both there.
    else change({ Limits: id === 'low-number' ? { lo: x, hi: Math.max(x, hi) } : { lo: Math.min(x, lo), hi: x } })
  }
}
$('colormap').onchange = () => change({ Colormap: { name: $('colormap').value } })
$('tint').oninput = () => change({ Tint: { rgb: rgb($('tint').value) } })
$('blending').onchange = () => change({ Blending: { name: $('blending').value } })
$('interpolation').onchange = () => change({ Linear: { on: $('interpolation').value === 'linear' } })
$('auto').onclick = autoContrast
$('home').onclick = () => tell('Reset')
$('roll').onclick = () => make({ Order: { order: [...scene.order.slice(-1), ...scene.order.slice(0, -1)] } })
$('size').oninput = () => change({ Size: { x: $('size').valueAsNumber } })
$('width').oninput = () => change({ Width: { x: $('width').valueAsNumber } })
$('edge').oninput = () => change({ Edge: { rgb: rgb($('edge').value) } })
$('filled').onchange = () => change({ Filled: { on: $('filled').checked } })
$('symbol').onchange = () => change({ Symbol: { name: $('symbol').value } })
$('tail').oninput = () => change({ Tail: { n: $('tail').valueAsNumber } })
$('label').onchange = () => $('label').valueAsNumber >= 0 && change({ Label: { n: Math.trunc($('label').valueAsNumber) } })
$('kind').onchange = () => change({ Kind: { kind: $('kind').value } })
$('rendering').onchange = () => change({ Rendering: { name: $('rendering').value } })
$('solid').onclick = () => make({ Solid: { on: !scene.solid } })
$('undo').onclick = () => undo(false)
for (const button of $('new').querySelectorAll('[data-kind]')) button.onclick = () => tell({ New: { kind: button.dataset.kind } })

/** Downloads a layer the way `vein save` writes it. */
$('save').onclick = async () => {
  const l = chosen()
  const ending = l.kind === 'Labels' ? '.npy' : l.kind === 'Surface' ? '.obj' : '.csv'
  try {
    const parts = []
    for (let n = 0; n === 0 || parts[n - 1].byteLength; n++) parts.push((await bytes(`/api/save/${n}?layer=${l.id}`)).body)
    const link = element('a', { href: URL.createObjectURL(new Blob(parts)), download: l.name.replace(/\.\w+$/, '') + ending })
    link.click()
    setTimeout(() => URL.revokeObjectURL(link.href), 60000)
  } catch (error) {
    trouble(error.message)
  }
}
