/* /bg/<file> read from the same disk store by both servers (ADR 0017). */
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { startServer, type Server } from './harness.ts'
import { differences, POWERED_BY, rustBinary, send, startRust, type RustServer } from './rustParityRig.ts'

const binary = rustBinary()

/* every byte value: a body read as text would not survive */
const IMAGE = Buffer.from(Array.from({ length: 70_000 }, (_, i) => (i * 7) % 256))
const IMMUTABLE = 'public, max-age=31536000, immutable'

const BAD_ESCAPE = 'Express refuses a malformed escape; for Rust it is a name nobody has'
const ERROR_BODY = 'Express sends the error text, with the path on disk; Rust only logs it'

describe.skipIf(!binary)('Node and Rust serve the same backgrounds', () => {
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
    node = await startServer({ BUCKET: '' })
    const folder = path.join(node.dataDir, 'data', 'assets', 'bg')
    mkdirSync(path.join(folder, 'folder.webp'), { recursive: true })
    writeFileSync(path.join(folder, 'dawn_2-x.webp'), IMAGE)
    writeFileSync(path.join(folder, 'dawn_2-x-t.webp'), IMAGE.subarray(0, 900))
    writeFileSync(path.join(folder, 'empty.webp'), '')
    writeFileSync(path.join(folder, '..', 'private.webp'), 'private')
    rust = await startRust(binary as string, { cwd: node.dataDir })
  }, 90_000)

  afterAll(() => {
    rust?.child.kill()
    node?.stop()
  })

  it.each([
    ['GET', '/bg/dawn_2-x.webp', IMAGE.length],
    ['GET', '/bg/dawn_2-x-t.webp', 900],
    ['GET', '/bg/dawn_2-x.webp?v=2', IMAGE.length],
    ['GET', '/bg/dawn_2-x.webp/', IMAGE.length],
    ['GET', '/bg/%64awn_2-x.webp', IMAGE.length],
    ['GET', '/bg/empty.webp', 0],
    ['HEAD', '/bg/dawn_2-x.webp', IMAGE.length],
  ])('%s %s', async (method, url, length) => {
    const { fromRust, differ } = await both(method, url)
    expect(differ, POWERED_BY).toEqual(['header:x-powered-by'])
    expect(fromRust).toMatchObject({
      status: 200,
      headers: {
        'content-type': 'image/webp',
        'content-length': String(length),
        'cache-control': IMMUTABLE,
        'x-content-type-options': 'nosniff',
      },
    })
    expect(fromRust.body).toHaveLength(method === 'HEAD' ? 0 : length)
  })

  it.each([
    '/bg/missing.webp',
    '/bg/.webp',
    '/bg/dawn_2-x.png',
    '/bg/dawn.2.webp',
    '/bg/..%2Fprivate.webp',
    '/bg/dawn_2-x%00.webp',
  ])('has no %s', async (url) => {
    const { fromRust, differ } = await both('GET', url)
    expect(differ, POWERED_BY).toEqual(['header:x-powered-by'])
    expect(fromRust.status).toBe(404)
  })

  it.each([
    ['the tag', (tag: string) => ({ 'if-none-match': tag }), 304],
    ['the tag without its weak mark', (tag: string) => ({ 'if-none-match': tag.slice(2) }), 304],
    ['a list with the tag', (tag: string) => ({ 'if-none-match': `"old", ${tag}` }), 304],
    ['any tag', () => ({ 'if-none-match': '*' }), 304],
    ['another tag', () => ({ 'if-none-match': '"old"' }), 200],
    ['a forced reload', (tag: string) => ({ 'if-none-match': tag, 'cache-control': 'no-cache' }), 200],
    ['a date only', () => ({ 'if-modified-since': new Date().toUTCString() }), 200],
  ])('revalidates a copy from Node: %s', async (_name, headers, status) => {
    const tag = (await send(node!.port, 'GET', '/bg/dawn_2-x.webp')).headers.etag!
    const { fromRust, differ } = await both('GET', '/bg/dawn_2-x.webp', headers(tag))
    expect(differ, POWERED_BY).toEqual(['header:x-powered-by'])
    expect(fromRust.status).toBe(status)
  })

  it('gives the 304 of a HEAD a length, which the relay drops', async () => {
    const tag = (await send(node!.port, 'GET', '/bg/dawn_2-x.webp')).headers.etag!
    const { fromRust, differ } = await both('HEAD', '/bg/dawn_2-x.webp', { 'if-none-match': tag })
    expect(fromRust.status).toBe(304)
    expect(differ, POWERED_BY).toEqual(['header:content-length', 'header:x-powered-by'])
  })

  it('fails on a file it cannot read, without naming it', async () => {
    const { fromNode, fromRust } = await both('GET', '/bg/folder.webp')
    expect([fromNode.status, fromRust.status]).toEqual([500, 500])
    expect(fromRust.body, ERROR_BODY).toBe('')
  })

  it.each(['/BG/dawn_2-x.webp'])('does not know %s, which Express matches loosely', async (url) => {
    const { fromNode, fromRust } = await both('GET', url)
    expect([fromNode.status, fromRust.status]).toEqual([200, 404])
  })

  it.each([
    ['POST', 404],
    ['PUT', 404],
    ['DELETE', 404],
    ['OPTIONS', 200],
  ])('refuses %s, which would never be forwarded', async (method, status) => {
    const { fromNode, fromRust } = await both(method, '/bg/dawn_2-x.webp')
    expect([fromNode.status, fromRust.status]).toEqual([status, 405])
  })

  it('serves nothing for a malformed escape', async () => {
    const { fromNode, fromRust } = await both('GET', '/bg/%zz.webp')
    expect([fromNode.status, fromRust.status], BAD_ESCAPE).toEqual([400, 404])
  })

  it('leaves the images to Node when they are in a bucket', async () => {
    const withBucket = await startRust(binary as string, { cwd: node!.dataDir, env: { BUCKET: 'images' } })
    try {
      expect((await send(withBucket.port, 'GET', '/bg/dawn_2-x.webp')).status).toBe(404)
    } finally {
      withBucket.child.kill()
    }
  })
})
