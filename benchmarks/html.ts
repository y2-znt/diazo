/*
 * Parsing frame HTML with parse5 in Node and with html5ever in Rust, on one
 * thread (ADR 0017). Same pages in, no HTTP. First it checks that both write
 * the same page back.
 */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse, serialize } from 'parse5'
import { DASHBOARD, KIT, LANDING, MOBILE, PRICING, PRICING_V2 } from '../scripts/demo-content.ts'
import { frameHtml } from './lib/fixtures.ts'
import { median } from './lib/report.ts'

const SECONDS = 0.6
const ROUNDS = 5

const JOBS = {
  /* with the source offsets server/elementIds.ts needs; html5ever has none */
  'parse, with offsets in Node': {
    rust: 'parse',
    node: (html: string) => parse(html, { sourceCodeLocationInfo: true }),
  },
  parse: { rust: 'parse', node: (html: string) => parse(html) },
  'parse and write back': { rust: 'rewrite', node: (html: string) => serialize(parse(html)) },
}

function inNode(pages: string[], job: (html: string) => unknown, seconds: number): number {
  let rounds = 0
  const started = performance.now()
  while (performance.now() - started < seconds * 1000) {
    for (const page of pages) job(page)
    rounds++
  }
  return (performance.now() - started) / rounds
}

execFileSync('cargo', ['build', '--release', '--locked', '-p', 'diazo-server', '--example', 'html'], {
  stdio: 'inherit',
})
const rust = (...args: string[]) =>
  execFileSync('target/release/examples/html', args, { encoding: 'utf8', maxBuffer: 64 * 1024 ** 2 })

const FIXTURES = fileURLToPath(new URL('../tests/fixtures/', import.meta.url))
const fixtures = readdirSync(FIXTURES, { recursive: true, encoding: 'utf8' })
  .filter((name) => name.endsWith('.html'))
  .sort()
  .map((name) => path.join(FIXTURES, name))

const dir = mkdtempSync(path.join(tmpdir(), 'diazo-html-'))
try {
  const written = (pages: string[]) =>
    pages.map((page, i) => {
      const file = path.join(dir, `${pages.length}-${i}.html`)
      writeFileSync(file, page)
      return file
    })
  const demo = [LANDING, PRICING, PRICING_V2, DASHBOARD, MOBILE, ...KIT.map((frame) => frame.html)]
  const inputs = {
    [`${demo.length} frames of the README demo`]: written(demo),
    'one generated frame of 512 KB, almost only tags': written([frameHtml(1, 512 * 1024)]),
    [`${fixtures.length} pages of tests/fixtures, mostly scripts`]: fixtures,
  }
  for (const [name, files] of Object.entries(inputs)) {
    const pages = files.map((file) => readFileSync(file, 'utf8'))
    const differ = files.filter((file, i) => rust('print', file) !== serialize(parse(pages[i]!)))
    const kb = pages.reduce((sum, page) => sum + page.length, 0) / 1024
    console.log(
      `${name}, ${kb.toFixed(0)} KB, Node ${process.version}. Written back differently: ${differ.length || 'none'}`,
    )
    for (const file of differ) console.log(`  ${path.basename(file)}`)

    const rows = Object.entries(JOBS).map(([job, { rust: command, node }]) => {
      const nodeMs: number[] = []
      const rustMs: number[] = []
      inNode(pages, node, SECONDS / 2)
      /* in turn, so a slower moment of the machine reaches both */
      for (let round = 0; round < ROUNDS; round++) {
        nodeMs.push(inNode(pages, node, SECONDS))
        rustMs.push(Number(rust(command, String(SECONDS), ...files)))
      }
      const [slow, fast] = [median(nodeMs)!, median(rustMs)!]
      return { job, 'Node ms': +slow.toFixed(2), 'Rust ms': +fast.toFixed(2), 'Node / Rust': +(slow / fast).toFixed(1) }
    })
    console.table(rows)
  }
} finally {
  rmSync(dir, { recursive: true, force: true })
}
