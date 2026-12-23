// The page around the viewer model. The model, written in Blood, decides what to load, draw and
// send; this file runs its frames and hands it the pointer, the keys and the server's edits.

import * as blood from './blood.js'
import * as gpu from './gpu.js'
import { $, Refused, bytes, client, follow, notice, post, trouble } from './link.js'
import { autoContrast, pick, remove, showPanel, showProbe, solid, toggleSelected, tool, undo, use } from './panel.js'

const canvas = $('view')
let session = ''

// ── Frames ──────────────────────────────────────────────────────────────────────────────────

let scheduled = false

function redraw() {
  if (scheduled || !blood.isOpen()) return
  scheduled = true
  requestAnimationFrame(render)
}

/** Tells the viewer an `Act` and draws again. */
export function tell(act) {
  if (!blood.isOpen()) return
  blood.act(act)
  redraw()
}

export const make = (edit) => tell({ Make: { edit } })

const zoom = ([x, y], by) => tell({ Zoom: { x, y, by } })

function render(now) {
  scheduled = false
  const frame = blood.frame(now)
  gpu.draw(frame)
  frame.loads.forEach(load)
  if (frame.shot) shoot(frame.shot)
  if (frame.edits.length) send('/api/edit', { client, edits: frame.edits })
  frame.ranges.forEach((layer) => send(`/api/contrast/${layer}`))
  showProbe(frame.probe)
  document.body.classList.toggle('busy', frame.busy)
  if (frame.changed) showPanel(blood.panel())
  if (frame.again) redraw()
}

async function load(l) {
  let ok = false
  try {
    gpu.store(l, await bytes(`/api/tile/${l.layer}/${l.level}/${l.ty}/${l.tx}?c=${l.row},${l.col}&i=${l.index}&as=${l.labels ? 'labels' : 'image'}&v=${session}.${l.version}`))
    ok = true
  } catch (error) {
    trouble(error.message)
  }
  tell({ Loaded: { id: l.id, ok } })
}

let newest = 0

/** Has the server draw the 3D view and shows it, unless a later picture was faster. */
async function shoot(shot) {
  try {
    const picture = await createImageBitmap(new Blob([await bytes('/api/shot', { method: 'POST', body: JSON.stringify(shot) })]))
    if (shot.id > newest) {
      newest = shot.id
      gpu.hang(picture)
    }
  } catch (error) {
    trouble(error.message)
  }
  tell('Shown')
}

let last = Promise.resolve()

/** Posts one request after the other, so the server sees them in the order they were made. */
export function send(path, body) {
  last = last.then(() => post(path, body)).catch((error) => trouble(error.message))
}

// ── Pointer and keys ────────────────────────────────────────────────────────────────────────

const pointers = new Map()
/** The pointer a tool holds, when it is not the camera that moves. */
let held = null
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
  const at = place(event)
  if (event.button === 0 && tool() !== 'Pan' && !pointers.size && held === null) {
    if (tool() === 'Pick') return pick()
    held = event.pointerId
    return tell({ Press: { x: at[0], y: at[1], more: event.shiftKey } })
  }
  pointers.set(event.pointerId, at)
}
canvas.onpointermove = (event) => {
  const at = place(event)
  if (pointers.has(event.pointerId)) {
    const before = middle()
    pointers.set(event.pointerId, at)
    const after = middle()
    // In 3D one finger or button turns; two fingers, shift or the middle button move.
    const turning = solid() && pointers.size === 1 && !event.shiftKey && !(event.buttons & 4)
    tell({ [turning ? 'Orbit' : 'Pan']: { dx: after.x - before.x, dy: after.y - before.y } })
    if (before.spread > 0 && after.spread > 0) zoom([after.x, after.y], after.spread / before.spread)
  }
  // Paths and polygons follow the pointer between clicks too.
  if (tool() !== 'Pan') {
    const steps = event.getCoalescedEvents?.() ?? []
    for (const step of steps.length ? steps : [event]) {
      const [x, y] = place(step)
      tell({ Drag: { x, y } })
    }
  }
  tell({ Point: { x: at[0], y: at[1] } })
}
canvas.onpointerup = canvas.onpointercancel = (event) => {
  pointers.delete(event.pointerId)
  if (held !== event.pointerId) return
  held = null
  const [x, y] = place(event)
  tell({ Release: { x, y } })
}
canvas.onpointerleave = () => tell('Leave')
canvas.ondblclick = (event) => tool() !== 'Pan' ? tell('Finish') : zoom(place(event), event.altKey ? 0.5 : 2)

let turned = 0
canvas.addEventListener('wheel', (event) => {
  event.preventDefault()
  const unit = [1, 33, 400][event.deltaMode]
  // Browsers turn shift and the wheel into a sideways scroll.
  const amount = (event.deltaY || event.deltaX) * unit
  if (event.shiftKey) {
    turned += amount
    const steps = Math.trunc(turned / 50)
    turned -= steps * 50
    if (steps) tell({ Step: { by: steps } })
  } else {
    // Pinching a trackpad arrives as a wheel with ctrl and much smaller steps.
    zoom(place(event), Math.exp(-amount * (event.ctrlKey ? 0.01 : 0.0015)))
  }
}, { passive: false })

addEventListener('keydown', (event) => {
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'z' && !event.target.matches?.('input[type=text]')) {
    event.preventDefault()
    return undo(event.shiftKey)
  }
  if (event.ctrlKey || event.metaKey) return
  const typing = event.target.matches?.('input, select')
  if (event.altKey) {
    if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      event.preventDefault()
      tell({ Turn: { by: event.key === 'ArrowUp' ? -1 : 1 } })
    }
    return
  }
  if (typing) return
  const box = canvas.getBoundingClientRect()
  const middle = [box.width / 2, box.height / 2]
  const does = {
    ArrowLeft: () => tell({ Step: { by: -1 } }),
    ArrowRight: () => tell({ Step: { by: 1 } }),
    Home: () => tell('Reset'),
    '+': () => zoom(middle, 1.25),
    '=': () => zoom(middle, 1.25),
    '-': () => zoom(middle, 0.8),
    v: toggleSelected,
    Delete: remove,
    Backspace: remove,
    Enter: () => tell('Finish'),
    Escape: () => use('Pan'),
    c: autoContrast,
  }[event.key]
  if (!does) return
  event.preventDefault()
  does()
})

function fit() {
  const ratio = devicePixelRatio || 1
  const box = canvas.getBoundingClientRect()
  canvas.width = Math.max(Math.round(box.width * ratio), 1)
  canvas.height = Math.max(Math.round(box.height * ratio), 1)
  blood.act({ Resize: { canvas: { wide: canvas.width, high: canvas.height, ratio } } })
  // Resizing clears the canvas, so draw before the browser shows it.
  render(performance.now())
}

// ── Start ───────────────────────────────────────────────────────────────────────────────────

const failed = (error) => {
  if (!(error instanceof Refused && !$('notice').hidden)) notice(`vein stopped: ${error.message}`)
}

/** Takes the server's scene: opens the viewer the first time, later catches up. */
async function restart(scene, from) {
  // Another `vein show` answers at this address now, with other images.
  if (session && from !== session) return location.reload()
  session = from
  if (blood.isOpen()) return tell({ Restart: { scene } })
  await blood.open(scene)
  new ResizeObserver(fit).observe(canvas)
}

if (gpu.start()) follow({ restart, receive: (edits, mine) => tell({ Receive: { edits, mine } }) }).catch(failed)
else notice('This browser has no WebGL2, which vein needs to draw images.')
