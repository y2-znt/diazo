import { randomBytes, timingSafeEqual } from 'node:crypto'
import { closeSync, fchmodSync, openSync, writeSync } from 'node:fs'

/**
 * A number per canvas in a file, moved on whenever the canvas changes. The
 * Rust server (ADR 0017, crates/diazo-server/src/canvases.rs) keeps the
 * canvases it has read, and looks at this number before it sends one again.
 * The number moves in the same turn of the event loop as the canvas, so
 * nobody can hear of a change from here and then get an older canvas there.
 *
 * Two canvases may share a number: a change of one makes Rust read the other
 * again, for nothing.
 */

const MAGIC = 'DIAZOCV1'
const SECRET_BYTES = 32
const NUMBERS_AT = 128
export const NUMBERS = 65_536

interface Versions {
  fd: number
  secret: Buffer
  numbers: BigUint64Array
  /** a write failed, so the whole file is written at the next change */
  behind: boolean
}

let versions: Versions | undefined

/** Start from numbers no earlier process used. The file is written in place,
 *  because Rust may have it open. Throws when it cannot be written. */
export function openCanvasVersions(file: string): void {
  const secret = Buffer.from(randomBytes(SECRET_BYTES).toString('hex'))
  const first = BigInt(`0x${randomBytes(6).toString('hex')}`)
  closeSync(openSync(file, 'a', 0o600))
  const fd = openSync(file, 'r+')
  fchmodSync(fd, 0o600)
  versions = { fd, secret, numbers: new BigUint64Array(NUMBERS).fill(first), behind: false }
  writeAll(versions)
}

function writeAll({ fd, secret, numbers }: Versions): void {
  const header = Buffer.alloc(NUMBERS_AT)
  header.write(MAGIC)
  secret.copy(header, MAGIC.length)
  const all = Buffer.concat([header, Buffer.from(numbers.buffer)])
  if (writeSync(fd, all, 0, all.length, 0) !== all.length) throw new Error('canvas versions: the file is not whole')
}

/** FNV-1a, folded to the count of numbers. */
export function numberOf(canvasId: string): number {
  let hash = 0x811c9dc5
  for (const byte of Buffer.from(canvasId)) hash = Math.imul(hash ^ byte, 0x01000193)
  return ((hash >>> 16) ^ hash) & (NUMBERS - 1)
}

/** Call it in the same turn of the event loop as the change itself. */
export function canvasChanged(canvasId: string): void {
  if (!versions) return
  const { fd, numbers, behind } = versions
  const at = numberOf(canvasId)
  numbers[at]!++
  try {
    if (behind) writeAll(versions)
    else writeSync(fd, numbers, at * 8, 8, NUMBERS_AT + at * 8)
    versions.behind = false
  } catch (error) {
    versions.behind = true
    console.error('[canvas versions] Rust may send an old canvas until this file can be written', error)
  }
}

/** The number a canvas has now. */
export const canvasVersion = (canvasId: string): string => String(versions?.numbers[numberOf(canvasId)] ?? 0)

/** The secret of the file proves that the caller may read it: this machine. */
export function readsVersions(secret: string | undefined): boolean {
  if (!versions || !secret) return false
  const given = Buffer.from(secret)
  return given.length === versions.secret.length && timingSafeEqual(given, versions.secret)
}
