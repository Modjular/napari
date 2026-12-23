// The viewer model, written in Blood: `core/viewer.blood` behind a few WebAssembly functions.

import { notice } from './link.js'

const ready = WebAssembly.instantiateStreaming(fetch('vein.wasm'), {})
let blood
let viewer = 0

/** Lends JSON to a call as pointer and length. */
function lend(value, call) {
  const text = new TextEncoder().encode(JSON.stringify(value))
  const at = blood.blood_alloc(text.length, 16) >>> 0
  new Uint8Array(blood.memory.buffer, at, text.length).set(text)
  const result = call(at, text.length)
  blood.blood_free(at, text.length)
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

const takeJson = (size) => (size ? JSON.parse(new TextDecoder().decode(take(size))) : null)

/** Starts over after a crash. The scene is on the server, so a new page shows the same. */
function crashed(error) {
  const last = Number(sessionStorage.crashed ?? 0)
  sessionStorage.crashed = Date.now()
  if (Date.now() - last > 10000) location.reload()
  else notice(`vein stopped: ${error.message}. Reload the page to try again.`)
  throw error
}

const guard = (call) => (...values) => {
  try {
    return call(...values)
  } catch (error) {
    return crashed(error)
  }
}

export async function open(scene) {
  const { exports } = (await ready).instance
  blood = Object.fromEntries(Object.entries(exports).map(([name, it]) => [name, typeof it === 'function' ? guard(it) : it]))
  blood.__wasm_call_ctors?.()
  viewer = lend(scene, (at, size) => blood.vein_open(at, size))
  if (!viewer) throw new Error('the viewer could not read the scene')
}

export const isOpen = () => viewer !== 0

/** Tells the viewer an `Act`, such as `{ Pan: { dx: 1, dy: 0 } }` or `'Reset'`. */
export function act(what) {
  if (!lend(what, (at, size) => blood.vein_act(viewer, at, size))) throw new Error(`the viewer does not know ${JSON.stringify(what)}`)
}

export const frame = (now) => takeJson(blood.vein_frame(viewer, now))
export const panel = () => takeJson(blood.vein_panel(viewer))
export const sheet = (stage) => takeJson(blood.vein_sheet(viewer, stage))
export const colormaps = () => takeJson(blood.vein_colormaps(viewer))
export const table = (stage) => new Uint16Array(take(blood.vein_table(viewer, stage)).buffer)
/** The strokes and corners of a layer of marks as raw bytes. */
export function sketch(layer) {
  const bytes = take(blood.vein_sketch(viewer, layer))
  const end = 4 + new DataView(bytes.buffer).getUint32(0, true) * 44
  return { strokes: bytes.subarray(4, end), corners: bytes.subarray(end) }
}
export const colors = (layer) => take(blood.vein_colors(viewer, layer))
