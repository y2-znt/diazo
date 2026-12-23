/* /bg/<file> through Node's relay to the real Rust server, against Node alone (ADR 0017). */
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { startServer, type Server } from './harness.ts'
import { differences, rustBinary, send, startRust, type RustServer } from './rustParityRig.ts'

const binary = rustBinary()

/* every byte value: a body read as text would not survive */
const IMAGE = Buffer.from(Array.from({ length: 70_000 }, (_, i) => (i * 7) % 256))

describe.skipIf(!binary)('a background is the same with and without the Rust server', () => {
  let alone: Server | undefined
  let relay: Server | undefined
  let rust: RustServer | undefined

  const store = (root: string, name: string) => {
    const folder = path.join(root, 'data', 'assets', 'bg')
    mkdirSync(folder, { recursive: true })
    writeFileSync(path.join(folder, name), IMAGE)
  }

  const compare = async (method: string, url: string, headers = {}) => {
    const [expected, got] = await Promise.all([
      send(alone!.port, method, url, headers),
      send(relay!.port, method, url, headers),
    ])
    expect(differences(expected, got), `${method} ${url}`).toEqual([])
    return got
  }

  const compareAll = async () => {
    const image = await compare('GET', '/bg/dawn.webp')
    expect([image.status, image.body.length]).toEqual([200, IMAGE.length])
    for (const url of ['/bg/dawn.webp?v=2', '/bg/dawn.webp/', '/bg/%64awn.webp', '/BG/dawn.webp', '/bg/missing.webp'])
      await compare('GET', url)
    await compare('HEAD', '/bg/dawn.webp')
    const tag = { 'if-none-match': image.headers.etag }
    expect((await compare('GET', '/bg/dawn.webp', tag)).status).toBe(304)
    expect((await compare('HEAD', '/bg/dawn.webp', tag)).status).toBe(304)
    expect((await compare('GET', '/bg/dawn.webp', { ...tag, 'cache-control': 'no-cache' })).status).toBe(200)
    expect((await compare('GET', '/bg/dawn.webp', { 'if-none-match': '"old"' })).status).toBe(200)
    const dated = { ...tag, 'if-modified-since': new Date().toUTCString() }
    expect((await compare('GET', '/bg/dawn.webp', dated)).status).toBe(200)
    expect((await compare('GET', '/bg/dawn.webp', { range: 'bytes=0-9' })).status).toBe(200)
  }

  beforeAll(async () => {
    alone = await startServer({ BUCKET: '' })
    const rustRoot = path.join(alone.dataDir, 'rust')
    store(alone.dataDir, 'dawn.webp')
    store(rustRoot, 'dawn.webp')
    store(rustRoot, 'only-rust.webp')
    rust = await startRust(binary as string, { cwd: rustRoot })
    relay = await startServer({ BUCKET: '', RUST_SERVER_URL: `http://127.0.0.1:${rust.port}` })
    store(relay.dataDir, 'dawn.webp')
    store(relay.dataDir, 'only-node.webp')
  }, 120_000)

  afterAll(() => {
    rust?.child.kill()
    relay?.stop()
    alone?.stop()
  })

  it('while Rust answers', async () => {
    expect((await send(relay!.port, 'GET', '/bg/only-rust.webp')).status).toBe(200)
    await compareAll()
  })

  it('when Rust does not have the image', async () => {
    expect((await send(relay!.port, 'GET', '/bg/only-node.webp')).status).toBe(200)
  })

  it('when Rust stops in the middle of many requests', async () => {
    const answers = Array.from({ length: 200 }, async (_, i) => {
      await new Promise((resolve) => setTimeout(resolve, i))
      if (i === 100) rust!.child.kill('SIGKILL')
      return send(relay!.port, 'GET', '/bg/dawn.webp')
    })
    const whole = IMAGE.toString('latin1')
    for (const { status, body } of await Promise.all(answers)) expect([status, body === whole]).toEqual([200, true])
    expect((await send(relay!.port, 'GET', '/bg/only-rust.webp')).status).toBe(404)
    await compareAll()
  })
})
