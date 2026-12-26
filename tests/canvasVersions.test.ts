import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { canvasChanged, canvasVersion, numberOf, openCanvasVersions, readsVersions } from '../server/canvasVersions.ts'

/** What the next writes and truncates do instead: fail, or write half. */
const disk = vi.hoisted(() => ({ writes: [] as ('fail' | 'half')[], truncateFails: false }))
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>()
  return {
    ...fs,
    writeSync: (fd: number, bytes: Uint8Array, from: number, length: number, at: number) => {
      const wrong = disk.writes.shift()
      if (wrong === 'fail') throw new Error('ENOSPC')
      return fs.writeSync(fd, bytes, from, wrong === 'half' ? length / 2 : length, at)
    },
    ftruncateSync: (fd: number, length: number) => {
      if (disk.truncateFails) throw new Error('EIO')
      fs.ftruncateSync(fd, length)
    },
  }
})

describe('canvas versions', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'doop-test-versions-'))
  const file = path.join(dir, 'versions')
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  const secret = () => readFileSync(file).toString('latin1', 8, 72)
  const inFile = (id: string) => String(readFileSync(file).readBigUInt64LE(128 + numberOf(id) * 8))

  it('does nothing until a file is asked for', () => {
    canvasChanged('a')
    expect(canvasVersion('a')).toBe('0')
    expect(readsVersions('')).toBe(false)
  })

  it('gives each canvas the number Rust looks for (crates/diazo-server/src/canvases.rs)', () => {
    expect(['', '9QOq59bIOD', 'été-✓'].map(numberOf)).toEqual([7385, 51932, 948])
  })

  it('moves the number of the canvas that changed, in the file too', () => {
    openCanvasVersions(file)
    expect(readFileSync(file).toString('latin1', 0, 8)).toBe('DIAZOCV1')
    expect(statSync(file).mode & 0o777).toBe(0o600)
    const [a, b] = [canvasVersion('a'), canvasVersion('b')]
    expect(inFile('a')).toBe(a)
    canvasChanged('a')
    expect(canvasVersion('a')).not.toBe(a)
    expect(inFile('a')).toBe(canvasVersion('a'))
    expect(inFile('b')).toBe(b)
  })

  it('takes new numbers and a new secret at each start', () => {
    openCanvasVersions(file)
    const before = { number: canvasVersion('a'), secret: secret() }
    openCanvasVersions(file)
    expect(canvasVersion('a')).not.toBe(before.number)
    expect(inFile('a')).toBe(canvasVersion('a'))
    expect(readsVersions(before.secret)).toBe(false)
    expect(readsVersions(secret())).toBe(true)
    expect(readsVersions(undefined)).toBe(false)
  })

  it('refuses a file that holds something else, and leaves it as it is', () => {
    const other = path.join(dir, 'other')
    writeFileSync(other, 'my notes', { mode: 0o644 })
    const before = canvasVersion('a')
    expect(() => openCanvasVersions(other)).toThrow('something else')
    expect(readFileSync(other, 'utf8')).toBe('my notes')
    expect(statSync(other).mode & 0o777).toBe(0o644)
    expect(canvasVersion('a')).toBe(before)
  })

  describe('when the disk fails', () => {
    beforeEach(() => {
      vi.useFakeTimers()
      vi.spyOn(console, 'error').mockImplementation(() => {})
      openCanvasVersions(file)
    })
    afterEach(() => {
      disk.writes = []
      disk.truncateFails = false
      vi.useRealTimers()
      vi.restoreAllMocks()
    })

    it.each(['fail', 'half'] as const)('empties the file, then writes all of it again (%s)', (wrong) => {
      disk.writes = [wrong, 'half', 'fail']
      canvasChanged('a')
      expect(statSync(file).size).toBe(0)
      canvasChanged('b')
      for (let retry = 0; retry < 2; retry++) {
        vi.advanceTimersByTime(1000)
        expect(statSync(file).size).toBe(0)
      }
      vi.advanceTimersByTime(1000)
      expect([inFile('a'), inFile('b')]).toEqual([canvasVersion('a'), canvasVersion('b')])
      expect(readsVersions(secret())).toBe(true)
      canvasChanged('a')
      expect(inFile('a')).toBe(canvasVersion('a'))
      expect(vi.getTimerCount()).toBe(0)
    })

    it('is right again after a second even when it cannot empty the file', () => {
      disk.writes = ['fail']
      disk.truncateFails = true
      canvasChanged('a')
      expect(inFile('a')).not.toBe(canvasVersion('a'))
      vi.advanceTimersByTime(1000)
      expect(inFile('a')).toBe(canvasVersion('a'))
    })
  })
})
