import * as persist from './db/persist.ts'
import { store } from './store.ts'
import { getRun } from './agentRuns.ts'
import * as actions from './actions.ts'
import type { Actor, Frame, FrameVersion } from '../shared/types.ts'
import { frameChange, type RollbackResult, type RunFrameChange, type RunTimeline } from '../shared/runReplay.ts'

/* Run replay (shared/runReplay.ts): rebuild what one resident run did from
 * the rows it tagged — its activity lines and the frame versions its writes
 * filed — plus the frames its activity names (a frame it created files no
 * version of its own). */

export const replayDeps = {
  activity: (canvasId: string, runId: string) => persist.listRunActivity(canvasId, runId),
  versionedFrames: (runId: string) => persist.listRunFrameIds(runId),
  versions: (frameId: string) => persist.listFrameVersions(frameId),
  run: (runId: string) => getRun(runId),
}

/** The run's timeline on `canvasId`, or undefined when the run left nothing
 *  on that canvas (an unknown id, or another canvas's run). */
export async function runTimeline(canvasId: string, runId: string): Promise<RunTimeline | undefined> {
  const [run, events, versioned] = await Promise.all([
    replayDeps.run(runId),
    replayDeps.activity(canvasId, runId),
    replayDeps.versionedFrames(runId),
  ])
  if (run && run.canvasId !== canvasId) return undefined
  const ownEvents = events.filter((e) => e.canvasId === canvasId).map(({ canvasId: _c, ...item }) => item)
  const frameIds = [...new Set([...versioned.map((v) => v.frameId), ...ownEvents.flatMap((e) => e.frameId ?? [])])]
  const names = new Map(ownEvents.filter((e) => e.frameId).map((e) => [e.frameId!, frameNameIn(e.message)]))
  const frames = []
  for (const frameId of frameIds) {
    const live = store.getFrame(frameId)
    const versionRow = versioned.find((v) => v.frameId === frameId)
    /* a frame of another canvas never shows up in this canvas's replay */
    if (live ? live.canvasId !== canvasId : versionRow && versionRow.canvasId !== canvasId) continue
    const versions = await replayDeps.versions(frameId)
    frames.push(
      frameChange(
        runId,
        { id: frameId, name: live?.name ?? names.get(frameId) ?? frameId, exists: !!live },
        versions,
        run?.startedAt,
      ),
    )
  }
  if (!run && ownEvents.length === 0 && frames.length === 0) return undefined
  return { runId, ...(run ? { run } : {}), events: ownEvents, frames }
}

/** `created frame “Hero”` → Hero: the name a deleted frame last had. */
function frameNameIn(message: string): string | undefined {
  return /“([^”]+)”/.exec(message)?.[1]
}

/** A rollback that would overwrite work done since the run. */
export class RollbackConflictError extends Error {
  constructor(readonly frames: RunFrameChange[]) {
    super('frames were edited since the run')
  }
}

/** The design of every frame on a canvas at one moment: what a revert checks
 *  nobody wrote over while it was reading versions. */
export type SeenDesigns = ReadonlyMap<string, Pick<Frame, 'html' | 'width' | 'height'>>

export function seenDesigns(canvasId: string): SeenDesigns {
  const frames = store.getCanvas(canvasId)?.frames ?? []
  return new Map(frames.map(({ id, html, width, height }) => [id, { html, width, height }]))
}

export interface RevertOptions {
  /** revert frames written over since the run too */
  force?: boolean
  /** take a created frame off the canvas; by default for good */
  remove?: (frameId: string) => Frame | undefined
  /** last look before anything is written; throwing leaves every frame as it is */
  check?: () => void
}

/**
 * Put every one of these frames back to its state before the run, and remove
 * the ones it created. Each restore files the state it replaces as a version,
 * so a revert is itself in the history. A frame written over since the run is
 * refused unless `force`, all or nothing: every version is read first, then
 * the writes follow without waiting for anything.
 */
export async function revertChanges(
  changes: readonly RunFrameChange[],
  seen: SeenDesigns,
  actor: Actor,
  { force = false, remove = (id) => actions.deleteFrame(id, actor), check }: RevertOptions = {},
): Promise<RollbackResult> {
  const targets = changes.filter((f) => f.exists && (f.created || f.beforeVersionId))
  const refuse = (conflicts: RunFrameChange[]) => {
    if (conflicts.length > 0 && !force) throw new RollbackConflictError(conflicts)
  }
  refuse(targets.filter((f) => f.editedSince))
  const versions = new Map<string, FrameVersion>()
  for (const { frameId, created, beforeVersionId } of targets) {
    const version = created || !beforeVersionId ? undefined : await persist.getFrameVersion(frameId, beforeVersionId)
    if (version) versions.set(frameId, version)
  }
  check?.()
  refuse(targets.filter((f) => writtenOver(f.frameId, seen)))
  const result: RollbackResult = { restored: [], deleted: [] }
  for (const { frameId, created } of targets) {
    if (created) {
      const frame = remove(frameId)
      if (frame) result.deleted.push(frame)
      continue
    }
    const version = versions.get(frameId)
    const restored = version && actions.applyFrameVersion(version, actor)
    if (restored) result.restored.push(restored)
  }
  return result
}

function writtenOver(frameId: string, seen: SeenDesigns): boolean {
  const live = store.getFrame(frameId)
  const then = seen.get(frameId)
  if (!live || !then) return false
  return live.html !== then.html || live.width !== then.width || live.height !== then.height
}

/**
 * Undo a whole resident run, named by its ledger id: every frame it changed
 * goes back to its state before the run, every frame it created is removed
 * (revertChanges: the run comes back whole or not at all).
 */
export async function rollbackRun(
  canvasId: string,
  runId: string,
  actor: Actor,
  { force = false }: { force?: boolean } = {},
): Promise<RollbackResult | undefined> {
  const seen = seenDesigns(canvasId)
  const timeline = await runTimeline(canvasId, runId)
  if (!timeline) return undefined
  return revertChanges(timeline.frames, seen, actor, { force })
}
