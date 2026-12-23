// Opens the real binary in headless Chromium and checks what reaches the screen.
//
//   node tests/browser.mjs build/vein FOLDER [WORDS]
//   PART=2/3 node tests/browser.mjs build/vein FOLDER     the second of three parts to run side by side
//
// FOLDER holds the images tests/browser_images.py wrote. Runs the tests whose name has WORDS in it.
// Needs Playwright with Chromium.

import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

const { chromium } = createRequire(import.meta.url)('playwright')
const [binary, folder, only = ''] = process.argv.slice(2)

// The notes of these servers stay away from the viewers of whoever runs the tests.
const scratch = mkdtempSync(join(tmpdir(), 'vein-'))
const env = { ...process.env, XDG_RUNTIME_DIR: scratch }

async function serve(...args) {
  const child = spawn(binary, ['show', ...args], { env })
  let text = ''
  const url = await new Promise((done, fail) => {
    child.stdout.on('data', (data) => {
      text += data
      if (text.includes('Ctrl-C')) done(text.match(/http:\S+/)[0])
    })
    child.stderr.on('data', (data) => (text += data))
    child.on('exit', () => fail(new Error(text)))
  })
  const port = new URL(url).port
  /** Runs `vein look` or `vein set` on this server, as an agent would. */
  const vein = async (command, ...words) => (await promisify(execFile)(binary, [command, ...words, '--session', port], { env })).stdout
  return { url, vein, port, stop: () => child.kill() }
}

const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] })
let failures = 0
const [part, parts] = (process.env.PART ?? '1/1').split('/').map(Number)
let turn = 0

async function check(name, args, body, options = {}) {
  if (!name.includes(only) || turn++ % parts !== part - 1) return
  const server = await serve(...args.map((a) => (a.startsWith('--') || /^-?\d+$/.test(a) ? a : `${folder}/${a}`)))
  const context = await browser.newContext({ viewport: { width: 1064, height: 700 }, ...options })
  const errors = []
  context.on('page', (p) => {
    p.on('pageerror', (e) => errors.push(e.message))
    p.on('console', (m) => {
      // Somebody removed a layer that was still loading.
      if (m.text().includes('status of 410')) return
      if (m.type() === 'error' || /INVALID|error/i.test(m.text())) errors.push(m.text())
    })
  })
  const page = await context.newPage()
  try {
    await page.goto(server.url)
    await body(page, server)
    assert.deepEqual(errors, [])
    console.log('ok  ', name)
  } catch (error) {
    failures++
    console.log('FAIL', name, '\n    ', error.message.split('\n').slice(0, 12).join('\n     '))
  }
  await context.close()
  server.stop()
}

const settled = async (page) => {
  // An edit shows up as something to wait for a frame later, or once the server passed it on.
  await page.waitForTimeout(150)
  await page.waitForFunction(() => document.querySelector('#layers li') && !document.body.classList.contains('busy'))
  await page.waitForTimeout(150)
}

/** The color on screen at a canvas position, read from a real screenshot. */
async function color(page, x, y) {
  const box = await page.locator('#view').boundingBox()
  const png = await page.screenshot({ clip: { x: box.x + x, y: box.y + y, width: 1, height: 1 } })
  return page.evaluate(async (data) => {
    const image = new Image()
    image.src = `data:image/png;base64,${data}`
    await image.decode()
    const c = new OffscreenCanvas(1, 1).getContext('2d')
    c.drawImage(image, 0, 0)
    return Array.from(c.getImageData(0, 0, 1, 1).data.slice(0, 3))
  }, png.toString('base64'))
}

/** Points at a canvas position and returns the pixel and value the status bar names. */
async function probe(page, x, y) {
  const box = await page.locator('#view').boundingBox()
  await page.mouse.move(box.x + x, box.y + y)
  await page.waitForTimeout(120)
  const text = await page.textContent('#probe')
  const [, index, value] = text.match(/\[(.*)\](?:: (.*))?$/)
  return { index: index.split(', ').map(Number), value }
}

const near = (got, want, slack = 2) => {
  assert.ok(got.every((v, i) => Math.abs(v - want[i]) <= slack), `color ${got}, expected ${want}`)
}
const set = (page, id, value) =>
  page.locator(id).evaluate((e, v) => {
    e.value = v
    e.dispatchEvent(new Event('input'))
    e.dispatchEvent(new Event('change'))
  }, String(value))

// ramp.tif: uint16, 5 slices of 600 by 800, value = 1000 * slice + 10 * floor(x / 8) + floor(y / 8).
const ramp = ([z, y, x]) => 1000 * z + 10 * Math.floor(x / 8) + Math.floor(y / 8)

await check('pixels, values and sliders', ['ramp.tif'], async (page) => {
  await settled(page)
  assert.match(await page.title(), /ramp\.tif/)
  assert.ok(!page.url().includes('token'), 'the token leaves the address bar')
  // Contrast limits come from the first, middle and last slice.
  const lo = Number(await page.inputValue('#low-number'))
  const hi = Number(await page.inputValue('#high-number'))
  assert.deepEqual([lo, hi], [0, 1000 * 4 + 990 + 74])
  for (const [x, y] of [[100, 100], [400, 300], [650, 420]]) {
    const { index, value } = await probe(page, x, y)
    assert.equal(index[0], 2)
    assert.equal(Number(value), ramp(index))
    near(await color(page, x, y), Array(3).fill((ramp(index) / hi) * 255), 3)
  }
  await page.keyboard.press('ArrowRight')
  await settled(page)
  const next = await probe(page, 400, 300)
  assert.equal(next.index[0], 3)
  assert.equal(Number(next.value), ramp(next.index))
  near(await color(page, 400, 300), Array(3).fill((ramp(next.index) / hi) * 255), 3)
})

await check('zoom, pan and reset', ['ramp.tif'], async (page) => {
  await settled(page)
  const start = await probe(page, 300, 200)
  const box = await page.locator('#view').boundingBox()
  for (let i = 0; i < 12; i++) await page.mouse.wheel(0, -200)
  await settled(page)
  const zoomed = await probe(page, 300, 200)
  assert.deepEqual(zoomed.index, start.index, 'zoom holds the point under the cursor')
  near(await color(page, 300, 200), Array(3).fill((ramp(start.index) / 5064) * 255), 3)
  await page.mouse.down()
  await page.mouse.move(box.x + 420, box.y + 260, { steps: 4 })
  await page.mouse.up()
  assert.deepEqual((await probe(page, 420, 260)).index, start.index, 'the image follows the pointer')
  await page.keyboard.press('Home')
  await settled(page)
  assert.deepEqual((await probe(page, 300, 200)).index, start.index)
})

await check('contrast, gamma, colormap and visibility', ['ramp.tif'], async (page) => {
  await settled(page)
  const { index } = await probe(page, 400, 300)
  await page.keyboard.press('c')
  await settled(page)
  assert.equal(await page.inputValue('#low-number'), '2000')
  assert.equal(await page.inputValue('#high-number'), String(2000 + 990 + 74))
  const t = (ramp(index) - 2000) / 1064
  near(await color(page, 400, 300), Array(3).fill(t * 255), 3)
  await set(page, '#gamma', 0.5)
  await settled(page)
  near(await color(page, 400, 300), Array(3).fill(Math.sqrt(t) * 255), 3)
  await set(page, '#gamma', 1)
  await set(page, '#colormap', 'green')
  await settled(page)
  near(await color(page, 400, 300), [0, t * 255, 0], 3)
  await set(page, '#opacity', 0.5)
  await settled(page)
  near(await color(page, 400, 300), [0, t * 127, 0], 3)
  await page.keyboard.press('v')
  await settled(page)
  near(await color(page, 400, 300), [0, 0, 0], 0)
})

await check('color images', ['rgb.png'], async (page) => {
  await settled(page)
  assert.ok(await page.locator('#colormap').isHidden())
  // Four quadrants: red, green, blue, gray.
  near(await color(page, 200, 120), [250, 20, 20])
  near(await color(page, 600, 120), [20, 250, 20])
  near(await color(page, 200, 500), [20, 20, 250])
  near(await color(page, 600, 500), [120, 120, 120])
})

await check('channels blend additively', ['channels.zarr'], async (page) => {
  await settled(page)
  assert.equal(await page.locator('#layers li').count(), 2)
  // Left half has channel 0 (red), top half channel 1 (green), both at full contrast.
  near(await color(page, 200, 500), [255, 0, 0])
  near(await color(page, 600, 120), [0, 255, 0])
  near(await color(page, 200, 120), [255, 255, 0])
  near(await color(page, 600, 500), [0, 0, 0])
})

await check('NaN is transparent and negative floats work', ['float.tif'], async (page) => {
  await settled(page)
  near(await color(page, 200, 300), [0, 0, 0])
  near(await color(page, 600, 300), [128, 128, 128], 3)
  assert.equal((await probe(page, 600, 300)).value, '0.25')
  assert.equal((await probe(page, 200, 300)).value, 'NaN')
})

await check('a large image across tiles, levels and pixel densities', ['large.tif'], async (page) => {
  await settled(page)
  // large.tif: uint8, 5000 by 7000, value = 7 * floor(y / 100) + 3 * floor(x / 100) mod 251.
  const value = ([y, x]) => (7 * Math.floor(y / 100) + 3 * Math.floor(x / 100)) % 251
  for (let round = 0; round < 5; round++) {
    for (const [x, y] of [[180, 160], [420, 330], [610, 450]]) {
      const at = await probe(page, x, y)
      // Averages differ from the formula next to the edge of a square.
      if (at.index.some((i) => i % 100 < 12 || i % 100 > 88)) continue
      near(await color(page, x, y), Array(3).fill(value(at.index)), 1)
    }
    await page.mouse.wheel(0, -500)
    await settled(page)
  }
}, { deviceScaleFactor: 2 })

await check('the API needs the token', ['ramp.tif'], async (page, server) => {
  const base = new URL('/', server.url).href
  for (const path of ['api/scene', 'api/events', 'api/look', 'api/tile/1/0/0/0?c=1,2&i=0,0,0']) {
    assert.equal((await fetch(base + path)).status, 401, path)
    assert.equal((await fetch(base + path, { headers: { Authorization: 'Bearer nope' } })).status, 401, path)
  }
  const token = new URL(server.url).searchParams.get('token')
  const ask = (path) => fetch(base + path, { headers: { Authorization: `Bearer ${token}` } })
  assert.equal((await ask('api/tile/1/0/0/0?c=1,2&i=0,0,0')).status, 200)
  const at = 'c=1,2&i=0,0,0'
  for (const path of [`tile/1/99/0/0?${at}`, `tile/1/0/50/0?${at}`, 'tile/1/0/0/0?c=1,2&i=9,0,0', 'tile/1/0/0/0?c=1,1&i=0,0,0', 'tile/1/0/0/0?c=1,7&i=0,0,0', 'tile/1/0/0/0?i=0,0,0', 'tile/1/0/0/0', `tile/1/0/0/x?${at}`, `tile/1/0/99999999999999999999/0?${at}`]) {
    assert.equal((await ask(`api/${path}`)).status, 422, path)
  }
  const post = (path, body, bearer = token) => fetch(base + path, { method: 'POST', body, headers: { Authorization: `Bearer ${bearer}` } })
  for (const path of ['api/edit', 'api/set', 'api/contrast/1']) assert.equal((await post(path, '{}', 'nope')).status, 401, path)
  for (const [path, body] of [['api/edit', 'x'], ['api/edit', '{}'], ['api/set', '[1]']]) assert.equal((await post(path, body)).status, 422, path)
  // No such layer, or not any more.
  for (const path of ['tile/9/0/0/0', 'tile/0/0/0/0']) assert.equal((await ask(`api/${path}?${at}`)).status, 410, path)
  assert.equal((await post('api/contrast/7', '')).status, 410)
})

/** Compares a screenshot of the canvas with a picture from `vein look`. */
async function compare(page, server, name) {
  // The ring around a canvas with the keyboard focus is not part of the picture.
  await page.evaluate(() => document.activeElement.blur())
  const mine = await page.locator('#view').screenshot()
  const path = join(scratch, `${name}.png`)
  const words = await server.vein('look', '-o', path)
  const [worst, off] = await page.evaluate(async (pictures) => {
    const [a, b] = await Promise.all(pictures.map(async (data) => {
      const image = new Image()
      image.src = `data:image/png;base64,${data}`
      await image.decode()
      const c = new OffscreenCanvas(image.width, image.height).getContext('2d')
      c.drawImage(image, 0, 0)
      return c.getImageData(0, 0, image.width, image.height).data
    }))
    if (a.length !== b.length) return [999, 1]
    const gaps = a.map((x, i) => Math.abs(x - b[i]))
    return [gaps.reduce((x, y) => Math.max(x, y)), gaps.filter((x) => x > 1).length / gaps.length]
  }, [mine.toString('base64'), readFileSync(path).toString('base64')])
  if (off >= 0.001) {
    const theirs = path.replace('.png', ', browser.png')
    writeFileSync(theirs, mine)
    assert.fail(`${name}: ${(off * 100).toFixed(2)}% of the picture differs, by up to ${worst}\n${path}\n${theirs}\n${words}`)
  }
  return words
}

await check('look sees what the browser shows', ['channels.zarr', 'ramp.tif', 'rgb.png', 'float.tif'], async (page, server) => {
  await settled(page)
  await compare(page, server, 'all')
  for (const [name, ...words] of [
    ['zoomed', '--layer', 'ramp', '--colormap', 'turbo', '--contrast', '1000,3000', '--zoom', '730', '--center', '301.5,402.25'],
    ['linear', '--interpolation', 'linear', '--gamma', '0.4', '--opacity', '0.7'],
    ['minimum', '--layer', 'rgb', '--blending', 'minimum', '--zoom', 'fit'],
    ['side', '--layer', 'ramp', '--view', '0,x', '--blending', 'opaque', '--colormap', '#30ff80'],
  ]) {
    await server.vein('set', ...words)
    await settled(page)
    await compare(page, server, name)
  }
})

await check('every kind of layer looks the same to an agent', ['ramp.tif', 'labels.tif', 'points.npy', 'shapes.csv', 'vectors.npy', 'tracks.csv', 'cone.obj'], async (page, server) => {
  await settled(page)
  await compare(page, server, 'kinds')
  for (const [name, ...words] of [
    ['squares', '--layer', 'points', '--size', '33.3', '--symbol', 'square', '--width', '3', '--opacity', '0.5', '--colormap', '#40ff40'],
    ['crosses', '--symbol', 'cross', '--blending', 'additive', '--edge', '#ff0000', '--t', '3'],
    ['outlines', '--layer', 'shapes', '--filled', 'off', '--width', '6', '--zoom', '210'],
    ['tail', '--layer', 'tracks', '--tail', '2', '--blending', 'minimum', '--zoom', 'fit'],
    ['mask', '--layer', 'ramp', '--kind', 'labels'],
    ['side', '--view', 't,x'],
  ]) {
    await server.vein('set', ...words)
    await settled(page)
    await compare(page, server, name)
  }
})

/** A canvas position on the page. */
const spot = async (page, x, y) => {
  const box = await page.locator('#view').boundingBox()
  return [box.x + x, box.y + y]
}

/** Drags from one canvas position over others. */
async function drag(page, [first, ...rest]) {
  const box = await page.locator('#view').boundingBox()
  await page.mouse.move(box.x + first[0], box.y + first[1])
  await page.mouse.down()
  for (const [x, y] of rest) await page.mouse.move(box.x + x, box.y + y, { steps: 6 })
  await page.mouse.up()
  await page.waitForTimeout(200)
}

await check('painting labels in two browsers', ['labels.tif'], async (page, server) => {
  const other = await (await browser.newContext({ viewport: { width: 1064, height: 700 } })).newPage()
  await other.goto(server.url)
  await settled(page)
  await settled(other)
  assert.equal((await probe(page, 200, 200)).value, '5')
  await page.click('#tools >> text=paint')
  await set(page, '#label', 9)
  await set(page, '#size', 40)
  await drag(page, [[400, 400], [600, 420], [600, 300]])
  for (const p of [page, other]) {
    await settled(p)
    assert.equal((await probe(p, 500, 410)).value, '9')
    assert.equal((await probe(p, 500, 460)).value, '0')
  }
  assert.deepEqual(await color(page, 500, 410), await color(other, 500, 410))
  await page.mouse.move(5, 5)
  await compare(page, server, 'painted')
  // Fill the rectangle, take the label of the stroke, and paint in the other window with it.
  await other.click('#tools >> text=pick')
  await other.mouse.click(...(await spot(other, 500, 410)))
  assert.equal(await other.inputValue('#label'), '9')
  await other.click('#tools >> text=fill')
  await other.mouse.click(...(await spot(other, 200, 200)))
  await settled(page)
  await page.waitForTimeout(200)
  assert.equal((await probe(page, 210, 210)).value, '9')
  await page.keyboard.press('Control+z')
  await settled(page)
  await page.waitForTimeout(200)
  assert.equal((await probe(page, 210, 210)).value, '5')
  await page.keyboard.press('Control+z')
  await settled(other)
  await other.waitForTimeout(200)
  assert.equal((await probe(other, 500, 410)).value, '0')
  await page.keyboard.press('Control+Shift+z')
  await settled(page)
  await page.click('#tools >> text=erase')
  await drag(page, [[500, 350], [500, 470]])
  await settled(other)
  assert.equal((await probe(other, 500, 410)).value, '0')
  assert.equal((await probe(other, 440, 408)).value, '9')
  // What is saved is what is on the screen.
  const file = join(scratch, 'labels.npy')
  await server.vein('save', file)
  const { index } = await probe(page, 440, 408)
  const raw = readFileSync(file)
  const at = raw.length - 5 * 600 * 800 * 4 + ((index[0] * 600 + index[1]) * 800 + index[2]) * 4
  assert.equal(raw.readUInt32LE(at), 9)
  await other.context().close()
})

await check('adding, moving and removing points and shapes', ['ramp.tif'], async (page, server) => {
  await settled(page)
  await page.click('#new >> text=points')
  await settled(page)
  for (const [x, y] of [[300, 200], [500, 200], [400, 400]]) await page.mouse.click(...(await spot(page, x, y)))
  await settled(page)
  assert.equal(await page.textContent('#about'), '3 points in 3D')
  near(await color(page, 300, 200), [255, 255, 255])
  await page.click('#tools >> text=select')
  await drag(page, [[300, 200], [340, 260]])
  near(await color(page, 340, 260), [255, 255, 255])
  await drag(page, [[450, 150], [550, 250]])
  await page.keyboard.press('Delete')
  await settled(page)
  assert.equal(await page.textContent('#about'), '2 points in 3D')
  await page.click('#new >> text=shapes')
  await settled(page)
  for (const [x, y] of [[200, 300], [350, 320], [280, 500]]) await page.mouse.click(...(await spot(page, x, y)))
  await page.keyboard.press('Enter')
  await page.click('#tools >> text=rectangle')
  await drag(page, [[500, 300], [650, 450]])
  await settled(page)
  assert.equal(await page.textContent('#about'), '2 shapes in 3D')
  await page.keyboard.press('Escape')
  await page.mouse.move(5, 5)
  await compare(page, server, 'drawn')
  const file = join(scratch, 'shapes.csv')
  await server.vein('save', file, '--layer', 'Shapes')
  const lines = readFileSync(file, 'utf8').trim().split('\n')
  assert.equal(lines.length, 1 + 3 + 4)
  assert.match(lines[4], /^1,rectangle,0,2\.0,/)
  await assert.rejects(server.vein('save', file), /exists already/)
})

await check('turning a volume in 3D', ['volume.tif', 'dots.npy'], async (page, server) => {
  const other = await (await browser.newContext({ viewport: { width: 900, height: 600 } })).newPage()
  await other.goto(server.url)
  await settled(page)
  await page.click('#solid')
  for (const p of [page, other]) {
    await settled(p)
    assert.equal(await p.getAttribute('#solid', 'aria-pressed'), 'true')
  }
  assert.match(await compare(page, server, 'solid'), /view: 3D, Z deep, y down, x across, turned 0,0,0/)
  // The point on the front corner follows the pointer.
  await drag(page, [[400, 300], [520, 360]])
  await settled(page)
  await settled(other)
  const words = await compare(page, server, 'turned')
  const [a, b] = words.match(/turned ([^,]+),([^,]+),/).slice(1).map(Number)
  assert.ok(a < -5 && b < -10, words)
  await page.keyboard.down('Shift')
  await drag(page, [[400, 300], [300, 300]])
  await page.keyboard.up('Shift')
  await settled(page)
  assert.match(await compare(page, server, 'moved'), new RegExp(`turned ${a},${b},`))
  await page.click('#layers li:last-child')
  await page.selectOption('#rendering', 'iso')
  await settled(page)
  await compare(page, server, 'surface')
  await server.vein('set', '--angles', '10,20,30')
  await settled(page)
  assert.match(await compare(page, server, 'set'), /turned 10,20,30/)
  await other.click('#solid')
  await settled(page)
  await settled(other)
  // An agent sees the window used last.
  assert.match(await compare(other, server, 'flat'), /view: y down/)
  await other.context().close()
})

await check('two browsers and an agent share one view', ['ramp.tif'], async (page, server) => {
  const other = await (await browser.newContext({ viewport: { width: 900, height: 600 } })).newPage()
  await other.goto(server.url)
  await settled(page)
  await settled(other)
  await page.keyboard.press('ArrowRight')
  await set(page, '#colormap', 'magma')
  await settled(other)
  assert.equal(await other.textContent('.axis output'), '3 / 4')
  assert.equal(await other.inputValue('#colormap'), 'magma')
  await server.vein('set', '--0', '1', '--contrast', '5,1500', '--name', 'agent was here')
  for (const p of [page, other]) {
    await settled(p)
    assert.equal(await p.textContent('.axis output'), '1 / 4')
    assert.equal(await p.inputValue('#high-number'), '1500')
    assert.equal(await p.textContent('#about-name'), 'agent was here')
  }
  const { index, value } = await probe(page, 400, 300)
  const words = await compare(page, server, 'shared')
  assert.match(words, /slider 0: 1 of 0\.\.4/)
  assert.ok(words.includes(`pointer: agent was here [${index.join(', ')}]: ${value}`), words)
  await assert.rejects(server.vein('set', '--0', '9'), /past the last slice/)
  // Dragging in one window moves the other.
  const before = await probe(other, 300, 200)
  const box = await page.locator('#view').boundingBox()
  await page.mouse.move(box.x + 300, box.y + 300)
  await page.mouse.down()
  await page.mouse.move(box.x + 200, box.y + 250, { steps: 20 })
  await page.mouse.up()
  await settled(other)
  assert.notDeepEqual((await probe(other, 300, 200)).index, before.index)
  await page.keyboard.press('Delete')
  await other.waitForFunction(() => !document.querySelector('#layers li'))
  await other.context().close()
})

await check('a page that lost its connection catches up', ['ramp.tif'], async (page, server) => {
  // Like a tunnel that goes down: open streams break and new requests fail.
  await page.addInitScript(() => {
    const real = window.fetch
    let line = new AbortController()
    window.drop = () => {
      window.offline = true
      line.abort()
      line = new AbortController()
    }
    window.fetch = (path, options) => (window.offline ? Promise.reject(new TypeError('offline')) : real(path, { ...options, signal: line.signal }))
  })
  await page.reload()
  await settled(page)
  await page.evaluate(() => window.drop())
  await page.keyboard.press('ArrowRight')
  await server.vein('set', '--colormap', 'viridis', '--opacity', '0.5')
  await page.waitForTimeout(400)
  assert.match(await page.textContent('#trouble'), /no connection/)
  await page.evaluate(() => (window.offline = false))
  await page.waitForFunction(() => document.querySelector('#trouble').textContent === '')
  await settled(page)
  await page.waitForTimeout(300)
  assert.match(await server.vein('look', '-o', join(scratch, 'x.png')), /slider 0: 3 of/)
  assert.equal(await page.inputValue('#colormap'), 'viridis')
  await server.vein('set', '--0', '0')
  await settled(page)
  assert.equal(await page.textContent('.axis output'), '0 / 4')
})

await check('a layer removed while its picture is on the way', ['ramp.tif', 'rgb.png'], async (page, server) => {
  await settled(page)
  let free
  const removed = new Promise((done) => (free = done))
  await page.route('**/api/shot', async (route) => {
    await removed
    await route.continue()
  })
  const asked = page.waitForRequest('**/api/shot')
  await page.reload()
  await asked
  const { origin, searchParams } = new URL(server.url)
  const headers = { Authorization: `Bearer ${searchParams.get('token')}` }
  const edit = { client: 'somebody else', n: 1, edits: [{ Remove: { layer: 2 } }] }
  // The same batch twice counts once.
  for (const _ of [1, 2]) assert.equal((await fetch(`${origin}/api/edit`, { method: 'POST', headers, body: JSON.stringify(edit) })).status, 204)
  free()
  await settled(page)
  assert.equal(await page.textContent('#trouble'), '')
  assert.match(await compare(page, server, 'removed'), /1 ramp/)
})

/** Holds back what the server answers to requests for pictures; returns how to let it through. */
async function hold(page) {
  let free
  const wait = new Promise((done) => (free = done))
  await page.route('**/api/shot', async (route) => {
    await wait
    await route.continue().catch(() => {})
  })
  return async () => {
    free()
    await page.unroute('**/api/shot')
  }
}

await check('the picture moves at once while the next one is on its way', ['large.tif'], async (page, server) => {
  await settled(page)
  const box = await page.locator('#view').boundingBox()
  for (let i = 0; i < 4; i++) await page.mouse.move(box.x + 400, box.y + 300).then(() => page.mouse.wheel(0, -400))
  await settled(page)
  // The surroundings load once the picture itself is sharp.
  await page.waitForTimeout(300)
  const value = ([y, x]) => (7 * Math.floor(y / 100) + 3 * Math.floor(x / 100)) % 251
  const right = async (x, y, slack) => {
    const text = await page.evaluate(([x, y]) => document.querySelector('#view').dispatchEvent(new PointerEvent('pointermove', { clientX: x, clientY: y })), [box.x + x, box.y + y])
      .then(() => page.waitForTimeout(150)).then(() => page.textContent('#probe'))
    const at = text.match(/\[(.*)\]/)[1].split(', ').map(Number)
    near(await color(page, x, y), Array(3).fill(value(at)), slack)
  }
  const free = await hold(page)
  await page.mouse.down()
  await page.mouse.move(box.x + 620, box.y + 420, { steps: 5 })
  await page.mouse.up()
  // Inside the last picture, and at the edge it left open.
  await right(500, 350, 9)
  await right(60, 60, 14)
  await page.mouse.wheel(0, 300)
  await right(300, 300, 14)
  assert.ok(await page.evaluate(() => document.body.classList.contains('busy')))
  await free()
  await settled(page)
  await page.mouse.move(5, 5)
  await compare(page, server, 'moved')
})

await check('the next slice is there before anybody asks', ['ramp.tif'], async (page) => {
  await settled(page)
  await page.waitForTimeout(300)
  const free = await hold(page)
  await page.keyboard.press('ArrowRight')
  await page.waitForTimeout(150)
  const { index } = await probe(page, 400, 300)
  assert.equal(index[0], 3)
  near(await color(page, 400, 300), Array(3).fill((ramp(index) / 5064) * 255), 4)
  await free()
  await settled(page)
})

await check('paint shows before the server has drawn it', ['labels.tif'], async (page, server) => {
  await settled(page)
  await page.click('#tools >> text=paint')
  await set(page, '#label', 9)
  await set(page, '#size', 40)
  await settled(page)
  const free = await hold(page)
  await drag(page, [[400, 400], [600, 420]])
  const early = await color(page, 500, 412)
  await free()
  await settled(page)
  near(early, await color(page, 500, 412), 3)
  assert.ok(early.some((x) => x > 50))
  await page.mouse.move(5, 5)
  await compare(page, server, 'dried')
})

await check('playing shows every slice in turn', ['ramp.tif'], async (page) => {
  await settled(page)
  await page.evaluate(() => {
    window.seen = []
    const out = document.querySelector('.axis output')
    new MutationObserver(() => window.seen.push(parseInt(out.textContent))).observe(out, { childList: true, characterData: true, subtree: true })
  })
  await page.click('.axis button')
  await page.waitForTimeout(1500)
  await page.click('.axis button')
  const seen = (await page.evaluate(() => window.seen)).filter((x, i, all) => x !== all[i - 1])
  assert.ok(seen.length >= 10, `only ${seen}`)
  assert.ok(seen.every((x, i) => i === 0 || x === (seen[i - 1] + 1) % 5), `out of order: ${seen}`)
  await settled(page)
})

await check('a crashed viewer starts over where it was', ['ramp.tif'], async (page) => {
  await page.addInitScript(() => {
    const real = WebAssembly.instantiateStreaming
    WebAssembly.instantiateStreaming = async (...given) => {
      const { exports } = (await real(...given)).instance
      const frame = (...values) => {
        if (window.broken) throw new WebAssembly.RuntimeError('unreachable')
        return exports.vein_frame(...values)
      }
      return { instance: { exports: { ...exports, vein_frame: frame } } }
    }
  })
  await page.reload()
  await settled(page)
  await set(page, '#colormap', 'magma')
  await settled(page)
  // Without the listeners of `check`, for which an error is a failure.
  page.removeAllListeners('pageerror')
  const again = page.waitForEvent('load')
  await page.evaluate(() => (window.broken = true))
  await page.keyboard.press('ArrowRight')
  await again
  await settled(page)
  assert.equal(await page.inputValue('#colormap'), 'magma')
  await page.keyboard.press('ArrowRight')
  await settled(page)
  assert.match(await page.textContent('.axis output'), /[34] \/ 4/)
})

/** What one of two people or an agent might do next. `any` picks from a list, `upto` a number. */
async function act(any, upto, page, server) {
  const box = await page.locator('#view').boundingBox()
  const at = () => [box.x + upto(box.width), box.y + upto(box.height)]
  const move = async (steps) => {
    await page.mouse.move(...at())
    await page.mouse.down()
    for (let i = 0; i < steps; i++) await page.mouse.move(...at(), { steps: 3 })
    await page.mouse.up()
  }
  const slide = async (selector) => {
    const e = page.locator(selector)
    if (await e.isVisible()) await e.evaluate((x, part) => {
      x.value = Number(x.min) + part * (Number(x.max || 300) - Number(x.min))
      x.dispatchEvent(new Event('input'))
      x.dispatchEvent(new Event('change'))
    }, upto(1))
  }
  const choose = async (selector) => {
    const e = page.locator(selector)
    if (await e.isVisible()) await e.selectOption({ index: Math.floor(upto(await e.locator('option').count())) }, { timeout: 2000 }).catch(() => {})
  }
  const press = async (selector) => {
    const all = await page.locator(selector).filter({ visible: true }).all()
    if (all.length) await any(all).click({ timeout: 2000 }).catch(() => {})
  }
  const words = () => any([
    ['--zoom', any(['fit', '50', '130', '400'])], ['--center', `${upto(600)},${upto(800)}`], ['--view', any(['y,x', '0,x', 'y,0'])],
    ['--contrast', `${upto(2000)},${2000 + upto(3000)}`], ['--opacity', upto(1).toFixed(2)], ['--colormap', any(['magma', 'gray', '#40ff40'])],
    ['--blending', any(['additive', 'opaque', 'minimum', 'translucent'])], ['--3d', any(['on', 'off', 'off'])], ['--angles', `${upto(90)},${upto(90)},0`],
  ])
  return any([
    () => page.mouse.move(...at()).then(() => page.mouse.wheel(0, any([-300, -120, 120, 240]))),
    () => move(2),
    () => move(3),
    () => press('#tools button').then(() => move(3)),
    () => press('#tools button').then(() => move(1)),
    () => press('#layers li'),
    () => press('#layers li button, #layers li input'),
    () => press('#home, #roll, #solid, #undo, #auto'),
    () => press('#new button[data-kind]'),
    () => slide(any(['#opacity', '#gamma', '#low', '#high', '#size', '#width', '#tail', '#label'])),
    () => slide('#axes input >> nth=0'),
    () => choose(any(['#colormap', '#blending', '#interpolation', '#symbol', '#kind', '#rendering'])),
    () => page.keyboard.press(any(['ArrowRight', 'ArrowLeft', 'v', 'c', '+', '-', 'Enter', 'Escape', 'Control+z', 'Delete', 'Home'])),
    () => server.vein('set', ...words()).catch(() => {}),
  ])()
}

// SEEDS=100-140 looks further: every seed is another half a minute of random actions.
const [from, to = from] = (process.env.SEEDS ?? '1').split('-').map(Number)
for (let seed = from; seed <= to; seed++) {
  await check(`random actions in two browsers, seed ${seed}`, ['ramp.tif', 'labels.tif', 'points.npy', 'shapes.csv'], async (page, server) => {
    let state = seed * 7919
    const random = () => {
      state = (state + 0x6d2b79f5) | 0
      let t = Math.imul(state ^ (state >>> 15), 1 | state)
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
      return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32
    }
    const upto = (n) => random() * n
    const any = (list) => list[Math.floor(upto(list.length))]
    const other = await page.context().newPage()
    await other.goto(server.url)
    await settled(page)
    await settled(other)
    for (let round = 0; round < 5; round++) {
      for (let i = 0; i < 8; i++) await Promise.all([act(any, upto, page, server), act(any, upto, other, server)])
      for (const p of [page, other]) {
        await p.keyboard.press('Escape')
        await p.mouse.move(2, 2)
      }
      for (const p of [page, other, page]) await settled(p)
      await compare(page, server, `seed ${seed}, round ${round}, first window`)
      await compare(other, server, `seed ${seed}, round ${round}, second window`)
    }
  })
}

await browser.close()
process.exit(failures ? 1 : 0)
