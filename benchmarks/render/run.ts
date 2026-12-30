import { execFileSync, spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'

/**
 * DIA-64 render driver comparison: runs the Rust CDP prototype and the
 * TypeScript worker prototype in alternating rounds, samples their process
 * trees (RSS, CPU) every 100 ms and writes raw results. See README.md.
 */

const args = process.argv.slice(2)
function flag(name: string, fallback?: string): string | undefined {
  const at = args.indexOf(name)
  return at >= 0 ? args[at + 1] : fallback
}

const here = import.meta.dirname
const repo = path.resolve(here, '../..')
const binary = path.join(here, 'driver/target/release/render-bench')
const fixtures = path.join(here, 'fixtures')
const workerScript = path.join(here, 'worker.ts')
const iterations = Number(flag('--iterations', '8'))
const rounds = Number(flag('--rounds', '2'))
const outPath = flag('--out', path.join(here, 'results/latest.json'))!
const saveDir = flag('--save-dir')
const only = flag('--only') // rust | worker | undefined

if (!fs.existsSync(binary)) {
  process.stderr.write(
    `missing ${binary}; build it first:\n  cargo build --release --manifest-path benchmarks/render/driver/Cargo.toml\n`,
  )
  process.exit(1)
}
fs.mkdirSync(path.dirname(outPath), { recursive: true })

interface ProcSample {
  t: number
  total: number
  procs: [number, number, number, number][] // pid, ppid, rss KB, cpu seconds
}

function parsePsTime(text: string): number {
  const parts = text.split(':').map(Number)
  let seconds = 0
  for (const part of parts) seconds = seconds * 60 + (part || 0)
  return seconds
}

function sample(): [number, number, number, number][] {
  const out = execFileSync('ps', ['-Ao', 'pid=,ppid=,rss=,time='], { encoding: 'utf8' })
  const rows: [number, number, number, number][] = []
  for (const line of out.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)/.exec(line)
    if (!m) continue
    rows.push([Number(m[1]), Number(m[2]), Number(m[3]), parsePsTime(m[4]!)])
  }
  return rows
}

interface RunOutcome {
  mode: string
  result: Record<string, unknown>
  resources: Record<string, unknown>
}

function descendants(procs: Map<number, { ppid: number; rss: number; cpu: number }>, root: number): Set<number> {
  const children = new Map<number, number[]>()
  for (const [pid, value] of procs) {
    const list = children.get(value.ppid) ?? []
    list.push(pid)
    children.set(value.ppid, list)
  }
  const seen = new Set<number>()
  const stack = [root]
  while (stack.length) {
    const pid = stack.pop()!
    if (seen.has(pid)) continue
    seen.add(pid)
    for (const child of children.get(pid) ?? []) stack.push(child)
  }
  return seen
}

function runOne(mode: 'rust' | 'worker', round: number): Promise<RunOutcome> {
  const resultPath = path.join(os.tmpdir(), `dia64-${mode}-${round}-${process.pid}.json`)
  const cliArgs =
    mode === 'rust'
      ? [binary, 'rust', '--fixtures', fixtures, '--iterations', String(iterations), '--out', resultPath]
      : [
          binary,
          'client',
          '--fixtures',
          fixtures,
          '--iterations',
          String(iterations),
          '--out',
          resultPath,
          '--worker-workdir',
          repo,
          '--worker-script',
          workerScript,
        ]
  if (saveDir) cliArgs.push('--save-dir', saveDir)

  return new Promise((resolve, reject) => {
    const started = Date.now()
    const child = spawn(cliArgs[0]!, cliArgs.slice(1), { stdio: ['ignore', 'pipe', 'inherit'] })
    const root = child.pid!
    const samples: ProcSample[] = []
    const timer = setInterval(() => {
      try {
        samples.push({ t: Date.now() - started, total: 0, procs: sample() })
      } catch {
        /* ps failed transiently: skip the tick */
      }
    }, 100)
    child.stdout.on('data', () => {})
    child.on('error', (error) => {
      clearInterval(timer)
      reject(error)
    })
    child.on('exit', (code) => {
      clearInterval(timer)
      if (code !== 0) {
        reject(new Error(`${mode} exited with ${code}`))
        return
      }
      try {
        const result = JSON.parse(fs.readFileSync(resultPath, 'utf8')) as Record<string, unknown>
        fs.rmSync(resultPath, { force: true })
        const chromePid = typeof result.chrome_pid === 'number' ? result.chrome_pid : null
        const workerPid = typeof result.worker_pid === 'number' ? result.worker_pid : null
        let peakTreeRss = 0
        let peakChromeRss = 0
        let peakNonChromeRss = 0
        let peakProcs = 0
        const firstCpu = new Map<number, number>()
        const lastCpu = new Map<number, number>()
        const chromePids = new Set<number>()
        const maxRssByPid = new Map<number, number>()
        for (const tick of samples) {
          const procs = new Map<number, { ppid: number; rss: number; cpu: number }>()
          for (const [pid, ppid, rss, cpu] of tick.procs) {
            procs.set(pid, { ppid, rss, cpu })
            maxRssByPid.set(pid, Math.max(maxRssByPid.get(pid) ?? 0, rss))
          }
          const tree = descendants(procs, root)
          let treeRss = 0
          for (const pid of tree) {
            const proc = procs.get(pid)!
            treeRss += proc.rss
            /* CPU is counted only for this run's process tree, never the whole Mac */
            if (!firstCpu.has(pid)) firstCpu.set(pid, proc.cpu)
            lastCpu.set(pid, proc.cpu)
          }
          let chromeRss = 0
          if (chromePid && procs.has(chromePid)) {
            const chromeTree = descendants(procs, chromePid)
            for (const pid of chromeTree) {
              chromeRss += procs.get(pid)?.rss ?? 0
              chromePids.add(pid)
            }
          }
          peakTreeRss = Math.max(peakTreeRss, treeRss)
          peakChromeRss = Math.max(peakChromeRss, chromeRss)
          peakNonChromeRss = Math.max(peakNonChromeRss, treeRss - chromeRss)
          peakProcs = Math.max(peakProcs, tree.size)
        }
        let totalCpuSeconds = 0
        let chromeCpuSeconds = 0
        for (const [pid, first] of firstCpu) {
          const used = Math.max(0, (lastCpu.get(pid) ?? first) - first)
          totalCpuSeconds += used
          if (chromePids.has(pid)) chromeCpuSeconds += used
        }
        const rssMb = (kb: number) => Math.round((kb / 1024) * 10) / 10
        const resources = {
          samples: samples.length,
          durationMs: Date.now() - started,
          peakTreeRssMb: rssMb(peakTreeRss),
          peakChromeTreeRssMb: rssMb(peakChromeRss),
          peakNonChromeRssMb: rssMb(peakNonChromeRss),
          peakTreeProcesses: peakProcs,
          totalCpuSeconds: Math.round(totalCpuSeconds * 100) / 100,
          chromeCpuSeconds: Math.round(chromeCpuSeconds * 100) / 100,
          driverCpuSeconds: Math.round((totalCpuSeconds - chromeCpuSeconds) * 100) / 100,
          peakDriverProcessRssMb: rssMb(maxRssByPid.get(root) ?? 0),
          peakWorkerProcessRssMb: workerPid ? rssMb(maxRssByPid.get(workerPid) ?? 0) : undefined,
        }
        resolve({ mode, result, resources })
      } catch (error) {
        reject(error)
      }
    })
  })
}

function toolVersion(command: string, toolArgs: string[]): string | undefined {
  const done = spawnSync(command, toolArgs, { encoding: 'utf8' })
  return done.status === 0 ? done.stdout.trim().split('\n')[0] : undefined
}

async function main() {
  const chromePath = process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  const host = {
    platform: `${os.platform()} ${os.release()} ${os.arch()}`,
    macos: toolVersion('sw_vers', ['-productVersion']),
    cpu: os.cpus()[0]?.model,
    cpus: os.cpus().length,
    memoryGb: Math.round((os.totalmem() / 1024 ** 3) * 10) / 10,
    node: process.version,
    bun: toolVersion('bun', ['--version']),
    rustc: toolVersion('rustc', ['--version']),
    chrome: toolVersion(chromePath, ['--version']),
    chromePath,
    builtAt: fs.statSync(binary).mtime.toISOString(),
    iterations,
    rounds,
    loadBefore: os.loadavg().map((v) => Math.round(v * 100) / 100),
  }
  process.stderr.write(`host ${JSON.stringify(host)}\n`)

  const all: Array<{
    round: number
    order: string
    mode: string
    result: Record<string, unknown>
    resources: Record<string, unknown>
  }> = []
  for (let round = 1; round <= rounds; round++) {
    const order: Array<'rust' | 'worker'> = round % 2 === 1 ? ['rust', 'worker'] : ['worker', 'rust']
    for (const mode of order) {
      if (only && only !== mode) continue
      process.stderr.write(`round ${round}: ${mode}...\n`)
      const outcome = await runOne(mode, round)
      all.push({ round, order: order.join(','), ...outcome })
    }
  }
  const document = {
    generatedAt: new Date().toISOString(),
    host: { ...host, loadAfter: os.loadavg().map((v) => Math.round(v * 100) / 100) },
    runs: all,
  }
  fs.writeFileSync(outPath, JSON.stringify(document, null, 2) + '\n')
  process.stderr.write(`wrote ${outPath}\n`)

  const median = (values: number[]) => {
    const sorted = [...values].sort((a, b) => a - b)
    const mid = Math.floor(sorted.length / 2)
    return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2
  }
  for (const mode of ['rust', 'worker'] as const) {
    const runs = all.filter((run) => run.mode === mode)
    if (!runs.length) continue
    const line: string[] = []
    for (const op of ['thumbnail_jpeg', 'screenshot_png', 'image_png_2x', 'pdf', 'motion_pngseq']) {
      const values = runs.flatMap((run) => {
        const ops = run.result.ops as Record<string, { ms: number[] }>
        return ops[op]?.ms ?? []
      })
      line.push(`${op}=${median(values).toFixed(0)}ms`)
    }
    process.stderr.write(`${mode}: ${line.join(' ')}\n`)
  }
}

await main()
