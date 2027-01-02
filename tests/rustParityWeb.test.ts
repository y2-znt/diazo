/*
 * The built web app, the public files, robots.txt and sitemap.xml served by
 * the Rust server in front of Node (ADR 0017). Node keeps every other route.
 */
import { cpSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { startServer, type Server } from './harness.ts'
import { differences, POWERED_BY, rustBinary, send, startRust, writtenBy, type RustServer } from './rustParityRig.ts'

const binary = rustBinary()
const INDEX = '<!doctype html><title>Diazo</title>'
const SCRIPT = '/assets/index-Ab_1.js'
const ASSET = '0123456789abcdefghijklmnopqrstuvwxyz'
const BYTES = Buffer.from(Array.from({ length: 200_000 }, (_, i) => (i * 7) % 256))
const LARGE = 'export const label = "Diazo"\n'.repeat(500)
/* in seconds, with 345.6 ms: Node rounds the tag to 346 ms, Last-Modified has none */
const SECOND = Date.parse('2026-12-20T10:11:12Z') / 1000
const BUILT = SECOND + 0.3456
const IMMUTABLE = 'public, max-age=31536000, immutable'
const EXTENSIONS = ['js', 'css', 'js.map', 'json', 'wasm', 'woff2', 'svg', 'png', 'jpg', 'webp', 'mp4']

describe.skipIf(!binary)('Node and Rust serve the same web app and public files', () => {
  let node: Server | undefined
  let front: RustServer | undefined

  const both = async (method: string, url: string, headers = {}) => {
    const [direct, through] = await Promise.all([
      send(node!.port, method, url, headers),
      send(front!.port, method, url, headers),
    ])
    return { direct, through, differ: differences(direct, through) }
  }

  /** Rust answers it, and the answer is Node's with its own name left out. */
  const answeredByRust = async (method: string, url: string, headers = {}) => {
    const { direct, through, differ } = await both(method, url, headers)
    expect(writtenBy(through), `${method} ${url} should be Rust`).toBe('rust')
    expect(differ, `${method} ${url}: ${POWERED_BY}`).toEqual(['header:x-powered-by'])
    return { direct, through }
  }

  /** Left to Node, and passed back as Node sent it. */
  const leftToNode = async (method: string, url: string, headers = {}) => {
    const { through, differ } = await both(method, url, headers)
    expect(writtenBy(through), `${method} ${url} should stay with Node`).toBe('node')
    expect(differ, `${method} ${url}`).toEqual([])
    return through
  }

  beforeAll(async () => {
    node = await startServer({ NODE_ENV: 'production', BETTER_AUTH_SECRET: 'test-secret-not-for-real-use' })
    const dist = path.join(node.dataDir, 'dist')
    mkdirSync(path.join(dist, 'assets', 'sub'), { recursive: true })
    cpSync(path.join(process.cwd(), 'public'), dist, { recursive: true })
    writeFileSync(path.join(dist, 'index.html'), INDEX)
    writeFileSync(path.join(dist, 'private.js'), 'private')
    const folder = path.join(dist, 'assets')
    for (const extension of EXTENSIONS) {
      writeFileSync(path.join(folder, `index-Ab_1.${extension}`), extension === 'js' ? ASSET : BYTES)
    }
    writeFileSync(path.join(folder, 'large-Cd4zW8b2.js'), LARGE)
    writeFileSync(path.join(folder, 'empty.js'), '')
    writeFileSync(path.join(folder, 'sub', 'nested.js'), 'nested')
    mkdirSync(path.join(folder, '.vite'), { recursive: true })
    writeFileSync(path.join(folder, '.vite', 'manifest.json'), '{}')
    writeFileSync(path.join(folder, 'tone.mp3'), 'mp3')
    writeFileSync(path.join(folder, 'big-Ab1.js'), Buffer.alloc(1024 * 1024 + 1, 0x78))
    for (const name of [
      ...EXTENSIONS.map((extension) => `index-Ab_1.${extension}`),
      'large-Cd4zW8b2.js',
      'empty.js',
      'sub/nested.js',
    ]) {
      utimesSync(path.join(folder, name), BUILT, BUILT)
    }
    writeFileSync(path.join(folder, '.hidden.js'), 'hidden')
    front = await startRust(binary as string, {
      cwd: node.dataDir,
      env: {
        NODE_ENV: 'production',
        NODE_SERVER_URL: `http://127.0.0.1:${node.port}`,
        BETTER_AUTH_URL: node.base,
      },
    })
  }, 90_000)

  afterAll(() => {
    front?.child.kill()
    node?.stop()
  })

  it.each([
    '/',
    '/index.html',
    '/c/some-canvas',
    '/c/some-canvas/proto?frame=1',
    '/desktop/signin?provider=google&challenge=abc',
    '/desktop/handoff',
    '/oauth/consent',
    '/settings',
    '/admin',
    '/community',
    '/integrations',
    '/libraries',
    '/automations/1',
    '/w/ws-1',
    '/l/lib-1',
  ])('serves the app shell at %s', async (url) => {
    const { through } = await answeredByRust('GET', url)
    expect(through.status).toBe(200)
    expect(through.headers['content-type']).toBe('text/html; charset=UTF-8')
    expect(through.headers['cache-control']).toBe('public, max-age=0')
    expect(through.body).toBe(INDEX)
  })

  it('answers HEAD for the shell without a body', async () => {
    const { through } = await answeredByRust('HEAD', '/desktop/signin')
    expect(through.status).toBe(200)
    expect(through.headers['content-length']).toBe(String(INDEX.length))
    expect(through.body).toBe('')
  })

  it.each([
    ['/favicon.ico', 'image/x-icon'],
    ['/favicon.png', 'image/png'],
    ['/favicon.svg', 'image/svg+xml'],
    ['/apple-touch-icon.png', 'image/png'],
    ['/logo.png', 'image/png'],
    ['/doop-sync.js', 'application/javascript; charset=UTF-8'],
  ])('serves the public file %s', async (url, contentType) => {
    const { through } = await answeredByRust('GET', url)
    expect(through.status).toBe(200)
    expect(through.headers['content-type']).toBe(contentType)
    expect(through.headers['cache-control']).toBe('public, max-age=0')
    expect(through.headers['accept-ranges']).toBe('bytes')
    expect(through.body.length).toBeGreaterThan(0)
  })

  it('opens the desktop landing on the icon', async () => {
    const { through } = await answeredByRust('GET', '/favicon.ico')
    expect(through.status).toBe(200)
    expect(through.headers['content-type']).toBe('image/x-icon')
    const icon = readFileSync(path.join(process.cwd(), 'public', 'favicon.ico'))
    expect(through.body === icon.toString('latin1')).toBe(true)
  })

  it.each(EXTENSIONS)('serves a built .%s asset byte for byte', async (extension) => {
    const expected = extension === 'js' ? Buffer.from(ASSET) : BYTES
    const { through } = await answeredByRust('GET', `/assets/index-Ab_1.${extension}`)
    expect(through.status).toBe(200)
    expect(through.headers['content-length']).toBe(String(expected.length))
    expect(through.headers['accept-ranges']).toBe('bytes')
    expect(through.headers['cache-control']).toBe(IMMUTABLE)
    expect(through.headers['last-modified']).toBe('Sun, 20 Dec 2026 10:11:12 GMT')
    expect(through.body === expected.toString('latin1')).toBe(true)
  })

  it.each([
    ['HEAD', SCRIPT],
    ['GET', `${SCRIPT}?v=2`],
    ['GET', '/assets/%69ndex-Ab_1.js'],
    ['GET', '/assets/sub/nested.js'],
    ['GET', '/assets/empty.js'],
  ])('%s %s', async (method, url) => {
    const { through } = await answeredByRust(method, url)
    expect(through.status).toBe(200)
    if (method === 'HEAD') expect(through.body).toBe('')
  })

  it('sends the script as Node does: no compression, no encoding header', async () => {
    const url = '/assets/large-Cd4zW8b2.js'
    for (const encoding of ['br, gzip', 'gzip', 'identity']) {
      const { direct, through } = await answeredByRust('GET', url, { 'accept-encoding': encoding })
      expect(through.headers['content-encoding']).toBeUndefined()
      expect(direct.headers['content-encoding']).toBeUndefined()
      expect(through.body).toBe(LARGE)
    }
  })

  it.each([
    ['bytes=0-9', 'bytes 0-9/36', '0123456789'],
    ['bytes=30-', 'bytes 30-35/36', 'uvwxyz'],
    ['bytes=-4', 'bytes 32-35/36', 'wxyz'],
    ['bytes=30-999', 'bytes 30-35/36', 'uvwxyz'],
  ])('answers the range %s', async (range, contentRange, expected) => {
    const { through } = await answeredByRust('GET', SCRIPT, { range })
    expect(through.status).toBe(206)
    expect(through.headers['content-range']).toBe(contentRange)
    expect(through.headers['content-length']).toBe(String(expected.length))
    expect(through.headers['cache-control']).toBe(IMMUTABLE)
    expect(through.body).toBe(expected)
  })

  it('serves a dot-directory asset like Node', async () => {
    const { through } = await answeredByRust('GET', '/assets/.vite/manifest.json')
    expect(through.status).toBe(200)
    expect(through.headers['content-type']).toBe('application/json; charset=UTF-8')
    expect(through.headers['cache-control']).toBe(IMMUTABLE)
    expect(through.body).toBe('{}')
  })

  it('streams a large file through Node, but answers its HEAD and small range', async () => {
    const url = '/assets/big-Ab1.js'
    const large = await leftToNode('GET', url)
    expect(large.status).toBe(200)
    expect(large.body).toHaveLength(1024 * 1024 + 1)
    const head = (await answeredByRust('HEAD', url)).through
    expect(head.status).toBe(200)
    expect(head.headers['content-length']).toBe(String(1024 * 1024 + 1))
    expect(head.body).toBe('')
    const part = (await answeredByRust('GET', url, { range: 'bytes=0-3' })).through
    expect(part.status).toBe(206)
    expect(part.headers['content-range']).toBe(`bytes 0-3/${1024 * 1024 + 1}`)
    expect(part.body).toBe('xxxx')
  })

  it('revalidates a copy from Node', async () => {
    const first = (await answeredByRust('GET', SCRIPT)).through
    const tag = first.headers.etag!
    const modified = first.headers['last-modified']!
    const cases: [Record<string, string>, number][] = [
      [{ 'if-none-match': tag }, 304],
      [{ 'if-modified-since': modified }, 304],
      [{ 'if-none-match': tag, 'if-modified-since': modified }, 304],
      [{ 'if-none-match': '"old"', 'if-modified-since': modified }, 200],
      [{ 'if-none-match': tag, 'cache-control': 'no-cache' }, 200],
      [{ 'if-none-match': tag, range: 'bytes=0-3' }, 304],
    ]
    for (const [headers, status] of cases) {
      const { through } = await answeredByRust('GET', SCRIPT, headers)
      expect(through.status, JSON.stringify(headers)).toBe(status)
      if (status === 304) {
        expect(through.headers['content-type']).toBeUndefined()
        expect(through.headers['content-length']).toBeUndefined()
        expect(through.body).toBe('')
      }
    }
    const head = (await answeredByRust('HEAD', SCRIPT, { 'if-none-match': tag })).through
    expect(head.status).toBe(304)
    expect(head.headers['content-length']).toBeUndefined()
    expect(head.body).toBe('')
  })

  it.each([
    ['GET', SCRIPT, { 'if-match': '"other"' }],
    ['GET', SCRIPT, { 'if-unmodified-since': 'Sun, 20 Dec 2026 10:11:11 GMT' }],
    ['GET', SCRIPT, { range: 'bytes=-999' }],
    ['GET', '/assets/tone.mp3', {}],
    ['GET', '/%61ssets/index-Ab_1.js', {}],
    ['GET', '/c/../private.js', {}],
  ])('leaves %s %s %o to Node', async (method, url, headers) => {
    await leftToNode(method, url, headers)
  })

  it('answers a missing or hidden asset with the same 404 as Node', async () => {
    for (const url of ['/assets/missing.js', '/assets/.hidden.js', '/assets/index-Ab_1.js.gz']) {
      const { through } = await answeredByRust('GET', url)
      expect(through.status, url).toBe(404)
      expect(through.headers['content-type']).toBe('text/plain; charset=utf-8')
      expect(through.headers['content-length']).toBe('9')
      expect(through.body).toBe('Not Found')
    }
    const { through } = await answeredByRust('HEAD', '/assets/missing.js')
    expect(through.status).toBe(404)
    expect(through.headers['content-length']).toBe('9')
    expect(through.body).toBe('')
  })

  it.each([
    ['GET', '/unknown'],
    ['GET', '/api/nope'],
    ['GET', '/ASSETS/index-Ab_1.js'],
    ['GET', '/assets/%zz'],
    ['GET', '/assets/..%2Fprivate.js'],
    ['GET', '/assets/sub'],
    ['GET', '/assets/'],
    ['POST', SCRIPT],
    ['PUT', SCRIPT],
    ['DELETE', SCRIPT],
    ['OPTIONS', SCRIPT],
    ['POST', '/c/some-canvas'],
  ])('leaves %s %s to Node', async (method, url) => {
    await leftToNode(method, url)
  })

  it.each(['/robots.txt', '/sitemap.xml'])('serves the crawler file %s', async (url) => {
    const { through } = await answeredByRust('GET', url)
    expect(through.status).toBe(200)
    if (url === '/robots.txt') {
      expect(through.headers['content-type']).toBe('text/plain; charset=utf-8')
      expect(through.body).toBe(
        `User-agent: *\nAllow: /\nDisallow: /api/\nDisallow: /c/\n\nSitemap: ${node!.base}/sitemap.xml\n`,
      )
    } else {
      expect(through.headers['content-type']).toBe('application/xml; charset=utf-8')
      expect(through.body).toBe(
        `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n  <url><loc>${node!.base}/</loc></url>\n</urlset>\n`,
      )
    }
    const tag = through.headers.etag!
    const head = (await answeredByRust('HEAD', url)).through
    expect(head.status).toBe(200)
    expect(head.headers['content-length']).toBe(String(through.headers['content-length']))
    expect(head.body).toBe('')
    const fresh = (await answeredByRust('GET', url, { 'if-none-match': tag })).through
    expect(fresh.status).toBe(304)
    expect(fresh.headers.etag).toBe(tag)
    expect(fresh.headers['content-type']).toBeUndefined()
    expect(fresh.body).toBe('')
    const query = (await answeredByRust('GET', `${url}?v=1`)).through
    expect(query.body).toBe(through.body)
  })

  it.each([
    ['POST', '/robots.txt'],
    ['POST', '/sitemap.xml'],
    ['GET', '/robots.txt/'],
    ['GET', '/sitemap.xml/'],
  ])('leaves %s %s to Node', async (method, url) => {
    await leftToNode(method, url)
  })
})
