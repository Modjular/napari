// Opens the real binary in headless Chromium and checks what reaches the screen.
//
//   node tests/browser.mjs build/vein FOLDER [SCREENSHOT]
//
// FOLDER holds the images tests/browser_images.py wrote. Needs Playwright with Chromium.

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'

const { chromium } = createRequire(import.meta.url)('playwright')
const [binary, folder, screenshot] = process.argv.slice(2)

async function serve(...args) {
  const child = spawn(binary, ['show', ...args])
  let text = ''
  const url = await new Promise((done, fail) => {
    child.stdout.on('data', (data) => {
      text += data
      if (text.includes('Ctrl-C')) done(text.match(/http:\S+/)[0])
    })
    child.stderr.on('data', (data) => (text += data))
    child.on('exit', () => fail(new Error(text)))
  })
  return { url, stop: () => child.kill() }
}

const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] })
let failures = 0

async function check(name, args, body, options = {}) {
  const server = await serve(...args.map((a) => (a.startsWith('--') || /^-?\d+$/.test(a) ? a : `${folder}/${a}`)))
  const context = await browser.newContext({ viewport: { width: 1064, height: 700 }, ...options })
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  page.on('console', (m) => {
    if (m.type() === 'error' || /INVALID|error/i.test(m.text())) errors.push(m.text())
  })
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
    assert.equal(Number(value.replace('≈ ', '')), ramp(index))
    near(await color(page, x, y), Array(3).fill((ramp(index) / hi) * 255), 3)
  }
  await page.keyboard.press('ArrowRight')
  await settled(page)
  const next = await probe(page, 400, 300)
  assert.equal(next.index[0], 3)
  assert.equal(Number(next.value.replace('≈ ', '')), ramp(next.index))
  near(await color(page, 400, 300), Array(3).fill((ramp(next.index) / hi) * 255), 3)
  if (screenshot) await page.screenshot({ path: screenshot })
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
  await page.waitForTimeout(400)
  assert.equal(await page.inputValue('#low-number'), '2000')
  assert.equal(await page.inputValue('#high-number'), String(2000 + 990 + 74))
  const t = (ramp(index) - 2000) / 1064
  near(await color(page, 400, 300), Array(3).fill(t * 255), 3)
  await set(page, '#gamma', 0.5)
  await page.waitForTimeout(100)
  near(await color(page, 400, 300), Array(3).fill(Math.sqrt(t) * 255), 3)
  await set(page, '#gamma', 1)
  await set(page, '#colormap', 'green')
  await page.waitForTimeout(100)
  near(await color(page, 400, 300), [0, t * 255, 0], 3)
  await set(page, '#opacity', 0.5)
  await page.waitForTimeout(100)
  near(await color(page, 400, 300), [0, t * 127, 0], 3)
  await page.keyboard.press('v')
  await page.waitForTimeout(100)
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
  for (const path of ['api/meta', 'api/range/0', 'api/tile/0/0/0/0?i=0']) {
    assert.equal((await fetch(base + path)).status, 401, path)
    assert.equal((await fetch(base + path, { headers: { Authorization: 'Bearer nope' } })).status, 401, path)
  }
  const token = new URL(server.url).searchParams.get('token')
  const ask = (path) => fetch(base + path, { headers: { Authorization: `Bearer ${token}` } })
  assert.equal((await ask('api/tile/0/0/0/0?i=0')).status, 200)
  for (const path of ['tile/9/0/0/0?i=0', 'tile/0/99/0/0?i=0', 'tile/0/0/50/0?i=0', 'tile/0/0/0/0?i=9', 'tile/0/0/0/0', 'tile/0/0/0/x?i=0', 'tile/0/0/99999999999999999999/0?i=0', 'range/7', 'range/0?i=1,2']) {
    assert.equal((await ask(`api/${path}`)).status, 422, path)
  }
  await page.evaluate(() => sessionStorage.clear())
})

await browser.close()
process.exit(failures ? 1 : 0)
