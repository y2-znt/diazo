import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { canvasChanged, canvasVersion, numberOf, openCanvasVersions, readsVersions } from '../server/canvasVersions.ts'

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
    const before = { number: canvasVersion('a'), secret: secret() }
    openCanvasVersions(file)
    expect(canvasVersion('a')).not.toBe(before.number)
    expect(inFile('a')).toBe(canvasVersion('a'))
    expect(readsVersions(before.secret)).toBe(false)
    expect(readsVersions(secret())).toBe(true)
    expect(readsVersions(undefined)).toBe(false)
  })
})
