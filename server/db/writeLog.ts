import { AsyncLocalStorage } from 'node:async_hooks'
import { QueryPromise } from 'drizzle-orm'
import { env } from '../env.ts'
import { loggable, refusal, writeTable, WriteLost } from './failure.ts'

/**
 * The writes the live path does not wait for (server/db/persist.ts).
 *
 * One that fails is logged, and what it said is lost: memory stays right, and
 * the next write of the same row brings the database up to date. That is not
 * enough for a run a worker executes (server/jobHost.ts), which is told that
 * its work is stored. So the writes asked for by a job's requests are followed:
 * `landed` makes the refused ones again, and throws while they are refused.
 * So are all of them once the process stops: no next write will come. Those
 * refused just before count too: the signal may have reached Postgres first.
 *
 * Every slotted write names a set of scopes (`writeSlot` keys) whose columns
 * or rows it writes completely. Keys are hierarchical: a prefix covers the
 * rows and column groups below it (a canvas delete covers a comment row, a
 * media row covers its transcript group). The active index keeps the writes
 * still in flight or kept in the journal; an overlapping query touches only
 * the key's ancestors and descendants, not every pending refusal. A newer
 * successful write clears older kept writes whose scopes it covers; a newer
 * write overlapping but not covering an older refusal is kept after it and
 * replayed in order. While an older write is still in flight, newer overlapping
 * writes are kept so a late completion cannot win over them. If an older write
 * lands late, or fails with an error that leaves it possibly in the database,
 * the newer overlapping writes that may already have reached the database are
 * marked dirty and made again after it. A replay that a newer clean success
 * already covers is dropped before it runs.
 * Replays go through the same `inOrder` queue as new writes and re-check their
 * place inside it.
 *
 * Writes without a slot keep the old ordered log, where later writes replay too
 * so the last one still has the last word. A missing key is a wildcard: it can
 * never let an older refusal overwrite a newer write.
 */

type WriteKeys = string | readonly string[]

interface Write {
  id: number
  /** when it was asked for */
  askedAt: number
  /** the complete scopes this write covers, when known */
  keys?: string[]
  /** the queue its real writes and replays go through */
  group?: string
  /** the followed job whose request asked for it */
  job?: string
  /** the same write, once more; none when it cannot be repeated */
  again?: () => Promise<unknown>
  /** resolves once the database took it or refused it */
  done: Promise<void>
  settled: boolean
  /** indexed in the active key maps right now */
  indexed?: boolean
  /** why the job does not have it yet: a `WriteLost` is for good */
  refused?: { error: unknown }
  /** refused with no job to tell, and kept until then in case the process stops */
  recent?: { error: unknown; until: number }
  /** a refusal no later write has fixed yet; kept for the verified drain */
  unlanded?: { error: unknown }
  /** may have been overwritten by an older write; replayed once settled */
  dirty?: boolean
  /** cleanup for a pending write dropped as superseded */
  dropped?: () => void
}

/** How long before the signal a refusal can be due to the same stop. */
export const RECENT_MS = 5_000

/** Build a line key from its parts. Each part is escaped so a colon or a
 *  percent in an id or a name can never make one line look like part of
 *  another. Prefix coverage is how a bulk delete or a full-row write covers
 *  the rows and column groups below it. */
export function writeSlot(...parts: readonly (string | number)[]): string {
  return parts.map((part) => encodeURIComponent(String(part))).join(':')
}

function normalizeKeys(input: WriteKeys | undefined): string[] | undefined {
  if (input === undefined) return undefined
  const list = typeof input === 'string' ? [input] : [...input]
  const unique = [...new Set(list)].sort()
  return unique.length ? unique : undefined
}

/** writes without a row slot: the ordered log, kept until the head is clean */
const legacy: Write[] = []
/** every write still under way, slotted or not */
const inFlight = new Set<Write>()
/** slotted writes that are still in flight or kept for a replay */
const active = new Set<Write>()
/** kept writes without keys (wildcard followers) */
const wildcardActive = new Set<Write>()
/** key -> active writes that name exactly this key */
const activeExact = new Map<string, Set<Write>>()
/** key -> active writes with any key at or below this key */
const activeUnder = new Map<string, Set<Write>>()
/** settled slotted refusals and followers that need consideration or replay */
const journalSet = new Set<Write>()
const followed = new Set<string>()
const asking = new AsyncLocalStorage<string>()
let mending: Promise<void> | undefined
let stopping = false
let nextId = 1

/* A verified canvas drain (server/canvasDrain.ts) seals new canvas writes
   before it flushes. Writers that call their persistence helper once sealed
   are refused without touching the database; each one is kept with a way to
   write it, so a resume or the next drain replays it instead of losing it. */
interface BlockedWrite {
  id: number
  label: string
  redo?: () => Promise<unknown>
  keys?: string[]
  group?: string
}
let sealed = false
let blocked: BlockedWrite[] = []

/** Refuse new canvas writes from now on. */
export function sealWrites(): void {
  sealed = true
}

/** Accept canvas writes again (the drain failed, or the handover was called off). */
export function unsealWrites(): void {
  sealed = false
  /* a failed drain or a resume is not a process stop: refusals are not kept
     for good just because a drain ran earlier */
  stopping = false
}

export function writesSealed(): boolean {
  return sealed
}

/** Record a write that a sealed server refused, and give its caller an error.
 *  `redo` repeats the same write once the server accepts writes again. A newer
 *  keyed write replaces the queued writes whose scopes it covers. */
export function blockWrite(label: string, redo?: () => Promise<unknown>, keysInput?: WriteKeys, group?: string): Error {
  const keys = normalizeKeys(keysInput)
  if (keys) {
    blocked = blocked.filter((entry) => !(entry.keys && keysCoveredByKeys(keys, entry.keys)))
  }
  blocked.push({
    id: nextId++,
    label,
    ...(redo ? { redo } : {}),
    ...(keys ? { keys } : {}),
    ...(group ? { group } : {}),
  })
  return new Error(`canvas write refused while draining: ${label}`)
}

/** The tables writers tried to write while sealed; they stay queued. */
export function blockedWriteLabels(): string[] {
  return blocked.map((entry) => entry.label)
}

export function hasBlockedWrites(): boolean {
  return blocked.length > 0
}

/** Drop the queued blocked writes and return their tables (tests, cleanup). */
export function takeBlockedWrites(): string[] {
  return blocked.splice(0).map((entry) => entry.label)
}

function prefixesOf(key: string): string[] {
  const out = [key]
  let at = key.indexOf(':')
  while (at >= 0) {
    out.push(key.slice(0, at))
    at = key.indexOf(':', at + 1)
  }
  return out
}

function addSet(map: Map<string, Set<Write>>, key: string, write: Write): void {
  let set = map.get(key)
  if (!set) map.set(key, (set = new Set()))
  set.add(write)
}

function removeSet(map: Map<string, Set<Write>>, key: string, write: Write): void {
  const set = map.get(key)
  if (!set) return
  set.delete(write)
  if (!set.size) map.delete(key)
}

function indexWrite(write: Write): void {
  if (write.indexed) return
  write.indexed = true
  if (!write.keys) {
    wildcardActive.add(write)
    return
  }
  active.add(write)
  for (const key of write.keys) {
    addSet(activeExact, key, write)
    for (const prefix of prefixesOf(key)) addSet(activeUnder, prefix, write)
  }
}

function detachWrite(write: Write): void {
  journalSet.delete(write)
  if (!write.indexed) return
  write.indexed = false
  if (!write.keys) {
    wildcardActive.delete(write)
    return
  }
  active.delete(write)
  for (const key of write.keys) {
    removeSet(activeExact, key, write)
    for (const prefix of prefixesOf(key)) removeSet(activeUnder, prefix, write)
  }
}

function keysCoveredByKeys(cover: readonly string[], target: readonly string[]): boolean {
  return target.every((part) => cover.some((whole) => part === whole || part.startsWith(`${whole}:`)))
}

function isCoveredBy(coverer: Write, target: Write): boolean {
  if (!coverer.keys || !target.keys) return false
  return keysCoveredByKeys(coverer.keys, target.keys)
}

function overlapsWrites(a: Write, b: Write): boolean {
  if (!a.keys || !b.keys) return true
  return a.keys.some((one) =>
    b.keys!.some((two) => one === two || one.startsWith(`${two}:`) || two.startsWith(`${one}:`)),
  )
}

/** Active writes sharing a key with these keys: an ancestor is looked up by
 *  exact key on each prefix, a descendant or equal key by the prefix index. */
function overlappingActive(keys: string[] | undefined): Set<Write> {
  const out = new Set<Write>()
  for (const write of wildcardActive) out.add(write)
  if (!keys) {
    for (const write of active) out.add(write)
    return out
  }
  for (const key of keys) {
    for (const prefix of prefixesOf(key)) {
      const exact = activeExact.get(prefix)
      if (exact) for (const write of exact) out.add(write)
    }
    const under = activeUnder.get(key)
    if (under) for (const write of under) out.add(write)
  }
  return out
}

function legacyPendingBefore(id: number): boolean {
  return legacy.some((write) => write.id < id && (write.refused !== undefined || write.unlanded !== undefined))
}

function hasOlderActive(write: Write): boolean {
  for (const entry of overlappingActive(write.keys)) {
    if (entry !== write && entry.id < write.id) return true
  }
  return legacyPendingBefore(write.id)
}

/** Whether `newer`, not settled yet, may already be in the database when `older`
 *  ends. A newer write in another queue can start at any time. In one queue it
 *  only starts after `older` ends or once a turn timer has fired since `older`
 *  was asked; writes without a group are assumed to share one queue per slot
 *  (library, curation and versions do). */
function mayHaveCrossed(older: Write, newer: Write): boolean {
  if (older.group !== newer.group) return true
  return lastOverrun >= older.askedAt
}

/** Drop a superseded entry that will never be replayed. */
function abandonWrite(write: Write): void {
  if (write.unlanded !== undefined && write.dropped) {
    const dropped = write.dropped
    delete write.dropped
    dropped()
  }
  detachWrite(write)
}

/** Remove settled active writes and the clean followers left without an older
 *  entry, stopping at pending/dirty writes and writes still in flight. */
function retireWrites(initial: readonly Write[]): void {
  const queue = [...initial]
  const seen = new Set<Write>()
  while (queue.length) {
    const write = queue.shift()!
    if (seen.has(write)) continue
    seen.add(write)
    if (!write.indexed) continue
    const affected: Write[] = []
    for (const entry of overlappingActive(write.keys)) {
      if (entry !== write && entry.id > write.id && entry.settled && journalSet.has(entry)) affected.push(entry)
    }
    abandonWrite(write)
    for (const entry of affected) {
      if (!journalSet.has(entry)) continue
      if (entry.unlanded !== undefined || entry.dirty) continue
      if (!hasOlderActive(entry)) queue.push(entry)
    }
  }
}

let dirtyReplay: Promise<void> | undefined

/** A late older write may have overwritten a newer landed follower; replay the
 *  dirty followers in order through their queues without waiting for a drain. */
function scheduleDirtyReplay(): void {
  if (dirtyReplay) return
  dirtyReplay = Promise.resolve()
    .then(async () => {
      for (let round = 0; round < 4; round++) {
        const dirty = [...journalSet].filter((write) => write.dirty && write.settled && write.unlanded === undefined)
        if (!dirty.length) break
        const ordered = collectFollowers(new Set(dirty))
        for (const write of ordered) {
          if (!journalSet.has(write) || !write.dirty) continue
          await replayJournalEntry(write)
        }
        finalizeJournal()
        if (![...journalSet].some((write) => write.dirty)) break
      }
    })
    .catch(() => {})
    .finally(() => {
      dirtyReplay = undefined
      if (!sealed && [...journalSet].some((write) => write.dirty && write.settled && write.unlanded === undefined)) {
        scheduleDirtyReplay()
      }
    })
}

function finalizeJournal(): void {
  if (!journalSet.size) return
  const entries = [...journalSet].sort((a, b) => a.id - b.id)
  for (const write of entries) {
    if (!journalSet.has(write)) continue
    if (!write.settled || write.unlanded !== undefined || write.dirty) continue
    if (hasOlderActive(write)) continue
    detachWrite(write)
  }
}

/** A newer write that landed cleanly and covers this one: replaying the older
 *  write could only undo it. */
function coveredByCleanNewer(write: Write): boolean {
  for (const entry of overlappingActive(write.keys)) {
    if (entry === write || entry.id <= write.id) continue
    if (!entry.settled || !journalSet.has(entry) || entry.dirty || entry.unlanded !== undefined) continue
    if (isCoveredBy(entry, write)) return true
  }
  return false
}

function handleKeyedLanded(write: Write, schedule = true): void {
  write.settled = true
  const overlaps = [...overlappingActive(write.keys)]
  const superseded = overlaps.filter(
    (entry) =>
      entry !== write && entry.id < write.id && entry.settled && journalSet.has(entry) && isCoveredBy(write, entry),
  )
  let markedDirty = false
  for (const entry of overlaps) {
    if (entry === write || entry.id <= write.id) continue
    if (!entry.settled) {
      if (entry.keys && mayHaveCrossed(write, entry)) entry.dirty = true
      continue
    }
    if (!journalSet.has(entry) || entry.unlanded !== undefined) continue
    entry.dirty = true
    markedDirty = true
  }
  if (superseded.length) retireWrites(superseded)
  if (hasOlderActive(write) || write.dirty) journalSet.add(write)
  else detachWrite(write)
  /* a write marked dirty while its own replay was in flight needs another one */
  if ((markedDirty || write.dirty) && !sealed && (schedule || write.dirty)) scheduleDirtyReplay()
}

function handleKeyedFailed(write: Write, reason: unknown, schedule = true): void {
  write.settled = true
  delete write.dirty
  write.unlanded = { error: reason }
  const overlaps = [...overlappingActive(write.keys)]
  const superseded = overlaps.filter(
    (entry) =>
      entry !== write && entry.id < write.id && entry.settled && journalSet.has(entry) && isCoveredBy(write, entry),
  )
  if (superseded.length) retireWrites(superseded)
  if (reason instanceof WriteLost) {
    /* Only a settled newer write may erase this refusal: an in-flight waitedFor
     * that later fails detaches itself without keeping anything, so dropping
     * this refusal now would lose both. A newer in-flight write that fails later
     * retires this entry from its own failure handler, and one that succeeds
     * retires it from its success handler. */
    const coveredByNewer = [...overlappingActive(write.keys)].some(
      (entry) => entry !== write && entry.id > write.id && entry.settled && isCoveredBy(entry, write),
    )
    if (coveredByNewer) {
      retireWrites([write])
      return
    }
  } else {
    /* The write may be in the database: a newer write it overlapped and may
     * have started before must be made again after this one, once settled or
     * when it lands. A settled one is repaired without waiting for a drain. */
    let markedDirty = false
    for (const entry of overlappingActive(write.keys)) {
      if (entry === write || entry.id <= write.id || !entry.keys) continue
      if (entry.settled) {
        if (!journalSet.has(entry) || entry.unlanded !== undefined) continue
        entry.dirty = true
        markedDirty = true
      } else {
        if (!mayHaveCrossed(write, entry)) continue
        entry.dirty = true
      }
    }
    if (schedule && markedDirty && !sealed) scheduleDirtyReplay()
  }
  if (stopping || write.job) write.refused = { error: reason }
  journalSet.add(write)
}

function handleLegacyLanded(write: Write): void {
  write.settled = true
  for (const entry of overlappingActive(undefined)) {
    if (entry === write || entry.id >= write.id) continue
    indexWrite(write)
    journalSet.add(write)
    return
  }
}

function handleLegacyFailed(write: Write, reason: unknown): void {
  write.settled = true
  if (stopping || write.job) {
    write.refused = { error: reason }
  } else if (!(reason instanceof WriteLost)) {
    write.recent = { error: reason, until: Date.now() + RECENT_MS }
    write.unlanded = { error: reason }
  }
}

function blockedLanded(entry: BlockedWrite): void {
  const write: Write = {
    id: entry.id,
    askedAt: Date.now(),
    ...(entry.keys ? { keys: entry.keys } : {}),
    ...(entry.group ? { group: entry.group } : {}),
    ...(entry.redo ? { again: entry.redo } : {}),
    settled: true,
    done: Promise.resolve(),
  }
  if (entry.keys) {
    indexWrite(write)
    handleKeyedLanded(write)
    finalizeJournal()
  } else {
    handleLegacyLanded(write)
  }
}

function requeueBlocked(keep: readonly BlockedWrite[]): void {
  blocked = [...keep, ...blocked].sort((a, b) => a.id - b.id)
}

/** Write again what was blocked while sealed, before a drain answers ok or a
 *  stop gives up. Entries the database still refuses stay queued and are
 *  returned as failures. */
export async function replayBlockedWrites(): Promise<UnlandedWrite[]> {
  const failures: UnlandedWrite[] = []
  for (let round = 0; round < 3; round++) {
    if (blocked.length === 0) break
    blocked.sort((a, b) => a.id - b.id)
    const batch = blocked.splice(0)
    const keep: BlockedWrite[] = []
    const hasNewer = (entry: BlockedWrite) =>
      entry.keys !== undefined &&
      blocked.some(
        (queued) => queued.keys !== undefined && queued.id > entry.id && keysCoveredByKeys(queued.keys, entry.keys!),
      )
    for (const entry of batch) {
      if (hasNewer(entry)) continue
      if (!entry.redo) {
        failures.push({
          table: entry.label,
          error: new Error(`a write was attempted while draining (${entry.label})`),
        })
        keep.push(entry)
        continue
      }
      try {
        await entry.redo()
        blockedLanded(entry)
      } catch (error) {
        failures.push({ table: entry.label, error })
        if (!hasNewer(entry)) keep.push(entry)
      }
    }
    if (keep.length) {
      requeueBlocked(keep)
      break
    }
  }
  return failures
}

/** Replay queued blocked writes while the server stays closed, through the
 *  normal write log so a still refused one is retried and reported by the next
 *  drain. New writes attempted meanwhile queue behind the batch. */
export async function replayBlockedWritesUnsealed(): Promise<void> {
  while (blocked.length > 0) {
    blocked.sort((a, b) => a.id - b.id)
    const batch = blocked.splice(0)
    for (const entry of batch) {
      if (!entry.redo) {
        console.error(`[db] a write blocked during the drain could not be replayed (${entry.label})`)
        continue
      }
      const redo = entry.redo
      try {
        const run = async () => redo()
        const query = entry.group ? inOrder(entry.group, run) : run()
        await remember(query, run, entry.keys, entry.group)
      } catch {
        /* logged and kept in the write log for the next drain */
      }
    }
  }
}

const isRecent = ({ recent }: Write) => recent !== undefined && Date.now() < recent.until

function prune() {
  if (mending) return
  while (legacy[0]?.settled && !legacy[0].refused && !legacy[0].unlanded && !isRecent(legacy[0])) legacy.shift()
}

/** the last write of each queue */
const queues = new Map<string, Promise<void>>()

/** A write that takes longer lets the next ones go: its connection may be dead,
 *  and they must not wait for it for ever. If its answer comes later, it may
 *  have landed after the newer writes that started meanwhile: those still active
 *  are marked dirty and made again after it. A newer write in one queue only
 *  starts once this write is over or its turn timer has fired, so a long healthy
 *  queue never dirties a write whose turn never expired. */
export const WRITE_TURN_MS = 10_000

/** when a queue last let the next write go before the current one had ended */
let lastOverrun = -Infinity

const turn = (write: Promise<unknown>) =>
  new Promise<void>((over) => {
    const timer = setTimeout(() => {
      lastOverrun = Date.now()
      over()
    }, WRITE_TURN_MS)
    const end = () => {
      clearTimeout(timer)
      over()
    }
    write.then(end, end)
  })

/** Do this write once the ones asked for before it, under the same name, are
 *  over. With DATABASE_URL there are several connections, and two queries sent
 *  one after the other can cross; the other databases have a single one. */
export function inOrder<T>(name: string, write: () => Promise<T>): Promise<T> {
  const run = async () => write()
  if (!env.DATABASE_URL) return run()
  const prior = queues.get(name)
  const done = prior ? prior.then(run) : run()
  const over = prior ? prior.then(() => turn(done)) : turn(done)
  queues.set(name, over)
  void over.then(() => {
    if (queues.get(name) === over) queues.delete(name)
  })
  return done
}

/** Settles once every write asked for so far, or those of one queue, are over or
 *  have had their turn. */
export async function ordered(name?: string): Promise<void> {
  await (name === undefined ? Promise.all(queues.values()) : queues.get(name))
}

function remember<T>(
  query: Promise<T>,
  again?: () => Promise<unknown>,
  keysInput?: WriteKeys,
  group?: string,
  dropped?: () => void,
): Promise<T> {
  const asked = asking.getStore()
  const job = asked !== undefined && followed.has(asked) ? asked : undefined
  const repeat = again ?? (query instanceof QueryPromise ? () => query.execute() as Promise<unknown> : undefined)
  const keys = normalizeKeys(keysInput)
  const write: Write = {
    id: nextId++,
    askedAt: Date.now(),
    ...(keys ? { keys } : {}),
    ...(group ? { group } : {}),
    ...(job ? { job } : {}),
    ...(repeat ? { again: repeat } : {}),
    ...(dropped ? { dropped } : {}),
    settled: false,
    done: Promise.resolve(),
  }
  if (keys) indexWrite(write)
  write.done = query
    .then(
      () => {
        if (keys) handleKeyedLanded(write)
        else handleLegacyLanded(write)
      },
      (error: unknown) => {
        console.error('[db] write failed', loggable(error))
        const reason = repeat ? refusal(error) : new WriteLost(error)
        if (keys) handleKeyedFailed(write, reason)
        else handleLegacyFailed(write, reason)
      },
    )
    .then(() => {
      write.settled = true
      inFlight.delete(write)
      if (!keys) prune()
    })
  inFlight.add(write)
  if (!keys) legacy.push(write)
  return query
}

/** Let a write go on by itself. `again` repeats it, for one that is more than
 *  a single query; it must leave the same rows however often it runs. */
export function swallow(
  query: Promise<unknown>,
  again?: () => Promise<unknown>,
  keys?: WriteKeys,
  group?: string,
  dropped?: () => void,
): void {
  void remember(query, again, keys, group, dropped)
}

/** `swallow`, returning the query for a caller that waits for its answer. */
export function tracked<T>(
  query: Promise<T>,
  again?: () => Promise<unknown>,
  keys?: WriteKeys,
  group?: string,
  dropped?: () => void,
): Promise<T> {
  return remember(query, again, keys, group, dropped)
}

/** `inOrder`, for a write whose caller waits and is told if it fails. It is only
 *  made again after an older one that is, which would otherwise undo it. A
 *  failure is told to the caller, so the drain does not replay it. */
export function waitedFor<T>(
  name: string,
  write: () => Promise<T>,
  again: () => Promise<unknown> = write,
  keysInput?: WriteKeys,
): Promise<T> {
  const query = inOrder(name, write)
  const keys = normalizeKeys(keysInput)
  const kept: Write = {
    id: nextId++,
    askedAt: Date.now(),
    ...(keys ? { keys } : {}),
    group: name,
    again,
    settled: false,
    done: Promise.resolve(),
  }
  if (keys) indexWrite(kept)
  kept.done = query
    .then(
      () => {
        if (keys) handleKeyedLanded(kept)
        else handleLegacyLanded(kept)
      },
      () => {
        delete kept.again
        if (keys) {
          kept.settled = true
          detachWrite(kept)
        }
      },
    )
    .then(() => {
      kept.settled = true
      inFlight.delete(kept)
      if (!keys) prune()
    })
  inFlight.add(kept)
  if (!keys) legacy.push(kept)
  return query
}

/** From now on, `landed` answers for the writes this job asks for. */
export function follow(job: string) {
  followed.add(job)
}

/** From now on, `allLanded` answers for every write, those under way and those
 *  refused a moment ago included. */
export function followAll() {
  stopping = true
  for (const write of legacy) if (write.recent && isRecent(write)) write.refused ??= { error: write.recent.error }
}

/** Nobody waits for this job's writes any more: the refused legacy writes are
 *  given up. A slotted refusal stays in the journal for the drain: another
 *  writer or the next stop must still see it rather than believe the row
 *  landed. */
export function unfollow(job: string) {
  followed.delete(job)
  giveUp(legacy.filter((write) => write.job === job))
  for (const write of journalSet) {
    if (write.job !== job) continue
    delete write.job
    delete write.refused
  }
  finalizeJournal()
}

function giveUp(given: readonly Write[]) {
  for (const write of given) delete write.refused
  prune()
}

/** Do some work as a job: what it writes is that job's. */
export const asJob = <T>(job: string, work: () => T): T => asking.run(job, work)

/** The refused writes are made again, and with them everything written since,
 *  in order: whoever wrote a row last still has the last word on it. */
async function mend(): Promise<void> {
  for (let i = legacy.findIndex((write) => write.refused); i >= 0 && i < legacy.length; i++) {
    const write = legacy[i]!
    await write.done
    if (!write.again) continue
    try {
      await write.again()
      delete write.refused
      delete write.recent
      delete write.unlanded
    } catch (err) {
      const error = refusal(err)
      if (!(error instanceof WriteLost)) throw error
      if (write.refused) write.refused = { error }
    }
  }
}

export interface UnlandedWrite {
  table?: string
  error: unknown
}

async function settledAll(): Promise<void> {
  while (inFlight.size > 0) {
    await Promise.all([...inFlight].map((write) => write.done))
  }
}

function replayItem(write: Write): void {
  delete write.refused
  delete write.recent
  delete write.unlanded
}

interface ReplayOutcome {
  skipped?: boolean
  error?: unknown
}

/** Replay one kept slotted entry inside its own ordered queue. The replay is
 *  an in-flight write from the moment it is asked for (indexed, awaited by
 *  settledAll, with settled false so a newer write is kept behind it) until
 *  its query really ends. The guard is re-checked once the turn comes. */
async function replayJournalEntry(write: Write): Promise<ReplayOutcome> {
  if (!write.again) {
    return {
      error:
        write.unlanded?.error ??
        write.refused?.error ??
        new Error(`a write could not be repeated (${write.keys?.join(',') ?? 'unknown'})`),
    }
  }
  if (!journalSet.has(write)) return { skipped: true }
  if (inFlight.has(write)) {
    await write.done
    if (!journalSet.has(write)) return { skipped: true }
    if (write.unlanded) return { error: write.unlanded.error }
    return {}
  }
  const again = write.again
  write.settled = false
  let resolveDone!: () => void
  const replayDone = new Promise<void>((resolve) => {
    resolveDone = resolve
  })
  write.done = replayDone
  inFlight.add(write)
  const run = async (): Promise<ReplayOutcome> => {
    if (!journalSet.has(write)) {
      write.settled = true
      return { skipped: true }
    }
    if (coveredByCleanNewer(write)) {
      retireWrites([write])
      return { skipped: true }
    }
    delete write.dirty
    try {
      await again()
      delete write.unlanded
      delete write.refused
      delete write.recent
      handleKeyedLanded(write, false)
      return {}
    } catch (err) {
      const error = refusal(err)
      handleKeyedFailed(write, error, false)
      return { error: err }
    }
  }
  try {
    const queued = write.group ? inOrder(write.group, run) : run()
    return await queued
  } finally {
    write.settled = true
    inFlight.delete(write)
    resolveDone()
  }
}

/**
 * The verified drain of every write followed by `followAll`: waits for each
 * one to settle, with no turn limit, then makes the refused ones again in
 * order, all the writes asked after the oldest legacy refusal included so the
 * last one still has the last word. Slotted lines replay their active journal
 * in order through their own queues; a newer overlapping write follows an
 * older refusal, a covering write supersedes it, and pending/dirty entries stay
 * for another try. The method returns what did not land rather than giving it
 * up.
 */
export async function drainWrites(): Promise<UnlandedWrite[]> {
  const failures: UnlandedWrite[] = []
  await settledAll()
  for (let round = 0; round < 4; round++) {
    await Promise.all(legacy.map((write) => write.done))
    finalizeJournal()
    const start = legacy.findIndex((write) => write.refused || write.unlanded)
    const legacyActive = start >= 0 ? legacy.slice(start) : []
    const seen = new Set<number>()
    const items: Array<{ kind: 'legacy' | 'journal'; write: Write }> = []
    for (const write of legacyActive) {
      if (journalSet.has(write) || seen.has(write.id)) continue
      seen.add(write.id)
      items.push({ kind: 'legacy', write })
    }
    for (const write of [...journalSet].sort((a, b) => a.id - b.id)) {
      if (seen.has(write.id)) continue
      seen.add(write.id)
      items.push({ kind: 'journal', write })
    }
    items.sort((a, b) => a.write.id - b.write.id)
    if (!items.length) {
      if (legacy.every((write) => write.settled)) break
      continue
    }
    for (const { kind, write } of items) {
      await write.done
      if (kind === 'legacy') {
        const pending = write.refused ?? write.unlanded
        if (!write.again) {
          if (pending) failures.push({ table: writeTable(pending.error), error: pending.error })
          continue
        }
        try {
          await write.again()
          replayItem(write)
        } catch (err) {
          write.refused = { error: err }
          failures.push({ table: writeTable(err), error: err })
        }
        continue
      }
      const outcome = await replayJournalEntry(write)
      if (outcome.error !== undefined) failures.push({ table: writeTable(outcome.error), error: outcome.error })
    }
    finalizeJournal()
    if (failures.length) break
    prune()
    if (legacy.length === 0 && journalSet.size === 0) break
  }
  return failures
}

/** Retry refused slotted lines that are already settled, in order, without
 *  waiting for a write still under way (a resume on a stuck drain must return
 *  at once). A refusal that still happens stays in the journal. The caller
 *  bounds how long it waits; the queued replay still finishes in order. */
export async function retrySettledWrites(): Promise<void> {
  finalizeJournal()
  if (!journalSet.size) return
  for (const write of [...journalSet].sort((a, b) => a.id - b.id)) {
    if (!journalSet.has(write)) continue
    await replayJournalEntry(write)
  }
  finalizeJournal()
}

async function waitsForJob(job: string): Promise<void> {
  for (;;) {
    const pending = [...inFlight].filter((write) => write.job === job)
    if (!pending.length) return
    await Promise.all(pending.map((write) => write.done))
  }
}

function collectFollowers(roots: ReadonlySet<Write>): Write[] {
  const chosen = new Set(roots)
  let added = true
  while (added) {
    added = false
    for (const entry of journalSet) {
      if (chosen.has(entry)) continue
      if ([...chosen].some((older) => older.id < entry.id && overlapsWrites(older, entry))) {
        chosen.add(entry)
        added = true
      }
    }
  }
  return [...chosen].sort((a, b) => a.id - b.id)
}

/** Everything this job asked for is in the database. Throws when it is not, and
 *  may then be called again. A permanent legacy refusal (`WriteLost`) is given
 *  up after it is said once; a slotted permanent refusal stays in the journal
 *  and is retried at every call until it lands. */
export async function landed(job: string): Promise<void> {
  await waitsForJob(job)
  const legacyMine = legacy.filter((write) => write.job === job)
  const slotFailures: unknown[] = []
  let lastReplayed: Write[] = []
  for (let pass = 0; pass < 4; pass++) {
    finalizeJournal()
    const roots = new Set<Write>()
    for (const entry of journalSet) {
      if (entry.job === job && (entry.unlanded !== undefined || entry.dirty)) roots.add(entry)
      if (entry.dirty && lastReplayed.some((older) => older.id < entry.id && overlapsWrites(older, entry))) {
        roots.add(entry)
      }
    }
    if (!roots.size) break
    const ordered = collectFollowers(roots)
    lastReplayed = ordered
    let failed = false
    for (const write of ordered) {
      const outcome = await replayJournalEntry(write)
      if (outcome.error !== undefined) {
        slotFailures.push(outcome.error)
        failed = true
      }
    }
    finalizeJournal()
    if (failed) break
  }
  await landLegacy(legacyMine)
  if (slotFailures.length) {
    const passing = slotFailures.find((error) => !(error instanceof WriteLost))
    throw passing ?? slotFailures[0]
  }
}

/** The same for every write since `followAll`. */
export async function allLanded(): Promise<void> {
  await settledAll()
  const slotFailures: unknown[] = []
  let passingLegacy: unknown
  let stopped = false
  for (let round = 0; round < 4; round++) {
    finalizeJournal()
    const legacyStart = legacy.findIndex((write) => write.refused)
    const legacyActive = legacyStart >= 0 ? legacy.slice(legacyStart) : []
    const seen = new Set<number>()
    const items: Array<{ kind: 'legacy' | 'journal'; write: Write }> = []
    for (const write of legacyActive) {
      if (journalSet.has(write) || seen.has(write.id)) continue
      seen.add(write.id)
      items.push({ kind: 'legacy', write })
    }
    for (const write of [...journalSet].sort((a, b) => a.id - b.id)) {
      if (seen.has(write.id)) continue
      seen.add(write.id)
      items.push({ kind: 'journal', write })
    }
    items.sort((a, b) => a.write.id - b.write.id)
    if (!items.length) break
    for (const { kind, write } of items) {
      await write.done
      if (kind === 'legacy') {
        if (!write.again) continue
        try {
          await write.again()
          replayItem(write)
        } catch (err) {
          const error = refusal(err)
          if (!(error instanceof WriteLost)) {
            passingLegacy = error
            stopped = true
            break
          }
          if (write.refused) write.refused = { error }
        }
        continue
      }
      const outcome = await replayJournalEntry(write)
      if (outcome.error !== undefined) slotFailures.push(outcome.error)
    }
    finalizeJournal()
    if (stopped || slotFailures.length) break
    if (legacy.every((write) => write.settled) && journalSet.size === 0) break
  }
  if (stopped) throw passingLegacy
  const legacyLeft = legacy.filter((write) => write.refused)
  if (legacyLeft.length) {
    const errors = legacyLeft.map((write) => write.refused!.error)
    giveUp(legacy)
    const passing = errors.find((error) => !(error instanceof WriteLost))
    if (passing) throw passing
    throw errors[0]
  }
  if (slotFailures.length) {
    const passing = slotFailures.find((error) => !(error instanceof WriteLost))
    throw passing ?? slotFailures[0]
  }
}

async function landLegacy(mine: readonly Write[]): Promise<void> {
  await Promise.all(mine.map((write) => write.done))
  if (!mine.some((write) => write.refused)) return
  mending ??= mend().finally(() => {
    mending = undefined
    prune()
  })
  await mending
  const left = mine.flatMap((write) => write.refused ?? [])
  const passing = left.find(({ error }) => !(error instanceof WriteLost))
  if (passing) throw passing.error
  giveUp(mine)
  if (left[0]) throw left[0].error
}
