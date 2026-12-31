/*
 * The schedule math of `shared/automations.ts` against Rust's `--next-run`:
 * every time zone Node knows, across five years and all three schedule kinds,
 * plus Node's offsets and short zone names.
 *
 * Node's ICU carries tzdata 2026e; the expected digest below was made from
 * shared/nextRunAt under Node 26.15.1 (ICU 78.3, tz 2026e). When the running
 * Node has the same tzdata, the answers are also compared one by one.
 */
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { nextRunAt, type Schedule } from '../shared/automations.ts'

const binary = process.env.DIAZO_SERVER_BIN
const NODE_TZDATA = '2026e'
const EXPECTED_DIGEST = '737a5fcf79ccdbb92a3f221121b947afcbcbf385bae7eaed0696abee2fefeb74'

const SHORT_ZONES = [
  'ACT',
  'AET',
  'AGT',
  'ART',
  'AST',
  'BET',
  'BST',
  'CAT',
  'CET',
  'CNT',
  'CST',
  'CTT',
  'EAT',
  'ECT',
  'EET',
  'EST',
  'GMT',
  'HST',
  'IET',
  'IST',
  'JST',
  'MET',
  'MIT',
  'MST',
  'NET',
  'NST',
  'PLT',
  'PNT',
  'PRC',
  'PRT',
  'PST',
  'ROC',
  'ROK',
  'SST',
  'UCT',
  'UTC',
  'VST',
  'WET',
  'pst',
  'cet',
  'utc',
]
const OFFSETS = ['+02:00', '-05:30', '+02', '+0200', '-00:00', '+14:00', '-12:00']
const EXTRA_ZONES = [
  'UTC',
  'Etc/UTC',
  'GMT',
  'US/Eastern',
  'Europe/Kiev',
  'Asia/Calcutta',
  'Australia/Lord_Howe',
  'Pacific/Chatham',
  'Asia/Kathmandu',
  'America/Havana',
  'europe/berlin',
  'us/eastern',
  'etc/utc',
  'australia/sydney',
  'america/argentina/buenos_aires',
  'Etc/GMT+5',
  'Etc/GMT-5',
  'CST6CDT',
  'EST5EDT',
  'PST8PDT',
  'MST7MDT',
  'Asia/Kolkata',
  'Asia/Calcutta',
]

interface Case {
  schedule: Schedule
  after: number
}

function cases(): Case[] {
  const zones = [...new Set([...Intl.supportedValuesOf('timeZone'), ...EXTRA_ZONES, ...SHORT_ZONES, ...OFFSETS])]
  const out: Case[] = []
  for (const tz of zones) {
    for (let year = 2026; year <= 2030; year++) {
      for (const [month, day] of [
        [0, 15],
        [2, 29],
        [5, 15],
        [9, 25],
        [10, 1],
      ] as const) {
        const after = Date.UTC(year, month, day, 12, 34, 0)
        out.push({ schedule: { kind: 'daily', weekday: 0, hour: 2, minute: 30, tz }, after })
        out.push({ schedule: { kind: 'weekly', weekday: (year + month) % 7, hour: 2, minute: 30, tz }, after })
        out.push({ schedule: { kind: 'weekdays', weekday: 0, hour: 9, minute: 0, tz }, after })
        out.push({ schedule: { kind: 'daily', weekday: 0, hour: 9, minute: 0, tz }, after })
      }
    }
  }
  for (const tz of ['Mars/Olympus', '', 'Nowhere/Here']) {
    out.push({ schedule: { kind: 'daily', weekday: 0, hour: 9, minute: 0, tz }, after: 1_788_955_200_000 })
  }
  return out
}

async function rustAnswers(input: Case[]): Promise<(number | null)[]> {
  const child = spawn(binary as string, ['--next-run'], { stdio: ['pipe', 'pipe', 'inherit'] })
  let out = ''
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk: string) => (out += chunk))
  child.stdin.end(input.map((item) => JSON.stringify(item)).join('\n') + '\n')
  const code = await new Promise<number | null>((resolve) => child.on('close', resolve))
  expect(code).toBe(0)
  const lines = out.trim().split('\n')
  expect(lines).toHaveLength(input.length)
  return lines.map((line) => (JSON.parse(line) as { next: number | null }).next)
}

describe.skipIf(!binary)('the schedule math matches Node across every time zone', () => {
  it('gives the same next run for every zone, kind and date', async () => {
    const input = cases()
    const fromRust = await rustAnswers(input)
    const digest = createHash('sha256').update(JSON.stringify(fromRust)).digest('hex')
    expect(digest).toBe(EXPECTED_DIGEST)

    if (process.versions.tz === NODE_TZDATA) {
      const mismatches: string[] = []
      for (let i = 0; i < input.length; i++) {
        const item = input[i]!
        const want = nextRunAt(item.schedule, item.after)
        if (fromRust[i] !== want) {
          if (mismatches.length < 20) {
            mismatches.push(`${JSON.stringify(item.schedule)} @ ${item.after}: ${fromRust[i]} != ${want}`)
          }
        }
      }
      expect(mismatches).toEqual([])
    }
    expect(input.length).toBeGreaterThan(40_000)
  }, 30_000)
})
