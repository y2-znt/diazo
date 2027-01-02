import { randomBytes, timingSafeEqual } from 'node:crypto'
import { closeSync, fchmodSync, fstatSync, ftruncateSync, openSync, readSync, writeSync } from 'node:fs'

/**
 * A number per canvas in a file, moved on whenever the canvas changes. The
 * Rust server (ADR 0017, crates/diazo-server) keeps the canvases it has read
 * and who may open them, and looks at this number before it uses them again.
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
const RETRY_MS = 1000

interface Versions {
  fd: number
  secret: Buffer
  numbers: BigUint64Array
  /** a write failed: the file is empty until all of it can be written again */
  behind: boolean
}

let versions: Versions | undefined

/** Start from numbers no earlier process used. The file is written in place,
 *  because Rust may have it open. Throws when it cannot be written, or holds
 *  something else. */
export function openCanvasVersions(file: string): void {
  const secret = Buffer.from(randomBytes(SECRET_BYTES).toString('hex'))
  const first = BigInt(`0x${randomBytes(6).toString('hex')}`)
  closeSync(openSync(file, 'a', 0o600))
  const fd = openSync(file, 'r+')
  try {
    if (!isOurs(fd)) throw new Error(`${file} holds something else than canvas versions`)
    fchmodSync(fd, 0o600)
    const opened = { fd, secret, numbers: new BigUint64Array(NUMBERS).fill(first), behind: false }
    writeAll(opened)
    versions = opened
  } catch (error) {
    closeSync(fd)
    throw error
  }
}

function isOurs(fd: number): boolean {
  if (fstatSync(fd).size === 0) return true
  const start = Buffer.alloc(MAGIC.length)
  readSync(fd, start, 0, start.length, 0)
  return start.toString('latin1') === MAGIC
}

function writeAll({ fd, secret, numbers }: Versions): void {
  const header = Buffer.alloc(NUMBERS_AT)
  header.write(MAGIC)
  secret.copy(header, MAGIC.length)
  write(fd, Buffer.concat([header, Buffer.from(numbers.buffer)]), 0)
}

function write(fd: number, bytes: Uint8Array, at: number): void {
  if (writeSync(fd, bytes, 0, bytes.length, at) !== bytes.length) throw new Error('only a part was written')
}

/** Rust finds no number in an empty file, and leaves every canvas to Node. */
function fallBehind(from: Versions): void {
  from.behind = true
  try {
    ftruncateSync(from.fd, 0)
  } catch (error) {
    console.error('[canvas versions] Rust may send an old canvas until this file can be written', error)
  }
  setTimeout(() => {
    if (from !== versions) return
    try {
      writeAll(from)
      from.behind = false
    } catch {
      fallBehind(from)
    }
  }, RETRY_MS).unref()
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
  if (behind) return
  try {
    write(fd, new Uint8Array(numbers.buffer, at * 8, 8), NUMBERS_AT + at * 8)
  } catch (error) {
    console.error('[canvas versions] not written, canvases are left to Node until they are', error)
    fallBehind(versions)
  }
}

/** The number a canvas has now. */
export const canvasVersion = (canvasId: string): string => String(versions?.numbers[numberOf(canvasId)] ?? 0)

/** The secret both servers share, for a call Node makes to Rust. */
export function versionsSecret(): string | undefined {
  return versions?.secret.toString('latin1')
}

/** The secret of the file proves that the caller may read it: this machine. */
export function readsVersions(secret: string | undefined): boolean {
  if (!versions || !secret) return false
  const given = Buffer.from(secret)
  return given.length === versions.secret.length && timingSafeEqual(given, versions.secret)
}
