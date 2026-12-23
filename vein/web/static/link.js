// The connection to the server: requests with this tab's token, and the stream of edits.

export const $ = (id) => document.getElementById(id)

/** Tells the server's edits apart from this tab's own coming back. */
export const client = Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, '0')).join('')

// The token arrives in the address once and then stays with this tab, out of the history.
const address = new URL(location.href)
if (address.searchParams.has('token')) {
  sessionStorage.setItem('token', address.searchParams.get('token'))
  address.searchParams.delete('token')
  history.replaceState(null, '', address)
}
const headers = { Authorization: `Bearer ${sessionStorage.getItem('token') ?? ''}` }

/** The server understood a request and will not do it. */
export class Refused extends Error {
  constructor(message, status) {
    super(message)
    this.status = status
  }
}

export function notice(text) {
  $('notice').textContent = text
  $('notice').hidden = false
}

export const trouble = (text) => ($('trouble').textContent = text)
/** Tells why a request of the page's own failed. That its layer was removed meanwhile is no trouble. */
export const refused = (error) => error.status === 410 || trouble(error.message)
const LOST = 'no connection to the server, trying again…'

const pause = (ms) => new Promise((done) => setTimeout(done, ms))

/** Fetches from the API, waiting out a busy server or a dropped connection. */
async function reach(path, options) {
  for (let wait = 250; ; wait = Math.min(wait * 2, 4000)) {
    let answer
    try {
      answer = await fetch(path, { ...options, headers })
    } catch (error) {
      if (options?.signal?.aborted) throw error
      trouble(LOST)
      await pause(wait)
      continue
    }
    if ($('trouble').textContent === LOST) trouble('')
    if (answer.ok) return answer
    if (answer.status === 401) {
      notice('This address is not valid any more. Open the one vein printed in the terminal, including its token.')
      throw new Refused('not authorized', 401)
    }
    if (answer.status !== 503) throw new Refused((await answer.text()).trim(), answer.status)
    await pause(wait)
  }
}

/** Fetches a file and its headers. */
export async function bytes(path, options) {
  for (;;) {
    const answer = await reach(path, options)
    try {
      return { body: await answer.arrayBuffer(), headers: answer.headers }
    } catch (error) {
      if (options?.signal?.aborted) throw error
      // The connection broke halfway.
    }
  }
}

export const post = (path, body) => reach(path, { method: 'POST', body: body && JSON.stringify(body) })

/** The JSON messages of an event stream. */
async function* messages(answer) {
  const reader = answer.body.pipeThrough(new TextDecoderStream()).getReader()
  for (let rest = ''; ; ) {
    const { done, value } = await reader.read()
    if (done) return
    const frames = (rest + value).split(/\r?\n\r?\n/)
    rest = frames.pop()
    for (const frame of frames) {
      const data = frame.split(/\r?\n/).filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart())
      if (data.length) yield JSON.parse(data.join('\n'))
    }
  }
}

/**
 * Follows the shared scene for as long as the page is open. `restart` gets the whole scene, at
 * first and after a lost connection; `receive` gets every batch of edits after it, in order. Both get
 * the number of the last batch.
 */
export async function follow({ restart, receive }) {
  for (;;) {
    // Listening starts before the snapshot is taken, so no edit falls in between.
    const stream = messages(await reach('/api/events'))
    const { session, rev, scene } = await (await reach('/api/scene')).json()
    restart(scene, session, rev)
    let at = rev
    try {
      for await (const batch of stream) {
        if (batch.rev <= at) continue
        if (batch.rev !== at + 1) break
        at = batch.rev
        receive(batch.edits, batch.client === client, batch.rev)
      }
    } catch {
      // Dropped; start over.
    }
    await pause(250)
  }
}
