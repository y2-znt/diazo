/* /assets/<file>, the built client, from the same folder on both servers (ADR 0017). */
import { mkdirSync, utimesSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { startServer, type Server } from './harness.ts'
import { differences, POWERED_BY, rustBinary, send, startRust, type RustServer } from './rustParityRig.ts'

const binary = rustBinary()

const SCRIPT = '/assets/index-Ab_1.js'
/* larger than one read, and every byte value */
const BYTES = Buffer.from(Array.from({ length: 600_000 }, (_, i) => (i * 7) % 256))
/* in seconds, with 345.6 ms: Node rounds the tag to 346 ms, Last-Modified has none */
const SECOND = Date.parse('2026-12-20T10:11:12Z') / 1000
const BUILT = SECOND + 0.3456

const RANGES = 'Rust sends whole files: browsers ask for parts of media, and a build has none'
const ACCEPTED = ['header:accept-ranges', 'header:x-powered-by']
const NOT_FOUND_TEXT = 'Express writes "Not Found"; when Rust has no file, Node answers'

describe.skipIf(!binary)('Node and Rust serve the same built client', () => {
  let node: Server | undefined
  let rust: RustServer | undefined

  const both = async (method: string, url: string, headers = {}) => {
    const [fromNode, fromRust] = await Promise.all([
      send(node!.port, method, url, headers),
      send(rust!.port, method, url, headers),
    ])
    return { fromNode, fromRust, differ: differences(fromNode, fromRust) }
  }

  beforeAll(async () => {
    node = await startServer({ NODE_ENV: 'production', BETTER_AUTH_SECRET: 'x'.repeat(32) })
    const folder = path.join(node.dataDir, 'dist', 'assets')
    mkdirSync(path.join(folder, 'folder.js'), { recursive: true })
    for (const extension of ['js', 'css', 'js.map', 'json', 'wasm', 'woff2', 'svg', 'png', 'jpg', 'webp']) {
      const file = path.join(folder, `index-Ab_1.${extension}`)
      writeFileSync(file, BYTES)
      utimesSync(file, BUILT, BUILT)
    }
    mkdirSync(path.join(folder, 'sub'))
    writeFileSync(path.join(node.dataDir, 'outside.json'), '{}')
    writeFileSync(path.join(folder, 'empty.js'), '')
    writeFileSync(path.join(folder, '.hidden.js'), 'hidden')
    writeFileSync(path.join(folder, '..', 'private.js'), 'private')
    rust = await startRust(binary as string, { cwd: node.dataDir, env: { NODE_ENV: 'production' } })
  }, 90_000)

  afterAll(() => {
    rust?.child.kill()
    node?.stop()
  })

  it.each(['js', 'css', 'js.map', 'json', 'wasm', 'woff2', 'svg', 'png', 'jpg', 'webp'])(
    'serves a .%s file',
    async (extension) => {
      const { fromRust, differ } = await both('GET', `/assets/index-Ab_1.${extension}`)
      expect(differ, `${RANGES}; ${POWERED_BY}`).toEqual(ACCEPTED)
      expect(fromRust).toMatchObject({
        status: 200,
        headers: {
          'content-length': String(BYTES.length),
          'cache-control': 'public, max-age=31536000, immutable',
          'last-modified': 'Sun, 20 Dec 2026 10:11:12 GMT',
        },
      })
      expect(fromRust.body === BYTES.toString('latin1')).toBe(true)
    },
  )

  it.each([
    ['HEAD', SCRIPT],
    ['GET', `${SCRIPT}?v=2`],
    ['GET', '/assets/%69ndex-Ab_1.js'],
    ['GET', '/assets/empty.js'],
  ])('%s %s', async (method, url) => {
    const { fromRust, differ } = await both(method, url)
    expect(differ).toEqual(ACCEPTED)
    expect(fromRust.status).toBe(200)
  })

  it.each([
    '/assets/sub%2F..%2F..%2F..%2Foutside.json',
    `/assets/${'x'.repeat(300)}.js`,
    '/assets/missing.js',
    '/assets/.hidden.js',
    '/assets/index-Ab_1.js.gz',
  ])('has no %s', async (url) => {
    const { fromNode, fromRust } = await both('GET', url)
    expect([fromNode.status, fromRust.status], NOT_FOUND_TEXT).toEqual([404, 404])
    expect(fromRust.body).toBe('')
  })

  it('does not climb out of the folder', async () => {
    const { fromNode, fromRust } = await both('GET', '/assets/..%2Fprivate.js')
    expect([fromNode.status, fromRust.status], 'Express goes on to dist, which it also serves').toEqual([200, 404])
  })

  const date = (offset: number) => new Date(SECOND * 1000 + offset).toUTCString()
  it.each([
    ['the tag', (tag: string) => ({ 'if-none-match': tag }), 304],
    ['the tag and the date', (tag: string) => ({ 'if-none-match': tag, 'if-modified-since': date(0) }), 304],
    ['the date', () => ({ 'if-modified-since': date(0) }), 304],
    ['an older date', () => ({ 'if-modified-since': date(-1000) }), 200],
    ['another tag', () => ({ 'if-none-match': '"old"', 'if-modified-since': date(0) }), 200],
    ['a forced reload', (tag: string) => ({ 'if-none-match': tag, 'cache-control': 'no-cache' }), 200],
  ])('revalidates a copy from Node: %s', async (_name, headers, status) => {
    const tag = (await send(node!.port, 'GET', SCRIPT)).headers.etag!
    const { fromRust, differ } = await both('GET', SCRIPT, headers(tag))
    expect(differ).toEqual(ACCEPTED)
    expect(fromRust.status).toBe(status)
  })

  it.each(['/ASSETS/index-Ab_1.js', '//assets/index-Ab_1.js', '/assets//index-Ab_1.js'])(
    'does not know %s, which Express matches loosely',
    async (url) => {
      const { fromNode, fromRust } = await both('GET', url)
      expect([fromNode.status, fromRust.status]).toEqual([200, 404])
    },
  )

  it.each([
    ['POST', 404],
    ['PUT', 404],
    ['DELETE', 404],
    ['OPTIONS', 200],
  ])('refuses %s, which would never be forwarded', async (method, status) => {
    const { fromNode, fromRust } = await both(method, SCRIPT)
    expect([fromNode.status, fromRust.status]).toEqual([status, 405])
  })

  it('sends the whole file when asked for a part', async () => {
    const { fromNode, fromRust } = await both('GET', SCRIPT, { range: 'bytes=0-9' })
    expect([fromNode.status, fromRust.status], RANGES).toEqual([206, 200])
    expect(fromRust.body).toHaveLength(BYTES.length)
  })

  it('leaves the client to Vite outside production', async () => {
    const development = await startRust(binary as string, { cwd: node!.dataDir })
    try {
      expect((await send(development.port, 'GET', SCRIPT)).status).toBe(404)
    } finally {
      development.child.kill()
    }
  })
})
