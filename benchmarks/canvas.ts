/*
 * Sending a canvas held in memory, whole request: JSON, ETag, gzip and HTTP,
 * with Express and with Rust (ADR 0017). Two small servers with one route
 * each, so without the session check and access rules of the real one.
 */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { gunzipSync } from 'node:zlib'
import compression from 'compression'
import express from 'express'
import { DASHBOARD, KIT, LANDING, MOBILE, PRICING, PRICING_V2 } from '../scripts/demo-content.ts'
import { frameHtml } from './lib/fixtures.ts'
import { createPool, runLoad } from './lib/load.ts'
import { median, percentile } from './lib/report.ts'
import { readUsage } from './lib/server.ts'

/* at 50, Rust fills every core, which makes each request cost more CPU; at 4 neither server is full */
const CASES = [
  { encoding: 'gzip', concurrency: 50 },
  { encoding: 'gzip', concurrency: 4 },
  { encoding: 'identity', concurrency: 50 },
]
const CONNECTIONS = 50
const WARMUP_SECONDS = 1
const RUN_SECONDS = 1
const ROUNDS = 5
const SERVE = '--serve'

/** Prints the address it listens on, like the Rust example does. */
function serve(file: string): void {
  const canvas: unknown = JSON.parse(readFileSync(file, 'utf8'))
  const app = express()
  app.disable('x-powered-by')
  app.use(compression())
  app.get('/', (_req, res) => void res.json(canvas))
  const server = app.listen(0, '127.0.0.1', () =>
    console.log(`http://127.0.0.1:${(server.address() as AddressInfo).port}`),
  )
}

const children: ChildProcess[] = []

async function start(command: string, args: string[]) {
  const child = spawn(command, args, {
    env: { ...process.env, NODE_ENV: 'production' },
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  children.push(child)
  const base = await new Promise<string>((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', (code) => reject(new Error(`${command} exited with ${code}`)))
    child.stdout.once('data', (chunk: Buffer) => resolve(chunk.toString().trim()))
  })
  return { base, pid: child.pid!, pool: createPool(base, CONNECTIONS) }
}

const canvas = (pages: string[]) =>
  JSON.stringify({
    id: 'bench',
    name: 'Bench',
    frames: pages.map((html, i) => ({
      id: `f${i}`,
      name: `Frame ${i}`,
      x: i * 800,
      y: 0,
      width: 720,
      height: 520,
      html,
    })),
  })

async function main() {
  execFileSync('cargo', ['build', '--release', '--locked', '-p', 'diazo-server', '--example', 'canvas'], {
    stdio: 'inherit',
  })
  const inputs = {
    '50 generated frames': canvas(Array.from({ length: 50 }, (_, i) => frameHtml(i))),
    'the frames of the README demo': canvas([
      ...[LANDING, PRICING, PRICING_V2, DASHBOARD, MOBILE],
      ...KIT.map((frame) => frame.html),
    ]),
  }
  const signal = new AbortController().signal
  const dir = mkdtempSync(path.join(tmpdir(), 'diazo-canvas-'))
  try {
    for (const [name, json] of Object.entries(inputs)) {
      const file = path.join(dir, 'canvas.json')
      writeFileSync(file, json)
      const servers = {
        Node: await start(process.execPath, ['--import', 'tsx', fileURLToPath(import.meta.url), SERVE, file]),
        Rust: await start('target/release/examples/canvas', [file]),
      }
      for (const { encoding, concurrency } of CASES) {
        const request = { method: 'GET' as const, path: '/', headers: { 'accept-encoding': encoding } }
        const tags = new Set<unknown>()
        const runs: Record<string, Record<string, number>[]> = { Node: [], Rust: [] }
        for (const [server, { pool }] of Object.entries(servers)) {
          const answer = await pool.request(request)
          const body = Buffer.from(await answer.body.arrayBuffer())
          if ((answer.headers['content-encoding'] ?? 'identity') !== encoding)
            throw new Error(`${server}: not ${encoding}`)
          if ((encoding === 'gzip' ? gunzipSync(body) : body).toString() !== json)
            throw new Error(`${server}: other JSON`)
          tags.add(answer.headers.etag)
          await runLoad(pool, concurrency, WARMUP_SECONDS, () => request, signal)
        }
        if (tags.size !== 1) throw new Error('the two servers give different ETags')

        /* in turn, so a slower moment of the machine reaches both */
        for (let round = 0; round < ROUNDS; round++) {
          for (const [server, { pool, pid }] of Object.entries(servers)) {
            const before = await readUsage(pid)
            const result = await runLoad(pool, concurrency, RUN_SECONDS, () => request, signal)
            const after = await readUsage(pid)
            const served = result.latenciesMs.length
            if (result.errors || !served) throw new Error(`${server}: ${result.errors} errors, ${served} answers`)
            const sorted = result.latenciesMs.sort((a, b) => a - b)
            runs[server]!.push({
              'req/s': served / result.seconds,
              'p50 ms': percentile(sorted, 50)!,
              'p99 ms': percentile(sorted, 99)!,
              'CPU ms/req': ((after.cpuSeconds - before.cpuSeconds) * 1000) / served,
              'RSS MB': after.rssBytes / 1024 ** 2,
              'KB/res': result.bytes / served / 1024,
            })
          }
        }
        console.log(`${name}, ${(json.length / 1024).toFixed(0)} KB of JSON, ${encoding}, ${concurrency} at once`)
        console.table(
          Object.fromEntries(
            Object.entries(runs).map(([server, all]) => [
              server,
              Object.fromEntries(
                Object.keys(all[0]!).map((key) => [key, Number(median(all.map((run) => run[key]!))!.toFixed(2))]),
              ),
            ]),
          ),
        )
      }
      await Promise.all(Object.values(servers).map(({ pool }) => pool.destroy()))
      for (const child of children.splice(0)) child.kill()
    }
  } finally {
    for (const child of children) child.kill()
    rmSync(dir, { recursive: true, force: true })
  }
}

const [flag, file] = process.argv.slice(2)
if (flag === SERVE && file) serve(file)
else await main()
