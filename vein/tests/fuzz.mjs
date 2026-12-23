// Looks for crashes in the viewer the browser runs, without a browser.
//
//   node tests/fuzz.mjs build/vein build/vein.wasm FOLDER [SEED] [SECONDS]
//
// FOLDER holds the images tests/browser_images.py wrote. Feeds the viewer random gestures and
// edits, late answers included, and prints the last things it was told before it stopped. All of
// them are left in FOLDER/stopped-SEED.json, one a line, the scene first.

import { spawn } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'

const [binary, wasm, folder, first = '1', seconds = '30'] = process.argv.slice(2)

const server = spawn(binary, ['show', ...['ramp.tif', 'labels.tif', 'points.npy', 'shapes.csv', 'tracks.csv'].map((n) => `${folder}/${n}`)])
let text = ''
const url = await new Promise((done) => server.stdout.on('data', (data) => (text += data).includes('Ctrl-C') && done(new URL(text.match(/http:\S+/)[0]))))
const headers = { Authorization: `Bearer ${url.searchParams.get('token')}` }
const { scene } = await (await fetch(new URL('/api/scene', url), { headers })).json()
server.kill()

const module = await WebAssembly.compile(readFileSync(wasm))
const encoder = new TextEncoder()
const decoder = new TextDecoder()

async function run(seed) {
  const blood = (await WebAssembly.instantiate(module, {})).exports
  blood.__wasm_call_ctors?.()
  let state = seed * 7919
  const random = () => {
    state = (state + 0x6d2b79f5) | 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32
  }
  const upto = (n) => Math.floor(random() * n)
  const any = (list) => list[upto(list.length)]
  const lend = (value, call) => {
    const data = encoder.encode(JSON.stringify(value))
    const at = blood.blood_alloc(data.length, 16) >>> 0
    new Uint8Array(blood.memory.buffer, at, data.length).set(data)
    const result = call(at, data.length)
    blood.blood_free(at, data.length)
    return result
  }
  const take = (size) => {
    const at = blood.blood_alloc(size, 16) >>> 0
    blood.vein_read(viewer, at, size)
    const bytes = new Uint8Array(blood.memory.buffer, at, size).slice()
    blood.blood_free(at, size)
    return bytes
  }
  const viewer = lend(scene, (at, size) => blood.vein_open(at, size))
  const log = []
  const act = (what) => {
    log.push(what)
    if (!lend(what, (at, size) => blood.vein_act(viewer, at, size))) throw new Error('did not understand')
  }

  const spot = () => ({ x: random() * 820 - 10, y: random() * 660 - 10 })
  const far = () => any([1, 1, 1, 30, 1e4, 1e9]) * (random() * 2 - 1) * 400
  const layer = () => any([1, 2, 3, 4, 5, 6, 7])
  const name = (...names) => ({ name: any(names) })
  const setting = () => any([
    { Kind: { kind: any(['Image', 'Labels']) } }, { Size: { x: random() * 90 } }, { Visible: { on: random() < 0.7 } }, { Limits: { lo: far(), hi: far() } },
    { Rendering: name('mip', 'iso') }, { Tail: { n: upto(9) } }, { Blending: name('minimum', 'opaque') }, { Linear: { on: random() < 0.5 } },
  ])
  const edit = () => any([
    { Order: { order: any([[0, 1, 2], [1, 0, 2], [2, 0, 1], [1, 2, 0], [2, 1, 0]]) } },
    { Axis: { axis: upto(3), at: upto(3000) } },
    { Solid: { on: random() < 0.3 } },
    { Select: { layer: layer() } },
    { Remove: { layer: random() < 0.2 ? layer() : 99 } },
    { Move: { layer: layer(), to: upto(5) } },
    { Shift: { layer: layer(), items: [upto(5), upto(40)], by: [far(), far(), far()] } },
    { Erase: { layer: layer(), items: [upto(5), upto(40)] } },
    { Choose: { layer: layer(), items: [upto(5), upto(40)] } },
    { Draw: { layer: layer(), form: any(['Dot', 'Path', 'Polygon']), at: Array.from({ length: 9 }, far) } },
    { Camera: { camera: { home: random() < 0.3, center: [far(), far(), far()], zoom: Math.exp(random() * 30 - 15), angles: [far(), far(), 0] } } },
    { Paint: { layer: layer(), stroke: { row: 1, col: 2, at: [upto(5), 0, 0], path: [far(), far(), far(), far()], radius: random() * 90, value: 3, first: true } } },
    { Undo: { layer: layer() } },
    { Set: { layer: layer(), to: setting() } },
  ])
  const gesture = () => any([
    () => act({ Resize: { canvas: { wide: 100 + upto(900), high: 100 + upto(700), ratio: any([1, 2, 1.5]) } } }),
    () => act(any(['Reset', 'Leave', 'Finish', 'Cancel'])),
    () => act({ Pan: { dx: far(), dy: far() } }),
    () => act({ Orbit: { dx: far(), dy: far() } }),
    () => act({ Zoom: { ...spot(), by: any([0.5, 2, 1.2, 1e-9, 1e9]) } }),
    () => act({ Point: spot() }),
    () => act({ Slide: { axis: upto(3), to: far() } }),
    () => act({ Step: { by: any([1, -1, 1000]) } }),
    () => act({ Turn: { by: any([1, -1]) } }),
    () => act({ Play: { axis: upto(3) } }),
    () => random() < 0.1 && act({ Restart: { scene, rev } }),
    () => act({ New: { kind: any(['Points', 'Shapes', 'Labels']) } }),
    () => act({ Make: { edit: edit() } }),
    () => {
      act({ Use: { tool: any(tools) } })
      act({ Drag: spot() })
      act({ Press: { ...spot(), more: random() < 0.2 } })
      for (let i = upto(5); i > 0; i--) random() < 0.2 ? step() : act({ Drag: spot() })
      act({ Release: spot() })
    },
  ])()

  // What the server would send back, some of it late, with the edits of others in between.
  const mail = []
  const shots = []
  const here = new Set()
  let rev = 0
  let now = 0
  const step = () => {
    now += random() * 400
    log.push(`frame ${now}`)
    const frame = JSON.parse(decoder.decode(take(blood.vein_frame(viewer, now))))
    if (frame.edits.length) mail.push({ Receive: { edits: frame.edits, mine: true, rev: ++rev } })
    if (random() < 0.4) mail.push({ Receive: { edits: Array.from({ length: 1 + upto(3) }, edit), mine: false, rev: ++rev } })
    // The page can only show pictures it has and was not told to drop.
    for (const id of here) if (!frame.keep.includes(id)) here.delete(id)
    for (const { id, ...at } of frame.hung) {
      if (!here.has(id)) throw new Error(`shows picture ${id}, which is not here`)
      if (Object.values(at).includes(null)) throw new Error('shows a picture nowhere')
    }
    shots.push(...frame.shots)
    while (shots.length && random() < 0.6) {
      const { id, n } = shots.splice(upto(shots.length), 1)[0]
      if (random() < 0.1) act({ Refuse: { id } })
      else if (frame.keep.includes(id)) here.add(id) && act({ Land: { id, last: n, rev, whole: random() < 0.8 } })
    }
    while (mail.length && random() < 0.6) act(mail.shift())
    if (frame.changed) take(blood.vein_panel(viewer))
    if (frame.draft) take(blood.vein_draft(viewer))
    for (const l of [1, 2, 3, 4, 5, 6]) if (random() < 0.1) take(blood.vein_colors(viewer, l))
  }
  try {
    for (let i = 0; i < 300; i++) random() < 0.5 ? step() : gesture()
  } catch (error) {
    console.log(`seed ${seed}: ${error.message}, ${blood.memory.buffer.byteLength >> 20} MB`)
    writeFileSync(`${folder}/stopped-${seed}.json`, [scene, ...log].map((l) => JSON.stringify(l)).join('\n'))
    for (const l of log.slice(-6)) console.log('   ', typeof l === 'string' ? l : JSON.stringify(l).slice(0, 300))
    return true
  }
  return false
}

const tools = ['Pan', 'Select', 'Add', 'Line', 'Path', 'Polygon', 'Rectangle', 'Ellipse', 'Paint', 'Erase', 'Fill', 'Pick']
let [seed, bad] = [Number(first), 0]
for (const end = Date.now() + seconds * 1000; Date.now() < end && bad < 8; seed++) bad += await run(seed)
console.log(`${seed - first} sessions, ${bad} stopped`)
process.exit(bad ? 1 : 0)
