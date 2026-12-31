/*
 * The gzip of a canvas read, in Node and in Rust, on one thread (ADR 0017).
 * Same bytes in, no HTTP: this is the work the baseline found expensive.
 */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { gunzipSync, gzipSync } from 'node:zlib'
import { frameHtml } from './lib/fixtures.ts'
import { median } from './lib/report.ts'

/** What `compression()` uses on /api: zlib's default level is 6. */
const LEVELS = [6, 4, 1]
const SECONDS = 0.8
const ROUNDS = 5

interface Sample {
  ms: number
  bytes: number
}

function inNode(input: Buffer, level: number): Sample {
  const output = gzipSync(input, { level })
  if (!gunzipSync(output).equals(input)) throw new Error('gzip did not round-trip')
  let rounds = 0
  const started = performance.now()
  while (performance.now() - started < SECONDS * 1000) {
    gzipSync(input, { level })
    rounds++
  }
  return { ms: (performance.now() - started) / rounds, bytes: output.length }
}

execFileSync('cargo', ['build', '--release', '--locked', '-p', 'diazo-server', '--example', 'gzip'], {
  stdio: 'inherit',
})
const inRust = (file: string, level: number) =>
  JSON.parse(
    execFileSync('target/release/examples/gzip', [file, String(level), String(SECONDS)], { encoding: 'utf8' }),
  ) as Sample

const FIXTURES = fileURLToPath(new URL('../tests/fixtures/', import.meta.url))
const pages = readdirSync(FIXTURES, { recursive: true, encoding: 'utf8' })
  .filter((name) => name.endsWith('.html'))
  .sort()
  .map((name) => readFileSync(path.join(FIXTURES, name), 'utf8'))
const canvas = (frames: string[]) => Buffer.from(JSON.stringify({ frames: frames.map((html) => ({ html })) }))
const inputs = {
  /* the canvas of bench:http: every frame repeats itself, which flatters gzip */
  'generated frames': canvas(Array.from({ length: 50 }, (_, i) => frameHtml(i))),
  'HTML pages of tests/fixtures': canvas(pages),
}

const dir = mkdtempSync(path.join(tmpdir(), 'diazo-gzip-'))
try {
  const file = path.join(dir, 'canvas.json')
  for (const [name, input] of Object.entries(inputs)) {
    writeFileSync(file, input)
    console.log(`${name}, ${(input.length / 1024).toFixed(0)} KB, Node ${process.version}`)
    const rows = LEVELS.map((level) => {
      const node: Sample[] = []
      const rust: Sample[] = []
      /* in turn, so a slower moment of the machine reaches both */
      for (let round = 0; round < ROUNDS; round++) {
        node.push(inNode(input, level))
        rust.push(inRust(file, level))
      }
      const ms = (samples: Sample[]) => Number(median(samples.map((sample) => sample.ms))!.toFixed(2))
      const kb = (samples: Sample[]) => Number((samples[0]!.bytes / 1024).toFixed(1))
      return { level, 'Node ms': ms(node), 'Rust ms': ms(rust), 'Node KB': kb(node), 'Rust KB': kb(rust) }
    })
    console.table(rows)
  }
} finally {
  rmSync(dir, { recursive: true, force: true })
}
