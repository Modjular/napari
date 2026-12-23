// The canvas. The server draws; this file keeps its pictures and puts them where the viewer says,
// with what the tool is drawing on top.

import * as blood from './blood.js'
import { $, bytes } from './link.js'

export const canvas = $('view')
const context = canvas.getContext('2d', { alpha: false })

/** Pictures by id: a bitmap, or how to stop waiting for one. */
const prints = new Map()

/**
 * Has the server draw a `Shot`. Returns what the picture shows, or null when it was given up
 * meanwhile.
 */
export async function shoot(shot) {
  const given = new AbortController()
  prints.set(shot.id, { stop: () => given.abort() })
  try {
    const { body, headers } = await bytes('/api/shot', { method: 'POST', body: JSON.stringify(shot), signal: given.signal })
    const bitmap = await createImageBitmap(new Blob([body]))
    if (!prints.has(shot.id)) return bitmap.close() ?? null
    prints.set(shot.id, { bitmap })
    const [last, rev, whole] = headers.get('Vein-Shows').split(' ')
    return { last: Number(last), rev: Number(rev), whole: whole === 'true', fault: decodeURIComponent(headers.get('Vein-Fault')) }
  } catch (error) {
    if (given.signal.aborted) return null
    prints.delete(shot.id)
    throw error
  }
}

/** Shows a `Frame`. */
export function draw({ keep, hung, draft }) {
  for (const [id, print] of prints) {
    if (keep.includes(id)) continue
    prints.delete(id)
    print.bitmap ? print.bitmap.close() : print.stop()
  }
  context.fillStyle = 'black'
  context.fillRect(0, 0, canvas.width, canvas.height)
  for (const { id, x, y, wide, high } of hung) {
    const { bitmap } = prints.get(id)
    // Only pixels that are pixels of the screen stay as they are.
    context.imageSmoothingEnabled = wide !== bitmap.width || high !== bitmap.height || x % 1 !== 0 || y % 1 !== 0
    context.drawImage(bitmap, x, y, wide, high)
  }
  if (draft) sketch(blood.draft())
}

const STROKE = 44

/** Draws the strokes of a `vein.core.Sketch`: thick lines with round ends, and symbols. */
function sketch(raw) {
  const view = new DataView(raw.buffer)
  const color = (at) => `rgba(${raw[at]}, ${raw[at + 1]}, ${raw[at + 2]}, ${raw[at + 3] / 255})`
  let line
  const finish = () => line && context.stroke(line)
  context.lineCap = 'round'
  for (let at = 0; at < raw.length; at += STROKE) {
    const [x0, y0, , x1, y1, , half, border] = Array.from({ length: 8 }, (_, i) => view.getFloat32(at + i * 4, true))
    if (border > 0) {
      finish()
      line = null
      const ring = new Path2D()
      ring.arc(x0, y0, Math.max(half - border / 2, 0), 0, 2 * Math.PI)
      context.fillStyle = color(at + 36)
      context.fill(ring)
      context.strokeStyle = color(at + 40)
      context.lineWidth = border
      context.stroke(ring)
      continue
    }
    // Lines that look alike are one, so where they meet they do not cover twice.
    const look = `${half} ${color(at + 36)}`
    if (line?.look !== look) {
      finish()
      line = Object.assign(new Path2D(), { look })
      context.strokeStyle = color(at + 36)
      context.lineWidth = half * 2
    }
    line.moveTo(x0, y0)
    // A line of no length would not show.
    line.lineTo(x1, x0 === x1 && y0 === y1 ? y1 + 0.01 : y1)
  }
  finish()
}
