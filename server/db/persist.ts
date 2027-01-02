import fs from 'node:fs'
import { isResumable } from '../../shared/runs.ts'
import path from 'node:path'
import { nanoid } from 'nanoid'
import { and, desc, eq, getTableName, inArray, isNotNull, sql, type QueryPromise } from 'drizzle-orm'
import { refusal } from './failure.ts'
import { db } from './index.ts'
import { user } from './auth-schema.ts'
import * as t from './schema.ts'
import {
  allLanded as writesAllLanded,
  blockWrite,
  inOrder,
  landed as writesLanded,
  ordered,
  swallow,
  tracked,
  waitedFor,
  writeSlot,
  writesSealed,
} from './writeLog.ts'
import { extractAssetIds } from '../assets.ts'
import { canonicalAgentName, roleByAgentName } from '../../shared/agents.ts'
import { isCommunityCategory } from '../../shared/types.ts'
import { storedLinkAccess } from '../../shared/canvasRole.ts'
import type { ComponentDef } from '../../shared/components.ts'
import type { DesignToken, TokenType } from '../../shared/designTokens.ts'
import type { Composition, RenderJob } from '../../shared/motion.ts'
import type { SceneMedia } from '../../shared/motionMedia.ts'
import type { CanvasSkill } from '../../shared/skills.ts'
import type {
  LibraryIndexState,
  LibraryItem,
  LibraryItemMeta,
  LibraryTaxonomy,
  LibraryVisibility,
} from '../../shared/library.ts'
import { parseRunnerPick } from '../../shared/agentRunner.ts'
import { readCardRoute } from '../../shared/cardRoute.ts'
import type { CurationJob } from '../../shared/libraryCuration.ts'
import { cleanPlanReferences } from '../../shared/chat.ts'
import { byStack } from '../../shared/frameStack.ts'
import { isMarkIntent, isReviewStatus, type Review } from '../../shared/reviewInk.ts'
import { canvasChanged } from '../canvasVersions.ts'
import { unloadHtml } from '../frameHtml.ts'
import type {
  ActivityItem,
  ActorKind,
  AgentTask,
  CardScope,
  Canvas,
  ChatMessage,
  DesignDecision,
  ElementComment,
  Frame,
  FrameVersion,
  FrameVersionInfo,
  GuidelineDoc,
  MemoryProposal,
  MemoryReference,
  CardKind,
  DriftCardPayload,
  RepoCardPayload,
  TaskFeedback,
} from '../../shared/types.ts'

/**
 * Write-through persistence: the in-memory maps stay the source of truth and
 * the hot path; every committed mutation is mirrored here asynchronously.
 * Nothing on the live path (presence, cursors, reveal ticks) awaits the DB.
 */

function queryTable(write: QueryPromise<unknown>): string | undefined {
  const table = (write as unknown as { config?: { table?: unknown } }).config?.table
  if (!table) return undefined
  try {
    const name = getTableName(table as Parameters<typeof getTableName>[0]) as unknown
    return typeof name === 'string' ? name : (name as { name?: string }).name
  } catch {
    return undefined
  }
}

/** Mirror a change of a canvas, in the order it was made. `write` leaves the same
 *  rows however often it runs. */
function save(
  canvasId: string,
  write: QueryPromise<unknown> | (() => Promise<unknown>),
  table?: string,
  keys?: string | readonly string[],
) {
  const run = typeof write === 'function' ? write : () => write.execute()
  if (writesSealed()) {
    const label = table ?? (typeof write === 'function' ? undefined : queryTable(write)) ?? 'canvas'
    blockWrite(label, run, keys, canvasId)
    return
  }
  swallow(inOrder(canvasId, run), run, keys, canvasId)
}

/** every mutable canvas column, so insert and upsert can't drift apart */
function canvasColumns(c: Canvas) {
  return {
    name: c.name,
    pages: c.pages ?? null,
    guides: c.guides?.length ? c.guides : null,
    tokenThemes: c.tokenThemes?.length ? c.tokenThemes : null,
    ownerId: c.ownerId ?? null,
    linkAccess: storedLinkAccess(c.linkAccess) ?? null,
    publishedAt: c.publishedAt ?? null,
    description: c.description ?? null,
    category: c.category ?? null,
    copyCount: c.copyCount ?? 0,
    workspaceId: c.workspaceId ?? null,
    thumbnailFrameId: c.thumbnailFrameId ?? null,
    updatedAt: c.updatedAt,
  }
}

export function saveCanvas(c: Canvas) {
  canvasChanged(c.id)
  save(
    c.id,
    db
      .insert(t.canvases)
      .values({ id: c.id, ...canvasColumns(c), createdAt: c.createdAt })
      .onConflictDoUpdate({ target: t.canvases.id, set: canvasColumns(c) }),
    undefined,
    writeSlot('canvases', c.id),
  )
}

/** Persist a newly duplicated canvas as one unit. Unlike ordinary live edits,
 * duplication must not report success until every copied row is durable. */
export async function saveCanvasCopy(c: Canvas): Promise<void> {
  const copy = () =>
    db.transaction(async (tx) => {
      if (c.ownerId) {
        /* held until the copy lands: the account cannot be deleted before the
           deletion's second pass finds the copy, nor written for a gone one */
        const [owner] = await tx.select({ id: user.id }).from(user).where(eq(user.id, c.ownerId)).for('key share')
        if (!owner) throw new Error('this account was deleted')
      }
      await tx.insert(t.canvases).values({ id: c.id, ...canvasColumns(c), createdAt: c.createdAt })

      if (c.frames.length) {
        await tx.insert(t.frames).values(
          c.frames.map((frame) => ({
            id: frame.id,
            canvasId: frame.canvasId,
            pageId: frame.pageId ?? null,
            name: frame.name,
            x: frame.x,
            y: frame.y,
            width: frame.width,
            height: frame.height,
            html: frame.html,
            createdAt: frame.createdAt,
            updatedAt: frame.updatedAt,
            updatedBy: frame.updatedBy,
            demo: frame.demo ?? null,
            hidden: frame.hidden ?? null,
            locked: frame.locked ?? null,
            z: frame.z ?? null,
            rotation: frame.rotation ?? null,
          })),
        )
      }

      if (c.guidelines?.length) {
        await tx.insert(t.guidelines).values(
          c.guidelines.map((doc) => ({
            canvasId: c.id,
            name: doc.name,
            markdown: doc.markdown,
            title: doc.title ?? null,
            updatedAt: doc.updatedAt,
            updatedBy: doc.updatedBy,
            x: doc.x ?? null,
            y: doc.y ?? null,
          })),
        )
      }

      if (c.skills?.length) {
        await tx.insert(t.canvasSkills).values(c.skills.map((skill) => ({ canvasId: c.id, ...skill })))
      }

      if (c.compositions?.length) {
        await tx.insert(t.compositions).values(c.compositions.map((comp) => compositionRow(comp)))
      }

      if (c.components?.length) {
        await tx.insert(t.components).values(c.components.map((def) => componentRow(c.id, def)))
      }
      if (c.tokens?.length) {
        await tx.insert(t.designTokens).values(c.tokens.map((token) => tokenRow(c.id, token)))
      }

      if (c.references?.length) {
        await tx.insert(t.memoryReferences).values(
          c.references.map((ref) => ({
            id: ref.id,
            canvasId: c.id,
            frameId: ref.frameId,
            title: ref.title,
            html: ref.html,
            width: ref.width,
            height: ref.height,
            pinnedBy: ref.pinnedBy,
            pinnedAt: ref.pinnedAt,
          })),
        )
      }

      const refs = c.frames.flatMap((frame) =>
        [...extractAssetIds(frame.html)].map((assetId) => ({ assetId, frameId: frame.id })),
      )
      if (refs.length) await tx.insert(t.assetRefs).values(refs)
    })
  if (writesSealed()) throw new Error('canvas write refused while draining: canvases')
  await waitedFor(c.id, copy, copy, writeSlot('canvases', c.id))
}

/** Undo `saveCanvasCopy` when the account it was copied for was deleted meanwhile. */
export async function forgetCanvasCopy(canvasId: string): Promise<void> {
  const drop = () =>
    db.transaction(async (tx) => {
      const frames = tx.select({ id: t.frames.id }).from(t.frames).where(eq(t.frames.canvasId, canvasId))
      await tx.delete(t.assetRefs).where(inArray(t.assetRefs.frameId, frames))
      await tx.delete(t.frames).where(eq(t.frames.canvasId, canvasId))
      await tx.delete(t.guidelines).where(eq(t.guidelines.canvasId, canvasId))
      await tx.delete(t.canvasSkills).where(eq(t.canvasSkills.canvasId, canvasId))
      await tx.delete(t.compositions).where(eq(t.compositions.canvasId, canvasId))
      await tx.delete(t.components).where(eq(t.components.canvasId, canvasId))
      await tx.delete(t.designTokens).where(eq(t.designTokens.canvasId, canvasId))
      await tx.delete(t.memoryReferences).where(eq(t.memoryReferences.canvasId, canvasId))
      await tx.delete(t.canvases).where(eq(t.canvases.id, canvasId))
    })
  if (writesSealed()) throw new Error('canvas write refused while draining: canvases')
  await waitedFor(canvasId, drop, drop, writeSlot('canvases', canvasId))
}

export function saveMember(canvasId: string, userId: string, addedBy: string, addedAt: number) {
  canvasChanged(canvasId)
  save(
    canvasId,
    db.insert(t.canvasMembers).values({ canvasId, userId, addedBy, addedAt }).onConflictDoNothing(),
    undefined,
    writeSlot('canvas_members', canvasId, userId),
  )
}

export function deleteMember(canvasId: string, userId: string) {
  canvasChanged(canvasId)
  save(
    canvasId,
    db.delete(t.canvasMembers).where(and(eq(t.canvasMembers.canvasId, canvasId), eq(t.canvasMembers.userId, userId))),
    undefined,
    writeSlot('canvas_members', canvasId, userId),
  )
}

/* Single-shot writes (one save per explicit edit) — no debounce needed. */
function componentRow(canvasId: string, def: ComponentDef) {
  return {
    canvasId,
    id: def.id,
    name: def.name,
    description: def.description,
    template: def.template,
    css: def.css,
    rawCss: def.rawCss,
    head: def.head,
    props: def.props,
    slots: def.slots,
    rev: def.rev,
    mainFrameId: def.mainFrameId,
    code: def.code ?? null,
    source: def.source ?? null,
    history: def.history,
    createdAt: def.createdAt,
    updatedAt: def.updatedAt,
    updatedBy: def.updatedBy,
  }
}

export function saveComponent(canvasId: string, def: ComponentDef) {
  canvasChanged(canvasId)
  const row = componentRow(canvasId, def)
  const { canvasId: _canvasId, id: _id, createdAt: _createdAt, ...set } = row
  save(
    canvasId,
    db
      .insert(t.components)
      .values(row)
      .onConflictDoUpdate({ target: [t.components.canvasId, t.components.id], set }),
    undefined,
    writeSlot('components', canvasId, def.id),
  )
}

export function deleteComponent(canvasId: string, id: string) {
  canvasChanged(canvasId)
  save(
    canvasId,
    db.delete(t.components).where(and(eq(t.components.canvasId, canvasId), eq(t.components.id, id))),
    undefined,
    writeSlot('components', canvasId, id),
  )
}

export function saveGuideline(canvasId: string, doc: GuidelineDoc) {
  canvasChanged(canvasId)
  const row = {
    canvasId,
    name: doc.name,
    markdown: doc.markdown,
    title: doc.title ?? null,
    updatedAt: doc.updatedAt,
    updatedBy: doc.updatedBy,
    x: doc.x ?? null,
    y: doc.y ?? null,
  }
  save(
    canvasId,
    db
      .insert(t.guidelines)
      .values(row)
      .onConflictDoUpdate({
        target: [t.guidelines.canvasId, t.guidelines.name],
        set: {
          markdown: row.markdown,
          title: row.title,
          updatedAt: row.updatedAt,
          updatedBy: row.updatedBy,
          x: row.x,
          y: row.y,
        },
      }),
    undefined,
    writeSlot('guidelines', canvasId, doc.name),
  )
}

export function saveSkill(canvasId: string, skill: CanvasSkill) {
  const row = { canvasId, ...skill }
  save(
    canvasId,
    db
      .insert(t.canvasSkills)
      .values(row)
      .onConflictDoUpdate({
        target: [t.canvasSkills.canvasId, t.canvasSkills.name],
        set: {
          description: row.description,
          markdown: row.markdown,
          updatedAt: row.updatedAt,
          updatedBy: row.updatedBy,
        },
      }),
    undefined,
    writeSlot('canvas_skills', canvasId, skill.name),
  )
}

export function deleteSkill(canvasId: string, name: string) {
  save(
    canvasId,
    db.delete(t.canvasSkills).where(and(eq(t.canvasSkills.canvasId, canvasId), eq(t.canvasSkills.name, name))),
    undefined,
    writeSlot('canvas_skills', canvasId, name),
  )
}

/* ---- Motion Studio: compositions, versions, render jobs ---- */

function compositionRow(c: Composition) {
  return {
    id: c.id,
    canvasId: c.canvasId,
    pageId: c.pageId,
    duration: c.duration,
    fps: c.fps,
    width: c.width,
    height: c.height,
    posterTime: c.posterTime ?? null,
    tracks: c.tracks,
    direction: c.direction ?? null,
    motionBlur: c.motionBlur ?? null,
    revision: c.revision,
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
    updatedBy: c.updatedBy,
  }
}

export function saveComposition(c: Composition) {
  canvasChanged(c.canvasId)
  save(
    c.canvasId,
    db
      .insert(t.compositions)
      .values(compositionRow(c))
      .onConflictDoUpdate({
        target: [t.compositions.canvasId, t.compositions.pageId],
        set: {
          duration: c.duration,
          fps: c.fps,
          width: c.width,
          height: c.height,
          posterTime: c.posterTime ?? null,
          tracks: c.tracks,
          direction: c.direction ?? null,
          motionBlur: c.motionBlur ?? null,
          revision: c.revision,
          updatedAt: c.updatedAt,
          updatedBy: c.updatedBy,
        },
      }),
    undefined,
    writeSlot('compositions', c.canvasId, c.pageId),
  )
}

export function deleteComposition(canvasId: string, pageId: string) {
  canvasChanged(canvasId)
  const ofPage = and(eq(t.compositions.canvasId, canvasId), eq(t.compositions.pageId, pageId))
  /* versions and jobs go with the composition they belong to — one closure so
     a refused versions delete cannot leave an orphan once the row is gone */
  save(
    canvasId,
    async () => {
      await db
        .delete(t.compositionVersions)
        .where(
          inArray(
            t.compositionVersions.compositionId,
            db.select({ id: t.compositions.id }).from(t.compositions).where(ofPage),
          ),
        )
      await db.delete(t.compositions).where(ofPage)
    },
    'compositions',
    [writeSlot('composition_versions', canvasId, 'page', pageId), writeSlot('compositions', canvasId, pageId)],
  )
  save(
    canvasId,
    db.delete(t.renderJobs).where(and(eq(t.renderJobs.canvasId, canvasId), eq(t.renderJobs.pageId, pageId))),
    undefined,
    writeSlot('render_jobs', canvasId, 'page', pageId),
  )
  save(
    canvasId,
    db.delete(t.sceneMedia).where(and(eq(t.sceneMedia.canvasId, canvasId), eq(t.sceneMedia.pageId, pageId))),
    undefined,
    writeSlot('scene_media', canvasId, 'page', pageId),
  )
}

export function deleteCompositions(canvasId: string) {
  save(
    canvasId,
    db.delete(t.compositions).where(eq(t.compositions.canvasId, canvasId)),
    undefined,
    writeSlot('compositions', canvasId),
  )
  save(
    canvasId,
    db.delete(t.compositionVersions).where(eq(t.compositionVersions.canvasId, canvasId)),
    undefined,
    writeSlot('composition_versions', canvasId),
  )
  save(
    canvasId,
    db.delete(t.renderJobs).where(eq(t.renderJobs.canvasId, canvasId)),
    undefined,
    writeSlot('render_jobs', canvasId),
  )
  save(
    canvasId,
    db.delete(t.sceneMedia).where(eq(t.sceneMedia.canvasId, canvasId)),
    undefined,
    writeSlot('scene_media', canvasId),
  )
}

/* ---- scene_media: per-page media state (phase 3) ---- */

export function saveSceneMedia(m: SceneMedia & { canvasId: string; createdAt: number; updatedAt: number }) {
  save(
    m.canvasId,
    db
      .insert(t.sceneMedia)
      .values({
        id: m.id,
        canvasId: m.canvasId,
        pageId: m.pageId,
        assetId: m.assetId,
        kind: m.kind,
        trimIn: m.trimIn,
        trimOut: m.trimOut,
        cuts: m.cuts,
        beats: m.beats ?? null,
        transcript: m.transcript ?? null,
        generation: m.generation ?? null,
        createdAt: m.createdAt,
        updatedAt: m.updatedAt,
      })
      .onConflictDoUpdate({
        target: [t.sceneMedia.pageId, t.sceneMedia.assetId],
        set: {
          kind: m.kind,
          trimIn: m.trimIn,
          trimOut: m.trimOut,
          cuts: m.cuts,
          beats: m.beats ?? null,
          transcript: m.transcript ?? null,
          generation: m.generation ?? null,
          updatedAt: m.updatedAt,
        },
      }),
    undefined,
    writeSlot('scene_media', m.canvasId, 'page', m.pageId, 'row', m.id),
  )
}

type SceneMediaRow = SceneMedia & { canvasId: string; createdAt: number; updatedAt: number }

function mediaRow(r: typeof t.sceneMedia.$inferSelect): SceneMediaRow {
  return {
    id: r.id,
    canvasId: r.canvasId,
    pageId: r.pageId,
    assetId: r.assetId,
    kind: r.kind,
    trimIn: r.trimIn,
    trimOut: r.trimOut,
    cuts: r.cuts,
    beats: r.beats ?? undefined,
    transcript: r.transcript ?? undefined,
    generation: r.generation ?? undefined,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  }
}

export async function listSceneMedia(canvasId: string, pageId: string): Promise<SceneMediaRow[]> {
  await ordered(canvasId)
  const rows = await db
    .select()
    .from(t.sceneMedia)
    .where(and(eq(t.sceneMedia.canvasId, canvasId), eq(t.sceneMedia.pageId, pageId)))
  return rows.map(mediaRow)
}

export async function getSceneMedia(canvasId: string, mediaId: string): Promise<SceneMediaRow | undefined> {
  await ordered(canvasId)
  const rows = await db
    .select()
    .from(t.sceneMedia)
    .where(and(eq(t.sceneMedia.canvasId, canvasId), eq(t.sceneMedia.id, mediaId)))
  return rows[0] ? mediaRow(rows[0]) : undefined
}

export async function findSceneMediaByAsset(
  canvasId: string,
  pageId: string,
  assetId: string,
): Promise<SceneMediaRow | undefined> {
  await ordered(canvasId)
  const rows = await db
    .select()
    .from(t.sceneMedia)
    .where(and(eq(t.sceneMedia.canvasId, canvasId), eq(t.sceneMedia.pageId, pageId), eq(t.sceneMedia.assetId, assetId)))
  return rows[0] ? mediaRow(rows[0]) : undefined
}

export function deleteSceneMedia(canvasId: string, mediaId: string, pageId: string) {
  save(
    canvasId,
    db.delete(t.sceneMedia).where(and(eq(t.sceneMedia.canvasId, canvasId), eq(t.sceneMedia.id, mediaId))),
    undefined,
    writeSlot('scene_media', canvasId, 'page', pageId, 'row', mediaId),
  )
}

/** a composition keeps its last 20 states (spec's undo budget) */
export const MAX_COMPOSITION_VERSIONS = 20

export function saveCompositionVersion(v: {
  id: string
  compositionId: string
  canvasId: string
  state: Composition
  savedAt: number
  savedBy: string
  savedByKind?: string
  runId?: string
}) {
  const write = async () => {
    await db
      .insert(t.compositionVersions)
      .values({
        id: v.id,
        compositionId: v.compositionId,
        canvasId: v.canvasId,
        state: v.state,
        savedAt: v.savedAt,
        savedBy: v.savedBy,
        savedByKind: v.savedByKind ?? null,
        runId: v.runId ?? null,
      })
      .onConflictDoNothing()
    const excess = await db
      .select({ id: t.compositionVersions.id })
      .from(t.compositionVersions)
      .where(eq(t.compositionVersions.compositionId, v.compositionId))
      .orderBy(desc(t.compositionVersions.savedAt))
      .offset(MAX_COMPOSITION_VERSIONS)
    if (excess.length) {
      await db.delete(t.compositionVersions).where(
        inArray(
          t.compositionVersions.id,
          excess.map((e) => e.id),
        ),
      )
    }
  }
  save(
    v.canvasId,
    write,
    'composition_versions',
    writeSlot('composition_versions', v.canvasId, 'page', v.state.pageId, 'row', v.id),
  )
}

/** The stored states of a composition, newest first (the undo history the
 *  scene versions list shows; state included so a restore needs no second
 *  read). */
export async function listCompositionVersions(
  canvasId: string,
  compositionId: string,
): Promise<{ id: string; state: Composition; savedAt: number; savedBy: string; savedByKind: string | null }[]> {
  await ordered(canvasId)
  return db
    .select({
      id: t.compositionVersions.id,
      state: t.compositionVersions.state,
      savedAt: t.compositionVersions.savedAt,
      savedBy: t.compositionVersions.savedBy,
      savedByKind: t.compositionVersions.savedByKind,
    })
    .from(t.compositionVersions)
    .where(and(eq(t.compositionVersions.canvasId, canvasId), eq(t.compositionVersions.compositionId, compositionId)))
    .orderBy(desc(t.compositionVersions.savedAt))
    .limit(MAX_COMPOSITION_VERSIONS)
}

export async function getCompositionVersion(
  canvasId: string,
  versionId: string,
): Promise<{ id: string; compositionId: string; state: Composition } | undefined> {
  await ordered(canvasId)
  const rows = await db
    .select({
      id: t.compositionVersions.id,
      compositionId: t.compositionVersions.compositionId,
      state: t.compositionVersions.state,
    })
    .from(t.compositionVersions)
    .where(and(eq(t.compositionVersions.canvasId, canvasId), eq(t.compositionVersions.id, versionId)))
    .limit(1)
  return rows[0]
}

/** the render-job row the public RenderJob maps to and back */
function jobRow(j: RenderJob) {
  return {
    id: j.id,
    canvasId: j.canvasId,
    pageId: j.pageId,
    compositionId: j.compositionId,
    format: j.format,
    target: j.target,
    engine: j.engine ?? null,
    width: j.width,
    height: j.height,
    fps: j.fps,
    rangeStart: j.range.start,
    rangeEnd: j.range.end,
    status: j.status,
    progress: j.progress,
    outputAssetId: j.outputAssetId ?? null,
    error: j.error ?? null,
    claimedBy: j.claimedBy ?? null,
    claimedAt: j.claimedAt ?? null,
    createdBy: j.createdBy,
    createdByName: j.createdByName,
    createdAt: j.createdAt,
    updatedAt: j.updatedAt,
    finishedAt: j.finishedAt ?? null,
  }
}

export function saveRenderJob(j: RenderJob) {
  const row = jobRow(j)
  save(
    j.canvasId,
    db.insert(t.renderJobs).values(row).onConflictDoUpdate({ target: t.renderJobs.id, set: row }),
    undefined,
    writeSlot('render_jobs', j.canvasId, 'page', j.pageId, 'row', j.id),
  )
}

export function deleteRenderJob(canvasId: string, pageId: string, id: string) {
  save(
    canvasId,
    db.delete(t.renderJobs).where(eq(t.renderJobs.id, id)),
    undefined,
    writeSlot('render_jobs', canvasId, 'page', pageId, 'row', id),
  )
}

export function deleteGuideline(canvasId: string, name: string) {
  save(
    canvasId,
    db.delete(t.guidelines).where(and(eq(t.guidelines.canvasId, canvasId), eq(t.guidelines.name, name))),
    undefined,
    writeSlot('guidelines', canvasId, name),
  )
}

function tokenRow(canvasId: string, token: DesignToken) {
  return {
    canvasId,
    name: token.name,
    type: token.type,
    value: token.value,
    themes: token.themes && Object.keys(token.themes).length ? token.themes : null,
    description: token.description ?? null,
    order: token.order,
    updatedAt: token.updatedAt,
    updatedBy: token.updatedBy,
  }
}

export function saveToken(canvasId: string, token: DesignToken) {
  const row = tokenRow(canvasId, token)
  save(
    canvasId,
    db
      .insert(t.designTokens)
      .values(row)
      .onConflictDoUpdate({
        target: [t.designTokens.canvasId, t.designTokens.name],
        set: {
          type: row.type,
          value: row.value,
          themes: row.themes,
          description: row.description,
          order: row.order,
          updatedAt: row.updatedAt,
          updatedBy: row.updatedBy,
        },
      }),
    undefined,
    writeSlot('design_tokens', canvasId, token.name),
  )
}

export function deleteToken(canvasId: string, name: string) {
  save(
    canvasId,
    db.delete(t.designTokens).where(and(eq(t.designTokens.canvasId, canvasId), eq(t.designTokens.name, name))),
    undefined,
    writeSlot('design_tokens', canvasId, name),
  )
}

/* Append-only doc history: a snapshot per save, '' marks a deletion. */
const MAX_GUIDELINE_VERSIONS = 50

export function saveGuidelineVersion(canvasId: string, name: string, markdown: string, by: string, at: number) {
  const row = { id: nanoid(10), canvasId, name, markdown, savedAt: at, savedBy: by }
  save(
    canvasId,
    () => appendGuidelineVersion(row),
    'guideline_versions',
    writeSlot('guideline_versions', canvasId, row.id),
  )
}

async function appendGuidelineVersion(row: typeof t.guidelineVersions.$inferInsert) {
  const { canvasId, name } = row
  await db.insert(t.guidelineVersions).values(row).onConflictDoNothing()
  const excess = await db
    .select({ id: t.guidelineVersions.id })
    .from(t.guidelineVersions)
    .where(and(eq(t.guidelineVersions.canvasId, canvasId), eq(t.guidelineVersions.name, name)))
    .orderBy(desc(t.guidelineVersions.savedAt))
    .offset(MAX_GUIDELINE_VERSIONS)
  if (excess.length) {
    await db.delete(t.guidelineVersions).where(
      inArray(
        t.guidelineVersions.id,
        excess.map((e) => e.id),
      ),
    )
  }
}

/** Newest first. Cold path — read straight from the database on demand. */
export async function listGuidelineVersions(canvasId: string, name: string) {
  await ordered(canvasId)
  return db
    .select()
    .from(t.guidelineVersions)
    .where(and(eq(t.guidelineVersions.canvasId, canvasId), eq(t.guidelineVersions.name, name)))
    .orderBy(desc(t.guidelineVersions.savedAt))
}

/* Design memory: single-shot writes, like guidelines. */
export function saveReference(canvasId: string, ref: MemoryReference) {
  canvasChanged(canvasId)
  save(
    canvasId,
    db
      .insert(t.memoryReferences)
      .values({
        id: ref.id,
        canvasId,
        frameId: ref.frameId,
        title: ref.title,
        html: ref.html,
        width: ref.width,
        height: ref.height,
        pinnedBy: ref.pinnedBy,
        pinnedAt: ref.pinnedAt,
      })
      .onConflictDoNothing(),
    undefined,
    writeSlot('memory_references', canvasId, ref.id),
  )
}

export function deleteReference(canvasId: string, id: string) {
  save(
    canvasId,
    db.delete(t.memoryReferences).where(eq(t.memoryReferences.id, id)),
    undefined,
    writeSlot('memory_references', canvasId, id),
  )
}

export function saveDecision(canvasId: string, d: DesignDecision) {
  const row = {
    id: d.id,
    canvasId,
    text: d.text,
    summary: d.summary ?? null,
    source: d.source,
    frameId: d.frameId ?? null,
    fromName: d.from,
    agentName: d.agentName ?? null,
    at: d.at,
    distilledAt: d.distilledAt ?? null,
  }
  save(
    canvasId,
    db
      .insert(t.decisions)
      .values(row)
      .onConflictDoUpdate({ target: t.decisions.id, set: { summary: row.summary, distilledAt: row.distilledAt } }),
    undefined,
    writeSlot('decisions', canvasId, d.id),
  )
}

export function saveProposal(canvasId: string, p: MemoryProposal) {
  const row = {
    id: p.id,
    canvasId,
    guideName: p.guideName,
    guideTitle: p.guideTitle ?? null,
    rule: p.rule,
    rationale: p.rationale,
    basedOn: p.basedOn.join(','),
    at: p.at,
    status: p.status,
    resolvedBy: p.resolvedBy ?? null,
    resolvedAt: p.resolvedAt ?? null,
  }
  save(
    canvasId,
    db
      .insert(t.memoryProposals)
      .values(row)
      .onConflictDoUpdate({
        target: t.memoryProposals.id,
        set: { status: row.status, resolvedBy: row.resolvedBy, resolvedAt: row.resolvedAt },
      }),
    undefined,
    writeSlot('memory_proposals', canvasId, p.id),
  )
}

/* Streaming appends update a frame's html on every chunk — debounce per frame
   so the DB sees one row write per burst, not one per keystroke of the reveal. */
const frameTimers = new Map<string, NodeJS.Timeout>()
const FRAME_DEBOUNCE_MS = 400

/** Persist a duplicated page as one unit: the canvas's new page list and
 * every copied frame land together or not at all, so a copy is never half
 * there after a crash. Like saveCanvasCopy, success means durable. */
export async function savePageCopy(c: Canvas, frames: Frame[], compositions: Composition[] = []): Promise<void> {
  const columns = canvasColumns(c)
  const saveColumns = (to: Pick<typeof db, 'update'>) =>
    to.update(t.canvases).set(columns).where(eq(t.canvases.id, c.id)).execute()
  const copy = () =>
    db.transaction(async (tx) => {
      await saveColumns(tx)
      if (compositions.length) {
        await tx.insert(t.compositions).values(compositions.map((comp) => compositionRow(comp)))
      }
      if (!frames.length) return
      await tx.insert(t.frames).values(
        frames.map((frame) => ({
          id: frame.id,
          canvasId: frame.canvasId,
          pageId: frame.pageId ?? null,
          name: frame.name,
          x: frame.x,
          y: frame.y,
          width: frame.width,
          height: frame.height,
          html: frame.html,
          createdAt: frame.createdAt,
          updatedAt: frame.updatedAt,
          updatedBy: frame.updatedBy,
          demo: frame.demo ?? null,
          hidden: frame.hidden ?? null,
          locked: frame.locked ?? null,
          z: frame.z ?? null,
          rotation: frame.rotation ?? null,
        })),
      )
      const refs = frames.flatMap((frame) =>
        [...extractAssetIds(frame.html)].map((assetId) => ({ assetId, frameId: frame.id })),
      )
      if (refs.length) await tx.insert(t.assetRefs).values(refs)
    })
  const redo = () => saveColumns(db)
  if (writesSealed()) throw new Error('canvas write refused while draining: canvases')
  await waitedFor(c.id, copy, redo, writeSlot('canvases', c.id))
}

/** Write the frame now and resolve once it is on disk, for a caller that
 *  must write something naming the frame's content afterwards. */
/* Frames whose latest state is not yet in the database, by write
   generation: marked on every save, cleared only once a write that started
   at the latest generation succeeds. A frame stays dirty through its
   debounce, its write in flight and a failed write, and a dirty frame keeps
   its canvas loaded (store.evictIdle) — dropping it would lose the only
   copy, or reload the stored row over a newer one still being written. */
const dirtyFrames = new Map<string, number>()

/** writes of a frame on their way to the database, counted */
const writesInFlight = new Map<string, number>()

function markDirty(frameId: string) {
  dirtyFrames.set(frameId, (dirtyFrames.get(frameId) ?? 0) + 1)
}

const frameWriteKeys = (f: Frame) => [writeSlot('frames', f.canvasId, f.id), writeSlot('asset_refs', f.canvasId, f.id)]

export async function saveFrameNow(f: Frame): Promise<void> {
  const slot = frameWriteKeys(f)
  if (writesSealed()) {
    markDirty(f.id)
    throw blockWrite('frames', () => writeFrame(f), slot)
  }
  canvasChanged(f.canvasId)
  markDirty(f.id)
  const existing = frameTimers.get(f.id)
  if (existing) clearTimeout(existing)
  frameTimers.delete(f.id)
  const generation = dirtyFrames.get(f.id) ?? 0
  await tracked(
    writeFrame(f, generation),
    () => replayFrameWrite(f),
    slot,
    f.canvasId,
    () => {
      if (dirtyFrames.get(f.id) === generation) dirtyFrames.delete(f.id)
    },
  )
}

export function saveFrame(f: Frame, immediate = false) {
  const slot = frameWriteKeys(f)
  if (writesSealed()) {
    markDirty(f.id)
    const pending = frameTimers.get(f.id)
    if (pending) clearTimeout(pending)
    frameTimers.delete(f.id)
    blockWrite('frames', () => writeFrame(f), slot)
    return
  }
  canvasChanged(f.canvasId)
  markDirty(f.id)
  const existing = frameTimers.get(f.id)
  if (existing) clearTimeout(existing)
  if (immediate) {
    frameTimers.delete(f.id)
    const generation = dirtyFrames.get(f.id) ?? 0
    swallow(
      writeFrame(f, generation),
      () => replayFrameWrite(f),
      slot,
      f.canvasId,
      () => {
        if (dirtyFrames.get(f.id) === generation) dirtyFrames.delete(f.id)
      },
    )
    return
  }
  frameTimers.set(
    f.id,
    setTimeout(() => {
      frameTimers.delete(f.id)
      /* f is mutated in place by the store, so the ref holds the latest state */
      const generation = dirtyFrames.get(f.id) ?? 0
      swallow(
        writeFrame(f, generation),
        () => replayFrameWrite(f),
        slot,
        f.canvasId,
        () => {
          if (dirtyFrames.get(f.id) === generation) dirtyFrames.delete(f.id)
        },
      )
    }, FRAME_DEBOUNCE_MS),
  )
}

function frameWriteTask(f: Frame, generation = dirtyFrames.get(f.id)): () => Promise<void> {
  const html = f.html
  const row = {
    id: f.id,
    canvasId: f.canvasId,
    pageId: f.pageId ?? null,
    name: f.name,
    x: f.x,
    y: f.y,
    width: f.width,
    height: f.height,
    html,
    createdAt: f.createdAt,
    updatedAt: f.updatedAt,
    updatedBy: f.updatedBy,
    demo: f.demo ?? null,
    hidden: f.hidden ?? null,
    locked: f.locked ?? null,
    z: f.z ?? null,
    rotation: f.rotation ?? null,
    approval: f.approval ?? null,
    lint: f.lint ?? null,
    checks: f.checks ?? null,
  }
  const { id, createdAt: _createdAt, ...set } = row
  return async () => {
    await db.insert(t.frames).values(row).onConflictDoUpdate({ target: t.frames.id, set })
    /* a save made while this one was in flight keeps the frame dirty */
    if (dirtyFrames.get(f.id) === generation) dirtyFrames.delete(f.id)
    await syncAssetRefs(id, html)
  }
}

function finishFrameWrite(f: Frame): void {
  const left = (writesInFlight.get(f.id) ?? 1) - 1
  if (left > 0) writesInFlight.set(f.id, left)
  else writesInFlight.delete(f.id)
}

async function writeFrame(f: Frame, generation = dirtyFrames.get(f.id)): Promise<void> {
  const task = frameWriteTask(f, generation)
  writesInFlight.set(f.id, (writesInFlight.get(f.id) ?? 0) + 1)
  try {
    await inOrder(f.canvasId, task)
  } finally {
    finishFrameWrite(f)
  }
}

/** Raw replay of a frame write: writeLog already runs it inside inOrder. */
async function replayFrameWrite(f: Frame): Promise<void> {
  const task = frameWriteTask(f)
  writesInFlight.set(f.id, (writesInFlight.get(f.id) ?? 0) + 1)
  try {
    await task()
  } finally {
    finishFrameWrite(f)
  }
}

/** A frame whose latest state is not yet stored: waiting on its debounce,
 *  its write in flight, or its write failed. Its canvas must stay loaded. */
export function frameWritePending(frameId: string): boolean {
  return dirtyFrames.has(frameId)
}

/** Write again a dirty frame with nothing scheduled or in flight: one whose
 *  write failed. The idle sweep calls this for the frames that keep their
 *  canvas from being dropped. */
export function retryFrameWrite(f: Frame) {
  if (dirtyFrames.has(f.id) && !frameTimers.has(f.id) && !writesInFlight.has(f.id)) saveFrame(f)
}

/** Move a frame to another page without touching its html, for a frame
 *  whose canvas is not loaded (store.init's repair of an orphaned frame). */
export function saveFramePage(canvasId: string, frameId: string, pageId: string) {
  save(
    canvasId,
    db.update(t.frames).set({ pageId }).where(eq(t.frames.id, frameId)),
    undefined,
    writeSlot('frames', canvasId, frameId, 'page'),
  )
}

/** The html of every frame on a canvas, for store.load. */
export function loadFrameHtml(canvasId: string): Promise<{ id: string; html: string }[]> {
  return db.select({ id: t.frames.id, html: t.frames.html }).from(t.frames).where(eq(t.frames.canvasId, canvasId))
}

/** One frame's html, for a render of a frame whose canvas is not loaded. */
export async function loadOneFrameHtml(frameId: string): Promise<string | undefined> {
  const [row] = await db.select({ html: t.frames.html }).from(t.frames).where(eq(t.frames.id, frameId))
  return row?.html
}

const frameMetaColumns = {
  id: t.frames.id,
  canvasId: t.frames.canvasId,
  pageId: t.frames.pageId,
  name: t.frames.name,
  x: t.frames.x,
  y: t.frames.y,
  width: t.frames.width,
  height: t.frames.height,
  createdAt: t.frames.createdAt,
  updatedAt: t.frames.updatedAt,
  updatedBy: t.frames.updatedBy,
  demo: t.frames.demo,
  hidden: t.frames.hidden,
  locked: t.frames.locked,
  z: t.frames.z,
  rotation: t.frames.rotation,
  approval: t.frames.approval,
  lint: t.frames.lint,
  checks: t.frames.checks,
}

/* Frame design history: one row per burst boundary (see actions.ts), newest
   kept to MAX_FRAME_VERSIONS per frame. Appends are fire-and-forget like every
   other write; reads happen only when someone opens the history. */
const MAX_FRAME_VERSIONS = 50

/* A version write reads the newest row before it inserts, so a frame's
   deletion must queue behind its pending writes (and they behind each
   other), or a late insert could put back history the delete just removed.
   One queue per frame; deleteCanvas waits for every frame of the canvas. */
const versionWrites = new Map<string, { canvasId: string; queued: Promise<unknown> }>()

function queueVersionWrite(frameId: string, canvasId: string, work: () => Promise<unknown>, slot?: string) {
  if (writesSealed()) {
    blockWrite('frame_versions', work, slot)
    return
  }
  const previous = versionWrites.get(frameId)?.queued ?? Promise.resolve()
  const queued = previous.then(work, work)
  versionWrites.set(frameId, { canvasId, queued })
  swallow(
    queued.finally(() => versionWrites.get(frameId)?.queued === queued && versionWrites.delete(frameId)),
    work,
    slot,
  )
}

/** `always` files it even when the newest version holds the same state: its id
 *  is written elsewhere (a run's "before", server/runFrames.ts). */
export function saveFrameVersion(version: FrameVersion, { always = false }: { always?: boolean } = {}) {
  queueVersionWrite(
    version.frameId,
    version.canvasId,
    () => appendFrameVersion(version, always),
    writeSlot('frame_versions', version.canvasId, version.frameId, version.id),
  )
}

/** Settles once every queued version write the filter picks has landed. */
function pendingVersionWrites(pick: (frameId: string, canvasId: string) => boolean) {
  const queued = [...versionWrites].filter(([frameId, e]) => pick(frameId, e.canvasId)).map(([, e]) => e.queued)
  return Promise.allSettled(queued)
}

async function appendFrameVersion(version: FrameVersion, always: boolean) {
  /* a burst that ended where it began (an edit typed and reverted) would
     snapshot the same state twice — the newest row already holds it. Size
     counts: the same document at another frame size is a state of its own */
  const [latest] = await db
    .select({
      html: t.frameVersions.html,
      width: t.frameVersions.width,
      height: t.frameVersions.height,
      runId: t.frameVersions.runId,
    })
    .from(t.frameVersions)
    .where(eq(t.frameVersions.frameId, version.frameId))
    .orderBy(desc(t.frameVersions.savedAt))
    .limit(1)
  /* a run's first write still files its row: it is that run's "before" */
  if (
    !always &&
    latest &&
    latest.html === version.html &&
    latest.width === version.width &&
    latest.height === version.height &&
    (latest.runId ?? undefined) === version.runId
  )
    return
  await db
    .insert(t.frameVersions)
    .values({
      id: version.id,
      frameId: version.frameId,
      canvasId: version.canvasId,
      html: version.html,
      width: version.width,
      height: version.height,
      savedAt: version.savedAt,
      savedBy: version.savedBy,
      savedByKind: version.savedByKind ?? null,
      runId: version.runId ?? null,
    })
    .onConflictDoNothing()
  const excess = await db
    .select({ id: t.frameVersions.id })
    .from(t.frameVersions)
    .where(eq(t.frameVersions.frameId, version.frameId))
    .orderBy(desc(t.frameVersions.savedAt))
    .offset(MAX_FRAME_VERSIONS)
  if (!excess.length) return
  /* what a review still to decide would put back outlives the cap */
  const waiting = await db
    .select({ id: t.runFrames.beforeVersionId })
    .from(t.runFrames)
    .where(and(eq(t.runFrames.frameId, version.frameId), eq(t.runFrames.decision, 'pending')))
  const kept = new Set(waiting.map((row) => row.id))
  const pruned = excess.filter((row) => !kept.has(row.id)).map((row) => row.id)
  if (pruned.length) await db.delete(t.frameVersions).where(inArray(t.frameVersions.id, pruned))
}

function frameVersionKind(kind: string | null): ActorKind | undefined {
  return kind === 'user' || kind === 'agent' ? kind : undefined
}

/** Newest first, without the HTML — the list stays light however large the
 *  designs are; `getFrameVersion` fetches one in full. */
export async function listFrameVersions(frameId: string): Promise<FrameVersionInfo[]> {
  /* a replace files its version behind the response; the list that follows
     it must show it */
  await pendingVersionWrites((id) => id === frameId)
  const rows = await db
    .select({
      id: t.frameVersions.id,
      frameId: t.frameVersions.frameId,
      canvasId: t.frameVersions.canvasId,
      width: t.frameVersions.width,
      height: t.frameVersions.height,
      savedAt: t.frameVersions.savedAt,
      savedBy: t.frameVersions.savedBy,
      savedByKind: t.frameVersions.savedByKind,
      runId: t.frameVersions.runId,
      htmlBytes: sql<number>`length(${t.frameVersions.html})`,
    })
    .from(t.frameVersions)
    .where(eq(t.frameVersions.frameId, frameId))
    .orderBy(desc(t.frameVersions.savedAt), t.frameVersions.id)
  return rows.map((row) => ({
    id: row.id,
    frameId: row.frameId,
    canvasId: row.canvasId,
    width: row.width,
    height: row.height,
    savedAt: row.savedAt,
    savedBy: row.savedBy,
    savedByKind: frameVersionKind(row.savedByKind),
    htmlBytes: Number(row.htmlBytes),
    ...(row.runId ? { runId: row.runId } : {}),
  }))
}

/** The frames a run's writes filed versions of (run replay). */
export async function listRunFrameIds(runId: string): Promise<{ frameId: string; canvasId: string }[]> {
  await pendingVersionWrites(() => true)
  return db
    .selectDistinct({ frameId: t.frameVersions.frameId, canvasId: t.frameVersions.canvasId })
    .from(t.frameVersions)
    .where(eq(t.frameVersions.runId, runId))
}

/** A run's activity lines, oldest first, with the canvas each was on. */
export async function listRunActivity(
  canvasId: string,
  runId: string,
): Promise<(ActivityItem & { canvasId: string })[]> {
  await ordered(canvasId)
  const rows = await db.select().from(t.activity).where(eq(t.activity.runId, runId)).orderBy(t.activity.at)
  return rows.map((row) => ({
    id: row.id,
    canvasId: row.canvasId,
    actorName: row.actorName,
    actorKind: row.actorKind as ActivityItem['actorKind'],
    actorColor: row.actorColor,
    message: row.message,
    ...(row.frameId ? { frameId: row.frameId } : {}),
    at: row.at,
    runId,
  }))
}

/** The resident runs that logged activity on a frame, newest first. */
export async function listFrameRunIds(canvasId: string, frameId: string): Promise<string[]> {
  await ordered(canvasId)
  const rows = await db
    .select({ runId: t.activity.runId })
    .from(t.activity)
    .where(and(eq(t.activity.frameId, frameId), isNotNull(t.activity.runId)))
    .orderBy(desc(t.activity.at))
  return [...new Set(rows.flatMap((r) => (r.runId ? [r.runId] : [])))]
}

/** One version in full; undefined when the id is unknown OR belongs to
 *  another frame, so a caller can never read across frames by id alone. */
export async function getFrameVersion(frameId: string, versionId: string): Promise<FrameVersion | undefined> {
  await pendingVersionWrites((id) => id === frameId)
  const [row] = await db
    .select()
    .from(t.frameVersions)
    .where(and(eq(t.frameVersions.id, versionId), eq(t.frameVersions.frameId, frameId)))
    .limit(1)
  if (!row) return undefined
  return {
    id: row.id,
    frameId: row.frameId,
    canvasId: row.canvasId,
    width: row.width,
    height: row.height,
    savedAt: row.savedAt,
    savedBy: row.savedBy,
    savedByKind: frameVersionKind(row.savedByKind),
    htmlBytes: row.html.length,
    html: row.html,
    ...(row.runId ? { runId: row.runId } : {}),
  }
}

/* asset_refs is a projection of frame HTML: recompute this frame's full ref
   set on every durable write (never increment/decrement — nothing to drift).
   Boot reconciles the whole table, so a lost write here self-heals. */
async function syncAssetRefs(frameId: string, html: string) {
  const ids = [...extractAssetIds(html)]
  await db.delete(t.assetRefs).where(eq(t.assetRefs.frameId, frameId))
  if (ids.length) {
    await db
      .insert(t.assetRefs)
      .values(ids.map((assetId) => ({ assetId, frameId })))
      .onConflictDoNothing()
  }
}

export function deleteCanvas(canvasId: string) {
  canvasChanged(canvasId)
  /* refs must go before the frames rows the subquery reads */
  save(
    canvasId,
    async () => {
      const frames = db.select({ id: t.frames.id }).from(t.frames).where(eq(t.frames.canvasId, canvasId))
      await db.delete(t.assetRefs).where(inArray(t.assetRefs.frameId, frames))
      await db.delete(t.frames).where(eq(t.frames.canvasId, canvasId))
    },
    'frames',
    [writeSlot('frames', canvasId), writeSlot('asset_refs', canvasId)],
  )
  save(canvasId, db.delete(t.tasks).where(eq(t.tasks.canvasId, canvasId)), undefined, writeSlot('tasks', canvasId))
  save(
    canvasId,
    db.delete(t.feedback).where(eq(t.feedback.canvasId, canvasId)),
    undefined,
    writeSlot('feedback', canvasId),
  )
  save(
    canvasId,
    db.delete(t.comments).where(eq(t.comments.canvasId, canvasId)),
    undefined,
    writeSlot('comments', canvasId),
  )
  save(
    canvasId,
    db.delete(t.reviews).where(eq(t.reviews.canvasId, canvasId)),
    undefined,
    writeSlot('reviews', canvasId),
  )
  save(
    canvasId,
    db.delete(t.activity).where(eq(t.activity.canvasId, canvasId)),
    undefined,
    writeSlot('activity', canvasId),
  )
  save(
    canvasId,
    db.delete(t.guidelines).where(eq(t.guidelines.canvasId, canvasId)),
    undefined,
    writeSlot('guidelines', canvasId),
  )
  save(
    canvasId,
    db.delete(t.canvasSkills).where(eq(t.canvasSkills.canvasId, canvasId)),
    undefined,
    writeSlot('canvas_skills', canvasId),
  )
  void deleteLibrary(canvasId)
  save(
    canvasId,
    db.delete(t.components).where(eq(t.components.canvasId, canvasId)),
    undefined,
    writeSlot('components', canvasId),
  )
  save(
    canvasId,
    db.delete(t.guidelineVersions).where(eq(t.guidelineVersions.canvasId, canvasId)),
    undefined,
    writeSlot('guideline_versions', canvasId),
  )
  save(
    canvasId,
    db.delete(t.designTokens).where(eq(t.designTokens.canvasId, canvasId)),
    undefined,
    writeSlot('design_tokens', canvasId),
  )
  save(
    canvasId,
    async () => {
      await pendingVersionWrites((_, c) => c === canvasId)
      await db.delete(t.frameVersions).where(eq(t.frameVersions.canvasId, canvasId))
    },
    'frame_versions',
    writeSlot('frame_versions', canvasId),
  )
  save(
    canvasId,
    db.delete(t.memoryReferences).where(eq(t.memoryReferences.canvasId, canvasId)),
    undefined,
    writeSlot('memory_references', canvasId),
  )
  deleteCompositions(canvasId)
  save(
    canvasId,
    db.delete(t.decisions).where(eq(t.decisions.canvasId, canvasId)),
    undefined,
    writeSlot('decisions', canvasId),
  )
  save(
    canvasId,
    db.delete(t.memoryProposals).where(eq(t.memoryProposals.canvasId, canvasId)),
    undefined,
    writeSlot('memory_proposals', canvasId),
  )
  save(
    canvasId,
    db.delete(t.agentRuns).where(eq(t.agentRuns.canvasId, canvasId)),
    undefined,
    writeSlot('agent_runs', canvasId),
  )
  /* runs and their events (server/runs.ts) hold the model's words: they go
     with the canvas in one closure, the events before the runs the subquery
     reads, so a refused events delete cannot orphan them after the run is gone */
  save(
    canvasId,
    async () => {
      await db
        .delete(t.runEvents)
        .where(
          inArray(t.runEvents.runId, db.select({ id: t.runs.id }).from(t.runs).where(eq(t.runs.canvasId, canvasId))),
        )
      await db.delete(t.runs).where(eq(t.runs.canvasId, canvasId))
    },
    'runs',
    [writeSlot('run_events', canvasId), writeSlot('runs', canvasId)],
  )
  save(
    canvasId,
    db.delete(t.runFrames).where(eq(t.runFrames.canvasId, canvasId)),
    undefined,
    writeSlot('run_frames', canvasId),
  )
  save(
    canvasId,
    db.delete(t.modelDuels).where(eq(t.modelDuels.canvasId, canvasId)),
    undefined,
    writeSlot('model_duels', canvasId),
  )
  save(
    canvasId,
    db.delete(t.canvasMembers).where(eq(t.canvasMembers.canvasId, canvasId)),
    undefined,
    writeSlot('canvas_members', canvasId),
  )
  /* dev tasks and their stored handoff packs go with the canvas */
  save(
    canvasId,
    db.delete(t.frameDevTasks).where(eq(t.frameDevTasks.canvasId, canvasId)),
    undefined,
    writeSlot('frame_dev_tasks', canvasId),
  )
  save(canvasId, () => forgetCanvasSecrets(canvasId), 'github_connections', writeSlot('secrets', canvasId))
  save(canvasId, db.delete(t.canvases).where(eq(t.canvases.id, canvasId)), undefined, writeSlot('canvases', canvasId))
}

type Writer = Pick<typeof db, 'delete' | 'select'>

/** Every row of a canvas, inside a transaction (account deletion). Same rows as
 *  `deleteCanvas`, which writes them one by one behind the live path. */
export async function deleteCanvasRows(tx: Writer, canvasId: string): Promise<void> {
  const frames = tx.select({ id: t.frames.id }).from(t.frames).where(eq(t.frames.canvasId, canvasId))
  await tx.delete(t.assetRefs).where(inArray(t.assetRefs.frameId, frames))
  await tx.delete(t.frames).where(eq(t.frames.canvasId, canvasId))
  await tx.delete(t.tasks).where(eq(t.tasks.canvasId, canvasId))
  await tx.delete(t.feedback).where(eq(t.feedback.canvasId, canvasId))
  await tx.delete(t.comments).where(eq(t.comments.canvasId, canvasId))
  await tx.delete(t.reviews).where(eq(t.reviews.canvasId, canvasId))
  await tx.delete(t.activity).where(eq(t.activity.canvasId, canvasId))
  await tx.delete(t.guidelines).where(eq(t.guidelines.canvasId, canvasId))
  await tx.delete(t.canvasSkills).where(eq(t.canvasSkills.canvasId, canvasId))
  await tx.delete(t.components).where(eq(t.components.canvasId, canvasId))
  await tx.delete(t.guidelineVersions).where(eq(t.guidelineVersions.canvasId, canvasId))
  await tx.delete(t.designTokens).where(eq(t.designTokens.canvasId, canvasId))
  await tx.delete(t.frameVersions).where(eq(t.frameVersions.canvasId, canvasId))
  await tx.delete(t.memoryReferences).where(eq(t.memoryReferences.canvasId, canvasId))
  await tx.delete(t.compositions).where(eq(t.compositions.canvasId, canvasId))
  await tx.delete(t.compositionVersions).where(eq(t.compositionVersions.canvasId, canvasId))
  await tx.delete(t.renderJobs).where(eq(t.renderJobs.canvasId, canvasId))
  await tx.delete(t.sceneMedia).where(eq(t.sceneMedia.canvasId, canvasId))
  await tx.delete(t.decisions).where(eq(t.decisions.canvasId, canvasId))
  await tx.delete(t.memoryProposals).where(eq(t.memoryProposals.canvasId, canvasId))
  await tx.delete(t.agentRuns).where(eq(t.agentRuns.canvasId, canvasId))
  const runs = tx.select({ id: t.runs.id }).from(t.runs).where(eq(t.runs.canvasId, canvasId))
  await tx.delete(t.runEvents).where(inArray(t.runEvents.runId, runs))
  await tx.delete(t.runs).where(eq(t.runs.canvasId, canvasId))
  await tx.delete(t.runFrames).where(eq(t.runFrames.canvasId, canvasId))
  await tx.delete(t.modelDuels).where(eq(t.modelDuels.canvasId, canvasId))
  await tx.delete(t.canvasMembers).where(eq(t.canvasMembers.canvasId, canvasId))
  await tx.delete(t.frameDevTasks).where(eq(t.frameDevTasks.canvasId, canvasId))
  await tx.delete(t.githubConnections).where(eq(t.githubConnections.canvasId, canvasId))
  await tx.delete(t.builtHooks).where(eq(t.builtHooks.canvasId, canvasId))
  const keys = tx.select({ id: t.syncKeys.id }).from(t.syncKeys).where(eq(t.syncKeys.canvasId, canvasId))
  await tx.delete(t.syncLinks).where(inArray(t.syncLinks.keyId, keys))
  await tx.delete(t.syncEdges).where(inArray(t.syncEdges.keyId, keys))
  await tx.delete(t.syncKeys).where(eq(t.syncKeys.canvasId, canvasId))
  await tx.delete(t.libraryItems).where(eq(t.libraryItems.canvasId, canvasId))
  await tx.delete(t.libraryItemMeta).where(eq(t.libraryItemMeta.canvasId, canvasId))
  await tx.delete(t.libraries).where(eq(t.libraries.canvasId, canvasId))
  await tx.delete(t.canvases).where(eq(t.canvases.id, canvasId))
}

/** What gives access to a canvas, or to a repository for it. */
export async function forgetCanvasSecrets(canvasId: string): Promise<void> {
  await db.delete(t.githubConnections).where(eq(t.githubConnections.canvasId, canvasId))
  await db.delete(t.builtHooks).where(eq(t.builtHooks.canvasId, canvasId))
  const keys = db.select({ id: t.syncKeys.id }).from(t.syncKeys).where(eq(t.syncKeys.canvasId, canvasId))
  await db.delete(t.syncLinks).where(inArray(t.syncLinks.keyId, keys))
  await db.delete(t.syncEdges).where(inArray(t.syncEdges.keyId, keys))
  await db.delete(t.syncKeys).where(eq(t.syncKeys.canvasId, canvasId))
}

export function deleteFrame(
  canvasId: string,
  frameId: string,
  { keepHistory = false }: { keepHistory?: boolean } = {},
) {
  dirtyFrames.delete(frameId)
  const timer = frameTimers.get(frameId)
  if (timer) {
    clearTimeout(timer)
    frameTimers.delete(frameId)
  }
  save(canvasId, db.delete(t.frames).where(eq(t.frames.id, frameId)), undefined, [
    writeSlot('frames', canvasId, frameId),
    writeSlot('asset_refs', canvasId, frameId),
  ])
  save(
    canvasId,
    db.delete(t.assetRefs).where(eq(t.assetRefs.frameId, frameId)),
    undefined,
    writeSlot('asset_refs', canvasId, frameId),
  )
  if (keepHistory) return
  queueVersionWrite(
    frameId,
    canvasId,
    () => db.delete(t.frameVersions).where(eq(t.frameVersions.frameId, frameId)),
    writeSlot('frame_versions', canvasId, frameId),
  )
}

/** The frame/element a prompt card was scoped to, or nothing when the row
 *  carries none or it no longer parses. */
function scopeField(scope: string | null): Pick<AgentTask, 'scope'> {
  if (!scope) return {}
  try {
    const parsed = JSON.parse(scope) as CardScope
    return typeof parsed?.frameId === 'string' ? { scope: parsed } : {}
  } catch {
    return {}
  }
}

/** The connection a card was sent to, or nothing when the row carries none
 *  or it no longer parses (the card then runs on the Settings default). */
function runnerField(runner: string | null): Pick<AgentTask, 'runner'> {
  if (!runner) return {}
  try {
    const parsed = parseRunnerPick(JSON.parse(runner))
    return parsed ? { runner: parsed } : {}
  } catch {
    return {}
  }
}

/** The library references a plan card carries, or nothing when the row has
 *  none or they no longer parse. */
function referencesField(references: string | null): Pick<AgentTask, 'references'> {
  if (!references) return {}
  try {
    const refs = cleanPlanReferences(JSON.parse(references))
    return refs.length ? { references: refs } : {}
  } catch {
    return {}
  }
}

/** A structured card's kind + payload, or nothing when the row is a prompt
 *  card or its payload no longer parses (the card then reads as a plain one). */
function repoCardFields(kind: string | null, payload: string | null): Pick<AgentTask, 'kind' | 'payload'> {
  if (!kind || !payload) return {}
  try {
    return { kind: kind as CardKind, payload: JSON.parse(payload) as RepoCardPayload | DriftCardPayload }
  } catch {
    return {}
  }
}

export function saveTask(canvasId: string, task: AgentTask) {
  const row = {
    id: task.id,
    canvasId,
    agentName: task.agentName,
    owner: task.owner ?? null,
    color: task.color,
    status: task.status,
    startedAt: task.startedAt,
    endedAt: task.endedAt ?? null,
    auto: task.auto ?? false,
    queuedBy: task.queuedBy ?? null,
    queuedByUserId: task.queuedByUserId ?? null,
    claimedAt: task.claimedAt ?? null,
    failedAt: task.failedAt ?? null,
    failureReason: task.failureReason ?? null,
    pipeline: task.pipeline?.join(',') ?? null,
    stage: task.stage ?? null,
    attachments: task.attachments?.join(',') ?? null,
    kind: task.kind ?? null,
    payload: task.payload ? JSON.stringify(task.payload) : null,
    scope: task.scope ? JSON.stringify(task.scope) : null,
    references: task.references?.length ? JSON.stringify(task.references) : null,
    frameIds: task.frameIds?.join(',') ?? null,
    runner: task.runner ? JSON.stringify(task.runner) : null,
    route: task.route?.to ?? null,
    routeAgent: task.route?.agent ?? null,
    heldTask: task.heldTask ?? null,
  }
  save(
    canvasId,
    db
      .insert(t.tasks)
      .values(row)
      .onConflictDoUpdate({
        target: t.tasks.id,
        set: {
          endedAt: row.endedAt,
          status: row.status,
          agentName: row.agentName,
          color: row.color,
          claimedAt: row.claimedAt,
          failedAt: row.failedAt,
          failureReason: row.failureReason,
          pipeline: row.pipeline,
          stage: row.stage,
          frameIds: row.frameIds,
          route: row.route,
          routeAgent: row.routeAgent,
          heldTask: row.heldTask,
        },
      }),
    undefined,
    writeSlot('tasks', canvasId, task.id),
  )
}

export function saveFeedback(fb: TaskFeedback) {
  const row = {
    id: fb.id,
    taskId: fb.taskId,
    canvasId: fb.canvasId,
    agentName: fb.agentName,
    targetAgent: fb.targetAgent ?? null,
    fromName: fb.from,
    fromUserId: fb.fromUserId ?? null,
    text: fb.text,
    at: fb.at,
    deliveredAt: fb.deliveredAt ?? null,
    claimedBy: fb.claimedBy ?? null,
    completedAt: fb.completedAt ?? null,
    failedAt: fb.failedAt ?? null,
    failureReason: fb.failureReason ?? null,
    runner: fb.runner ? JSON.stringify(fb.runner) : null,
  }
  save(
    fb.canvasId,
    db
      .insert(t.feedback)
      .values(row)
      .onConflictDoUpdate({
        target: t.feedback.id,
        set: {
          deliveredAt: row.deliveredAt,
          claimedBy: row.claimedBy,
          completedAt: row.completedAt,
          failedAt: row.failedAt,
          failureReason: row.failureReason,
        },
      }),
    undefined,
    writeSlot('feedback', fb.canvasId, fb.id),
  )
}

/** Rust reads the thread directly from Postgres on the next reply. */
export async function commentResolutionSaved(c: ElementComment): Promise<boolean> {
  await ordered(c.canvasId)
  const [row] = await db
    .select({ resolvedAt: t.comments.resolvedAt })
    .from(t.comments)
    .where(and(eq(t.comments.canvasId, c.canvasId), eq(t.comments.id, c.id)))
  return row?.resolvedAt != null
}

export function saveComment(c: ElementComment) {
  const slot = writeSlot('comments', c.canvasId, c.id)
  if (writesSealed()) {
    blockWrite('comments', () => writeComment(c), slot)
    return
  }
  swallow(writeComment(c), () => writeCommentRows(c), slot, c.canvasId)
}

/** The comment's write, for a caller that must know it landed. */
export function saveCommentNow(c: ElementComment): Promise<void> {
  const slot = writeSlot('comments', c.canvasId, c.id)
  if (writesSealed()) return Promise.reject(blockWrite('comments', () => writeComment(c), slot))
  return tracked(writeComment(c), () => writeCommentRows(c), slot, c.canvasId)
}

async function writeComment(c: ElementComment): Promise<void> {
  await inOrder(c.canvasId, () => writeCommentRows(c))
}

async function writeCommentRows(c: ElementComment): Promise<void> {
  const row = {
    id: c.id,
    canvasId: c.canvasId,
    frameId: c.frameId ?? null,
    elementId: c.elementId ?? null,
    elementOrigin: c.elementOrigin ?? null,
    /* the pre-element-id anchor is spent once the comment is saved again */
    selector: null,
    snippet: c.snippet,
    pageId: c.pageId ?? null,
    x: c.x ?? null,
    y: c.y ?? null,
    fromName: c.from,
    fromUserId: c.fromUserId ?? null,
    text: c.text,
    at: c.at,
    forAgent: c.forAgent ?? false,
    targetAgent: c.targetAgent ?? null,
    claimedBy: c.claimedBy ?? null,
    claimedAt: c.claimedAt ?? null,
    failedAt: c.failedAt ?? null,
    failureReason: c.failureReason ?? null,
    resolvedBy: c.resolvedBy ?? null,
    timeStart: c.timeStart ?? null,
    timeEnd: c.timeEnd ?? null,
    resolvedAt: c.resolvedAt ?? null,
    parentId: c.parentId ?? null,
    ink: c.ink ?? null,
    intent: c.intent ?? null,
    targets: c.targets ?? null,
    refs: c.refs ?? null,
    reviewId: c.reviewId ?? null,
  }
  await db
    .insert(t.comments)
    .values(row)
    .onConflictDoUpdate({
      target: t.comments.id,
      set: {
        /* a moved thread keeps its id and takes a new anchor */
        frameId: row.frameId,
        elementId: row.elementId,
        elementOrigin: row.elementOrigin,
        selector: row.selector,
        snippet: row.snippet,
        pageId: row.pageId,
        x: row.x,
        y: row.y,
        /* a request handed back to the person is no longer the agent's */
        forAgent: row.forAgent,
        claimedBy: row.claimedBy,
        claimedAt: row.claimedAt,
        failedAt: row.failedAt,
        failureReason: row.failureReason,
        resolvedBy: row.resolvedBy,
        resolvedAt: row.resolvedAt,
        timeStart: row.timeStart,
        timeEnd: row.timeEnd,
        /* a draft mark's note, intent and ink are edited in place */
        text: row.text,
        ink: row.ink,
        intent: row.intent,
        targets: row.targets,
        refs: row.refs,
        reviewId: row.reviewId,
      },
    })
}

/** Only a draft mark is ever deleted: drafts are their author's scratch. */
export function deleteComment(canvasId: string, id: string) {
  save(canvasId, db.delete(t.comments).where(eq(t.comments.id, id)), undefined, writeSlot('comments', canvasId, id))
}

export function saveReview(r: Review) {
  const row = {
    id: r.id,
    canvasId: r.canvasId,
    pageId: r.pageId,
    status: r.status,
    authorName: r.authorName,
    authorUserId: r.authorUserId ?? null,
    createdAt: r.createdAt,
    sentAt: r.sentAt ?? null,
    doneAt: r.doneAt ?? null,
  }
  save(
    r.canvasId,
    db
      .insert(t.reviews)
      .values(row)
      .onConflictDoUpdate({
        target: t.reviews.id,
        set: { status: row.status, sentAt: row.sentAt, doneAt: row.doneAt },
      }),
    undefined,
    writeSlot('reviews', r.canvasId, r.id),
  )
}

export function deleteReview(canvasId: string, id: string) {
  save(canvasId, db.delete(t.reviews).where(eq(t.reviews.id, id)), undefined, writeSlot('reviews', canvasId, id))
}

export function saveChatMessage(m: ChatMessage) {
  const row = {
    id: m.id,
    canvasId: m.canvasId,
    threadId: m.threadId ?? null,
    fromName: m.from,
    fromUserId: m.fromUserId ?? null,
    agent: m.agent ?? false,
    text: m.text,
    context: m.context ?? null,
    design: m.design ?? null,
    plan: m.plan ?? null,
    at: m.at,
    forAgent: m.forAgent ?? false,
    targetAgent: m.targetAgent ?? null,
    claimedBy: m.claimedBy ?? null,
    claimedAt: m.claimedAt ?? null,
    answeredAt: m.answeredAt ?? null,
    failedAt: m.failedAt ?? null,
    failureReason: m.failureReason ?? null,
    runner: m.runner ? JSON.stringify(m.runner) : null,
  }
  save(
    m.canvasId,
    db
      .insert(t.chatMessages)
      .values(row)
      .onConflictDoUpdate({
        target: t.chatMessages.id,
        set: {
          design: row.design,
          plan: row.plan,
          claimedBy: row.claimedBy,
          claimedAt: row.claimedAt,
          answeredAt: row.answeredAt,
          failedAt: row.failedAt,
          failureReason: row.failureReason,
        },
      }),
    undefined,
    writeSlot('chat_messages', m.canvasId, m.id),
  )
}

export function saveActivity(canvasId: string, item: ActivityItem) {
  save(
    canvasId,
    db
      .insert(t.activity)
      .values({
        id: item.id,
        canvasId,
        actorName: item.actorName,
        actorKind: item.actorKind,
        actorColor: item.actorColor,
        message: item.message,
        frameId: item.frameId ?? null,
        at: item.at,
        runId: item.runId ?? null,
      })
      .onConflictDoNothing(),
    undefined,
    writeSlot('activity', canvasId, item.id),
  )
}

/** Flush pending debounced frame writes and queued version writes (called
 *  on shutdown): a design must not survive a restart without its history. */
export async function flush(getFrame: (id: string) => Frame | undefined): Promise<void> {
  /* every dirty frame, a failed write included, not only the debounced ones */
  const ids = [...dirtyFrames.keys()]
  for (const [, timer] of frameTimers) clearTimeout(timer)
  frameTimers.clear()
  await Promise.allSettled(
    ids.map((id) => {
      const f = getFrame(id)
      return f ? tracked(writeFrame(f), () => replayFrameWrite(f), frameWriteKeys(f), f.canvasId) : Promise.resolve()
    }),
  )
  await pendingVersionWrites(() => true)
  await ordered()
}

/** Frames whose latest state has not landed yet (a failed write included). */
export function dirtyFrameCount(): number {
  return dirtyFrames.size
}

/** Everything written since `followAll` is in the database, and every frame as it
 *  is now. It fails as `landed` in server/db/writeLog.ts does. The rows go first:
 *  a frame needs that of its canvas. */
export async function allLanded(getFrame: (id: string) => Frame | undefined): Promise<void> {
  await writesAllLanded()
  await Promise.all(
    [...dirtyFrames.keys()].flatMap((id) => {
      const f = getFrame(id)
      return f ? [tracked(writeFrame(f), () => replayFrameWrite(f), frameWriteKeys(f), f.canvasId)] : []
    }),
  ).catch((err: unknown) => Promise.reject(refusal(err)))
}

/** What a job's requests wrote is in the database: the frames of its canvas as
 *  they are now, and every row. It fails as `landed` in server/db/writeLog.ts
 *  does. */
export async function landed(
  job: string,
  canvasId: string,
  getFrame: (id: string) => Frame | undefined,
): Promise<void> {
  const frames = [...dirtyFrames.keys()].flatMap((id) => getFrame(id) ?? []).filter((f) => f.canvasId === canvasId)
  try {
    await Promise.all(frames.map(saveFrameNow))
  } catch (err) {
    throw refusal(err)
  }
  await writesLanded(job)
}

/* ------------------------------------------------------------------ */
/* Boot hydration                                                     */
/* ------------------------------------------------------------------ */

export interface Hydrated {
  canvases: Canvas[]
  /** canvasId -> render jobs, newest first; a job left 'rendering' across a
   *  restart is failed on the way in */
  renderJobs: Map<string, RenderJob[]>
  tasks: Map<string, AgentTask[]> // canvasId -> newest first
  feedback: Map<string, TaskFeedback[]>
  comments: Map<string, ElementComment[]>
  chat: Map<string, ChatMessage[]>
  /** comment id -> the positional CSS path an element comment was anchored
   *  by before element ids; `backfillElementIds` turns each into a stamp */
  legacyCommentSelectors: Map<string, string>
  activity: Map<string, ActivityItem[]>
  decisions: Map<string, DesignDecision[]>
  proposals: Map<string, MemoryProposal[]>
  /** Review Ink: every review, newest first per canvas */
  reviews: Map<string, Review[]>
}

const LOG_CAP = 100

/** What Node hydrates when Rust owns the canvases: nothing. */
export function emptyHydrated(): Hydrated {
  return {
    canvases: [],
    renderJobs: new Map(),
    tasks: new Map(),
    feedback: new Map(),
    comments: new Map(),
    chat: new Map(),
    legacyCommentSelectors: new Map(),
    activity: new Map(),
    decisions: new Map(),
    proposals: new Map(),
    reviews: new Map(),
  }
}

/** One canvas as boot hydrate holds it, frame HTML left to `store.load`.
 *  Node's resync after a refused canvas lifecycle event (DIA-60-7). */
export async function loadCanvasForResync(canvasId: string): Promise<Canvas | undefined> {
  const [
    canvasRows,
    frameRows,
    memberRows,
    referenceRows,
    componentRows,
    guidelineRows,
    skillRows,
    compositionRows,
    tokenRows,
  ] = await Promise.all([
    db.select().from(t.canvases).where(eq(t.canvases.id, canvasId)),
    db
      .select(frameMetaColumns)
      .from(t.frames)
      .where(eq(t.frames.canvasId, canvasId))
      .orderBy(t.frames.createdAt, t.frames.id),
    db
      .select()
      .from(t.canvasMembers)
      .where(eq(t.canvasMembers.canvasId, canvasId))
      .orderBy(t.canvasMembers.addedAt, t.canvasMembers.userId),
    db
      .select()
      .from(t.memoryReferences)
      .where(eq(t.memoryReferences.canvasId, canvasId))
      .orderBy(desc(t.memoryReferences.pinnedAt), t.memoryReferences.id),
    db
      .select()
      .from(t.components)
      .where(eq(t.components.canvasId, canvasId))
      .orderBy(t.components.name, t.components.id),
    db.select().from(t.guidelines).where(eq(t.guidelines.canvasId, canvasId)).orderBy(t.guidelines.name),
    db.select().from(t.canvasSkills).where(eq(t.canvasSkills.canvasId, canvasId)).orderBy(t.canvasSkills.name),
    db.select().from(t.compositions).where(eq(t.compositions.canvasId, canvasId)).orderBy(t.compositions.id),
    db
      .select()
      .from(t.designTokens)
      .where(eq(t.designTokens.canvasId, canvasId))
      .orderBy(t.designTokens.order, t.designTokens.name),
  ])
  const c = canvasRows[0]
  if (!c) return undefined
  const canvas: Canvas = {
    id: c.id,
    name: c.name,
    pages: c.pages ?? undefined,
    ...(c.guides?.length ? { guides: c.guides } : {}),
    ...(c.tokenThemes?.length ? { tokenThemes: c.tokenThemes } : {}),
    ownerId: c.ownerId ?? undefined,
    linkAccess: storedLinkAccess(c.linkAccess),
    ...(c.publishedAt != null ? { publishedAt: c.publishedAt } : {}),
    ...(c.description ? { description: c.description } : {}),
    ...(isCommunityCategory(c.category) ? { category: c.category } : {}),
    ...(c.copyCount ? { copyCount: c.copyCount } : {}),
    ...(c.workspaceId ? { workspaceId: c.workspaceId } : {}),
    ...(c.thumbnailFrameId ? { thumbnailFrameId: c.thumbnailFrameId } : {}),
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
    frames: [],
  }
  if (memberRows.length) canvas.memberIds = memberRows.map((member) => member.userId)
  for (const f of frameRows) {
    const frame = {
      ...f,
      pageId: f.pageId ?? undefined,
      demo: f.demo ?? undefined,
      hidden: f.hidden ?? undefined,
      locked: f.locked ?? undefined,
      z: f.z ?? undefined,
      rotation: f.rotation ?? undefined,
      lint: f.lint ?? undefined,
      checks: f.checks ?? undefined,
    } as Frame
    unloadHtml(frame)
    canvas.frames.push(frame)
  }
  canvas.frames.sort(byStack)
  if (referenceRows.length) {
    canvas.references = referenceRows.map((r) => ({
      id: r.id,
      frameId: r.frameId,
      title: r.title,
      html: r.html,
      width: r.width,
      height: r.height,
      pinnedBy: r.pinnedBy,
      pinnedAt: r.pinnedAt,
    }))
  }
  if (componentRows.length) {
    canvas.components = componentRows.map((row) => {
      const { canvasId: _canvasId, code, source, ...def } = row
      return { ...def, ...(code ? { code } : {}), ...(source ? { source } : {}) }
    })
  }
  if (guidelineRows.length) {
    canvas.guidelines = guidelineRows.map((g) => ({
      name: g.name,
      markdown: g.markdown,
      ...(g.title != null ? { title: g.title } : {}),
      updatedAt: g.updatedAt,
      updatedBy: g.updatedBy,
      ...(g.x != null ? { x: g.x } : {}),
      ...(g.y != null ? { y: g.y } : {}),
    }))
  }
  if (skillRows.length) {
    canvas.skills = skillRows.map(({ canvasId: _canvasId, ...skill }) => skill)
  }
  if (compositionRows.length) {
    canvas.compositions = compositionRows.map((row) => ({
      id: row.id,
      canvasId: row.canvasId,
      pageId: row.pageId,
      duration: row.duration,
      fps: row.fps,
      width: row.width,
      height: row.height,
      ...(row.posterTime != null ? { posterTime: row.posterTime } : {}),
      tracks: row.tracks,
      ...(row.direction != null ? { direction: row.direction } : {}),
      ...(row.motionBlur != null ? { motionBlur: row.motionBlur } : {}),
      revision: row.revision,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      updatedBy: row.updatedBy,
    }))
  }
  if (tokenRows.length) {
    canvas.tokens = tokenRows.map((row) => ({
      name: row.name,
      type: row.type as TokenType,
      value: row.value,
      ...(row.themes && Object.keys(row.themes).length ? { themes: row.themes } : {}),
      ...(row.description != null ? { description: row.description } : {}),
      order: row.order,
      updatedAt: row.updatedAt,
      updatedBy: row.updatedBy,
    }))
  }
  return canvas
}

/** The Node-owned work logs a run needs under CANVAS_OWNER=rust (DIA-60-9):
 *  only the card and feedback rows, never the canvas tables. */
export async function hydrateRunWork(): Promise<Pick<Hydrated, 'tasks' | 'feedback'>> {
  const [taskRows, feedbackRows] = await Promise.all([
    db.select().from(t.tasks).orderBy(desc(t.tasks.startedAt)),
    db.select().from(t.feedback).orderBy(desc(t.feedback.at)),
  ])
  const tasks = new Map<string, AgentTask[]>()
  for (const row of taskRows) {
    const list = tasks.get(row.canvasId) ?? []
    const isOpenCard = row.queuedBy != null && row.endedAt == null
    if (list.length >= LOG_CAP && !isOpenCard) continue
    const route = readCardRoute(row.route, row.routeAgent)
    list.push({
      id: row.id,
      agentName: canonicalAgentName(row.agentName),
      ...(row.owner != null ? { owner: row.owner } : {}),
      color: row.color,
      status: row.status,
      startedAt: row.startedAt,
      ...(row.endedAt != null ? { endedAt: row.endedAt } : {}),
      ...(row.auto ? { auto: true } : {}),
      ...(row.queuedBy != null ? { queuedBy: row.queuedBy } : {}),
      ...(row.queuedByUserId != null ? { queuedByUserId: row.queuedByUserId } : {}),
      ...(row.claimedAt != null ? { claimedAt: row.claimedAt } : {}),
      ...(row.failedAt != null ? { failedAt: row.failedAt } : {}),
      ...(row.failureReason != null ? { failureReason: row.failureReason } : {}),
      ...(row.pipeline ? { pipeline: row.pipeline.split(',').filter(Boolean) } : {}),
      ...(row.stage != null ? { stage: row.stage } : {}),
      ...(row.attachments ? { attachments: row.attachments.split(',').filter(Boolean) } : {}),
      ...repoCardFields(row.kind, row.payload),
      ...scopeField(row.scope),
      ...referencesField(row.references),
      ...(row.frameIds ? { frameIds: row.frameIds.split(',').filter(Boolean) } : {}),
      ...runnerField(row.runner),
      ...(route ? { route } : {}),
      ...(row.heldTask ? { heldTask: row.heldTask } : {}),
    })
    tasks.set(row.canvasId, list)
  }
  const feedback = new Map<string, TaskFeedback[]>()
  for (const row of feedbackRows) {
    const list = feedback.get(row.canvasId) ?? []
    if (list.length >= LOG_CAP) continue
    list.push({
      id: row.id,
      taskId: row.taskId,
      canvasId: row.canvasId,
      agentName: canonicalAgentName(row.agentName),
      ...(row.targetAgent != null ? { targetAgent: canonicalAgentName(row.targetAgent) } : {}),
      from: row.fromName,
      ...(row.fromUserId != null ? { fromUserId: row.fromUserId } : {}),
      ...runnerField(row.runner),
      text: row.text,
      at: row.at,
      ...(row.deliveredAt != null ? { deliveredAt: row.deliveredAt } : {}),
      ...(row.claimedBy != null ? { claimedBy: canonicalAgentName(row.claimedBy) } : {}),
      ...(row.completedAt != null ? { completedAt: row.completedAt } : {}),
      ...(row.failedAt != null ? { failedAt: row.failedAt } : {}),
      ...(row.failureReason != null ? { failureReason: row.failureReason } : {}),
    })
    feedback.set(row.canvasId, list)
  }
  return { tasks, feedback }
}

export async function hydrate(): Promise<Hydrated> {
  const [
    canvasRows,
    frameRows,
    taskRows,
    feedbackRows,
    commentRows,
    chatRows,
    activityRows,
    guidelineRows,
    skillRows,
    componentRows,
    tokenRows,
    referenceRows,
    decisionRows,
    proposalRows,
    memberRows,
    compositionRows,
    renderJobRows,
    reviewRows,
    openRunRows,
  ] = await Promise.all([
    db.select().from(t.canvases),
    /* every column but html: frame HTML is most of the database and loads
       per canvas when something needs it (store.load) */
    db.select(frameMetaColumns).from(t.frames).orderBy(t.frames.createdAt, t.frames.id),
    db.select().from(t.tasks).orderBy(desc(t.tasks.startedAt)),
    db.select().from(t.feedback).orderBy(desc(t.feedback.at)),
    db.select().from(t.comments).orderBy(desc(t.comments.at), t.comments.id),
    db.select().from(t.chatMessages).orderBy(desc(t.chatMessages.at)),
    db.select().from(t.activity).orderBy(desc(t.activity.at)),
    db.select().from(t.guidelines).orderBy(t.guidelines.name),
    db.select().from(t.canvasSkills).orderBy(t.canvasSkills.name),
    db.select().from(t.components).orderBy(t.components.name, t.components.id),
    db.select().from(t.designTokens).orderBy(t.designTokens.order, t.designTokens.name),
    db.select().from(t.memoryReferences).orderBy(desc(t.memoryReferences.pinnedAt), t.memoryReferences.id),
    db.select().from(t.decisions).orderBy(desc(t.decisions.at)),
    db.select().from(t.memoryProposals).orderBy(desc(t.memoryProposals.at)),
    db.select().from(t.canvasMembers).orderBy(t.canvasMembers.addedAt, t.canvasMembers.userId),
    db.select().from(t.compositions).orderBy(t.compositions.id),
    db.select().from(t.renderJobs).orderBy(desc(t.renderJobs.createdAt)),
    db.select().from(t.reviews).orderBy(desc(t.reviews.createdAt), t.reviews.id),
    db
      .select({
        kind: t.runs.kind,
        state: t.runs.state,
        taskId: t.runs.taskId,
        chatMessageId: t.runs.chatMessageId,
      })
      .from(t.runs)
      .where(inArray(t.runs.state, ['queued', 'running', 'needs_input'])),
  ])
  /* the runs a restart cut off: their card or ask waits for the runner to
     resume it (server/runner.ts) instead of failing here; a card its agent
     left with a question goes on waiting for the answer */
  const resuming = openRunRows.filter((row) => row.state === 'running' && isResumable(row))
  const heldCards = new Set(
    [...resuming, ...openRunRows.filter((row) => row.state === 'needs_input')].flatMap((row) => row.taskId ?? []),
  )
  const resumingAsks = new Set(resuming.flatMap((row) => (row.chatMessageId ? [row.chatMessageId] : [])))

  const canvases: Canvas[] = canvasRows.map((c) => ({
    id: c.id,
    name: c.name,
    pages: c.pages ?? undefined,
    ...(c.guides?.length ? { guides: c.guides } : {}),
    ...(c.tokenThemes?.length ? { tokenThemes: c.tokenThemes } : {}),
    ownerId: c.ownerId ?? undefined,
    /* 'view' / 'comment' / 'edit'; null and anything unknown read as private */
    linkAccess: storedLinkAccess(c.linkAccess),
    ...(c.publishedAt != null ? { publishedAt: c.publishedAt } : {}),
    ...(c.description ? { description: c.description } : {}),
    ...(isCommunityCategory(c.category) ? { category: c.category } : {}),
    ...(c.copyCount ? { copyCount: c.copyCount } : {}),
    ...(c.workspaceId ? { workspaceId: c.workspaceId } : {}),
    ...(c.thumbnailFrameId ? { thumbnailFrameId: c.thumbnailFrameId } : {}),
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
    frames: [],
  }))
  const byId = new Map(canvases.map((c) => [c.id, c]))
  for (const m of memberRows) {
    const c = byId.get(m.canvasId)
    if (c) (c.memberIds ??= []).push(m.userId)
  }
  for (const f of frameRows) {
    const frame = {
      ...f,
      pageId: f.pageId ?? undefined,
      demo: f.demo ?? undefined,
      hidden: f.hidden ?? undefined,
      locked: f.locked ?? undefined,
      z: f.z ?? undefined,
      rotation: f.rotation ?? undefined,
      lint: f.lint ?? undefined,
      checks: f.checks ?? undefined,
    } as Frame
    unloadHtml(frame)
    byId.get(f.canvasId)?.frames.push(frame)
  }
  for (const c of canvases) c.frames.sort(byStack)
  for (const r of referenceRows) {
    const c = byId.get(r.canvasId)
    if (!c) continue
    ;(c.references ??= []).push({
      id: r.id,
      frameId: r.frameId,
      title: r.title,
      html: r.html,
      width: r.width,
      height: r.height,
      pinnedBy: r.pinnedBy,
      pinnedAt: r.pinnedAt,
    })
  }
  for (const row of componentRows) {
    const c = byId.get(row.canvasId)
    if (!c) continue
    const { canvasId: _canvasId, code, source, ...def } = row
    ;(c.components ??= []).push({ ...def, ...(code ? { code } : {}), ...(source ? { source } : {}) })
  }
  for (const g of guidelineRows) {
    const c = byId.get(g.canvasId)
    if (!c) continue
    ;(c.guidelines ??= []).push({
      name: g.name,
      markdown: g.markdown,
      ...(g.title != null ? { title: g.title } : {}),
      updatedAt: g.updatedAt,
      updatedBy: g.updatedBy,
      ...(g.x != null ? { x: g.x } : {}),
      ...(g.y != null ? { y: g.y } : {}),
    })
  }
  for (const { canvasId, ...skill } of skillRows) {
    const c = byId.get(canvasId)
    if (c) (c.skills ??= []).push(skill)
  }
  for (const row of compositionRows) {
    const c = byId.get(row.canvasId)
    if (!c) continue
    ;(c.compositions ??= []).push({
      id: row.id,
      canvasId: row.canvasId,
      pageId: row.pageId,
      duration: row.duration,
      fps: row.fps,
      width: row.width,
      height: row.height,
      ...(row.posterTime != null ? { posterTime: row.posterTime } : {}),
      tracks: row.tracks,
      ...(row.direction != null ? { direction: row.direction } : {}),
      ...(row.motionBlur != null ? { motionBlur: row.motionBlur } : {}),
      revision: row.revision,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      updatedBy: row.updatedBy,
    })
  }
  for (const row of tokenRows) {
    const c = byId.get(row.canvasId)
    if (!c) continue
    ;(c.tokens ??= []).push({
      name: row.name,
      type: row.type as TokenType,
      value: row.value,
      ...(row.themes && Object.keys(row.themes).length ? { themes: row.themes } : {}),
      ...(row.description != null ? { description: row.description } : {}),
      order: row.order,
      updatedAt: row.updatedAt,
      updatedBy: row.updatedBy,
    })
  }

  const now = Date.now()
  const interruptedReason = 'The agent stopped before finishing. Retry when you are ready.'
  const tasks = new Map<string, AgentTask[]>()
  for (const row of taskRows) {
    const list = tasks.get(row.canvasId) ?? []
    /* A task still open across a restart belongs to an agent that's gone.
       Ordinary status tasks close; claimed board cards pause in a visible
       failed state and require a human retry. */
    const isOpenCard = row.queuedBy != null && row.endedAt == null
    /* the cap bounds history, never open work: an unfinished card older than
       the newest hundred rows still belongs on the board (same rule as
       actions.trimTaskLog keeps in memory) */
    if (list.length >= LOG_CAP && !isOpenCard) continue
    const endedAt = isOpenCard ? undefined : (row.endedAt ?? now)
    const interruptedCard = isOpenCard && !!row.agentName && !heldCards.has(row.id)
    const failedAt = row.failedAt ?? (interruptedCard ? now : undefined)
    const failureReason = row.failureReason ?? (interruptedCard ? interruptedReason : undefined)
    const route = readCardRoute(row.route, row.routeAgent)
    if (row.endedAt == null && !isOpenCard)
      save(
        row.canvasId,
        db.update(t.tasks).set({ endedAt }).where(eq(t.tasks.id, row.id)),
        undefined,
        writeSlot('tasks', row.canvasId, row.id),
      )
    if (interruptedCard && row.failedAt == null) {
      save(
        row.canvasId,
        db.update(t.tasks).set({ failedAt, failureReason }).where(eq(t.tasks.id, row.id)),
        undefined,
        writeSlot('tasks', row.canvasId, row.id),
      )
    }
    list.push({
      id: row.id,
      agentName: canonicalAgentName(row.agentName),
      ...(row.owner != null ? { owner: row.owner } : {}),
      color: row.color,
      status: row.status,
      startedAt: row.startedAt,
      ...(endedAt !== undefined ? { endedAt } : {}),
      ...(row.auto ? { auto: true } : {}),
      ...(row.queuedBy != null ? { queuedBy: row.queuedBy } : {}),
      ...(row.queuedByUserId != null ? { queuedByUserId: row.queuedByUserId } : {}),
      ...(row.claimedAt != null ? { claimedAt: row.claimedAt } : {}),
      ...(failedAt !== undefined ? { failedAt } : {}),
      ...(failureReason !== undefined ? { failureReason } : {}),
      ...(row.pipeline ? { pipeline: row.pipeline.split(',').filter(Boolean) } : {}),
      ...(row.stage != null ? { stage: row.stage } : {}),
      ...(row.attachments ? { attachments: row.attachments.split(',').filter(Boolean) } : {}),
      ...repoCardFields(row.kind, row.payload),
      ...scopeField(row.scope),
      ...referencesField(row.references),
      ...(row.frameIds ? { frameIds: row.frameIds.split(',').filter(Boolean) } : {}),
      ...runnerField(row.runner),
      ...(route ? { route } : {}),
      ...(row.heldTask ? { heldTask: row.heldTask } : {}),
    })
    tasks.set(row.canvasId, list)
  }

  const feedback = new Map<string, TaskFeedback[]>()
  for (const row of feedbackRows) {
    const list = feedback.get(row.canvasId) ?? []
    if (list.length >= LOG_CAP) continue
    /* only resident agents run in-process; feedback claimed by an outside MCP
       agent may still be in flight elsewhere, so it is left alone */
    const interrupted =
      roleByAgentName(row.claimedBy ?? undefined) != null &&
      row.deliveredAt != null &&
      row.completedAt == null &&
      row.failedAt == null
    const failedAt = row.failedAt ?? (interrupted ? now : undefined)
    const failureReason = row.failureReason ?? (interrupted ? interruptedReason : undefined)
    if (interrupted)
      save(
        row.canvasId,
        db.update(t.feedback).set({ failedAt, failureReason }).where(eq(t.feedback.id, row.id)),
        undefined,
        writeSlot('feedback', row.canvasId, row.id),
      )
    list.push({
      id: row.id,
      taskId: row.taskId,
      canvasId: row.canvasId,
      agentName: canonicalAgentName(row.agentName),
      ...(row.targetAgent != null ? { targetAgent: canonicalAgentName(row.targetAgent) } : {}),
      from: row.fromName,
      ...(row.fromUserId != null ? { fromUserId: row.fromUserId } : {}),
      ...runnerField(row.runner),
      text: row.text,
      at: row.at,
      ...(row.deliveredAt != null ? { deliveredAt: row.deliveredAt } : {}),
      ...(row.claimedBy != null ? { claimedBy: canonicalAgentName(row.claimedBy) } : {}),
      ...(row.completedAt != null ? { completedAt: row.completedAt } : {}),
      ...(failedAt !== undefined ? { failedAt } : {}),
      ...(failureReason !== undefined ? { failureReason } : {}),
    })
    feedback.set(row.canvasId, list)
  }

  const reviews = new Map<string, Review[]>()
  for (const row of reviewRows) {
    const list = reviews.get(row.canvasId) ?? []
    list.push({
      id: row.id,
      canvasId: row.canvasId,
      pageId: row.pageId,
      status: isReviewStatus(row.status) ? row.status : 'draft',
      authorName: row.authorName,
      ...(row.authorUserId != null ? { authorUserId: row.authorUserId } : {}),
      createdAt: row.createdAt,
      ...(row.sentAt != null ? { sentAt: row.sentAt } : {}),
      ...(row.doneAt != null ? { doneAt: row.doneAt } : {}),
    })
    reviews.set(row.canvasId, list)
  }
  /* the comment window keeps the newest LOG_CAP, plus every comment of a
     review still in progress, so an open review never loses a mark */
  const liveReviews = new Set(
    [...reviews.values()]
      .flat()
      .filter((r) => r.status !== 'done')
      .map((r) => r.id),
  )

  const comments = new Map<string, ElementComment[]>()
  const legacyCommentSelectors = new Map<string, string>()
  for (const row of commentRows) {
    const list = comments.get(row.canvasId) ?? []
    if (list.length >= LOG_CAP && !(row.reviewId != null && liveReviews.has(row.reviewId))) continue
    if (row.elementId == null && row.frameId != null && row.selector && row.selector !== 'body') {
      legacyCommentSelectors.set(row.id, row.selector)
    }
    const interrupted = row.claimedBy != null && row.resolvedAt == null && row.failedAt == null
    const failedAt = row.failedAt ?? (interrupted ? now : undefined)
    const failureReason = row.failureReason ?? (interrupted ? interruptedReason : undefined)
    if (interrupted)
      save(
        row.canvasId,
        db.update(t.comments).set({ failedAt, failureReason }).where(eq(t.comments.id, row.id)),
        undefined,
        writeSlot('comments', row.canvasId, row.id),
      )
    list.push({
      id: row.id,
      canvasId: row.canvasId,
      ...(row.frameId != null ? { frameId: row.frameId } : {}),
      ...(row.elementId != null ? { elementId: row.elementId } : {}),
      ...(row.elementOrigin != null ? { elementOrigin: row.elementOrigin } : {}),
      snippet: row.snippet,
      ...(row.pageId != null ? { pageId: row.pageId } : {}),
      ...(row.x != null ? { x: row.x } : {}),
      ...(row.y != null ? { y: row.y } : {}),
      from: row.fromName,
      ...(row.fromUserId != null ? { fromUserId: row.fromUserId } : {}),
      text: row.text,
      at: row.at,
      ...(row.forAgent ? { forAgent: true } : {}),
      ...(row.targetAgent != null ? { targetAgent: canonicalAgentName(row.targetAgent) } : {}),
      ...(row.claimedBy != null ? { claimedBy: canonicalAgentName(row.claimedBy) } : {}),
      ...(row.claimedAt != null ? { claimedAt: row.claimedAt } : {}),
      ...(failedAt !== undefined ? { failedAt } : {}),
      ...(failureReason !== undefined ? { failureReason } : {}),
      ...(row.resolvedBy != null ? { resolvedBy: row.resolvedBy } : {}),
      ...(row.resolvedAt != null ? { resolvedAt: row.resolvedAt } : {}),
      ...(row.parentId != null ? { parentId: row.parentId } : {}),
      ...(row.timeStart != null ? { timeStart: row.timeStart } : {}),
      ...(row.timeEnd != null ? { timeEnd: row.timeEnd } : {}),
      ...(row.ink != null ? { ink: row.ink } : {}),
      ...(isMarkIntent(row.intent) ? { intent: row.intent } : {}),
      ...(row.targets != null ? { targets: row.targets } : {}),
      ...(row.refs != null ? { refs: row.refs } : {}),
      ...(row.reviewId != null ? { reviewId: row.reviewId } : {}),
    })
    comments.set(row.canvasId, list)
  }

  /* the window keeps the newest LOG_CAP lines, plus every ask still open and
     the line that starts its thread: a question waits as long as it takes */
  const openAsks = new Set(openRunRows.flatMap((row) => (row.chatMessageId ? [row.chatMessageId] : [])))
  const chat = new Map<string, ChatMessage[]>()
  for (const row of chatRows) {
    const list = chat.get(row.canvasId) ?? []
    if (openAsks.has(row.id) && row.threadId != null) openAsks.add(row.threadId)
    if (list.length >= LOG_CAP && !openAsks.has(row.id)) continue
    const interrupted =
      row.claimedBy != null && row.answeredAt == null && row.failedAt == null && !resumingAsks.has(row.id)
    const failedAt = row.failedAt ?? (interrupted ? now : undefined)
    const failureReason = row.failureReason ?? (interrupted ? interruptedReason : undefined)
    if (interrupted) {
      save(
        row.canvasId,
        db.update(t.chatMessages).set({ failedAt, failureReason }).where(eq(t.chatMessages.id, row.id)),
        undefined,
        writeSlot('chat_messages', row.canvasId, row.id),
      )
    }
    list.push({
      id: row.id,
      canvasId: row.canvasId,
      ...(row.threadId != null ? { threadId: row.threadId } : {}),
      from: row.fromName,
      ...(row.fromUserId != null ? { fromUserId: row.fromUserId } : {}),
      ...(row.agent ? { agent: true } : {}),
      text: row.text,
      ...(row.context != null ? { context: row.context } : {}),
      ...(row.design != null ? { design: row.design } : {}),
      ...(row.plan != null ? { plan: row.plan } : {}),
      ...runnerField(row.runner),
      at: row.at,
      ...(row.forAgent ? { forAgent: true } : {}),
      ...(row.targetAgent != null ? { targetAgent: canonicalAgentName(row.targetAgent) } : {}),
      ...(row.claimedBy != null ? { claimedBy: canonicalAgentName(row.claimedBy) } : {}),
      ...(row.claimedAt != null ? { claimedAt: row.claimedAt } : {}),
      ...(row.answeredAt != null ? { answeredAt: row.answeredAt } : {}),
      ...(failedAt !== undefined ? { failedAt } : {}),
      ...(failureReason !== undefined ? { failureReason } : {}),
    })
    chat.set(row.canvasId, list)
  }

  const activity = new Map<string, ActivityItem[]>()
  for (const row of activityRows) {
    const list = activity.get(row.canvasId) ?? []
    if (list.length >= LOG_CAP) continue
    list.push({
      id: row.id,
      actorName: row.actorName,
      actorKind: row.actorKind as ActivityItem['actorKind'],
      actorColor: row.actorColor,
      message: row.message,
      frameId: row.frameId ?? undefined,
      at: row.at,
      ...(row.runId ? { runId: row.runId } : {}),
    })
    activity.set(row.canvasId, list)
  }

  const decisions = new Map<string, DesignDecision[]>()
  for (const row of decisionRows) {
    const list = decisions.get(row.canvasId) ?? []
    if (list.length >= LOG_CAP) continue
    list.push({
      id: row.id,
      text: row.text,
      ...(row.summary != null ? { summary: row.summary } : {}),
      source: row.source as DesignDecision['source'],
      ...(row.frameId != null ? { frameId: row.frameId } : {}),
      from: row.fromName,
      ...(row.agentName != null ? { agentName: row.agentName } : {}),
      at: row.at,
      ...(row.distilledAt != null ? { distilledAt: row.distilledAt } : {}),
    })
    decisions.set(row.canvasId, list)
  }

  const proposals = new Map<string, MemoryProposal[]>()
  for (const row of proposalRows) {
    const list = proposals.get(row.canvasId) ?? []
    if (list.length >= LOG_CAP) continue
    list.push({
      id: row.id,
      guideName: row.guideName,
      ...(row.guideTitle != null ? { guideTitle: row.guideTitle } : {}),
      rule: row.rule,
      rationale: row.rationale,
      basedOn: row.basedOn.split(',').filter(Boolean),
      at: row.at,
      status: row.status as MemoryProposal['status'],
      ...(row.resolvedBy != null ? { resolvedBy: row.resolvedBy } : {}),
      ...(row.resolvedAt != null ? { resolvedAt: row.resolvedAt } : {}),
    })
    proposals.set(row.canvasId, list)
  }

  const renderJobs = new Map<string, RenderJob[]>()
  for (const row of renderJobRows) {
    const list = renderJobs.get(row.canvasId) ?? []
    /* a job still rendering/encoding across a restart lost its renderer —
       fail it visibly; a queued job waits for a client to pick it up */
    const interrupted = row.status === 'rendering' || row.status === 'encoding'
    const job: RenderJob = {
      id: row.id,
      canvasId: row.canvasId,
      pageId: row.pageId,
      compositionId: row.compositionId,
      format: row.format,
      target: row.target,
      ...(row.engine != null ? { engine: row.engine } : {}),
      width: row.width,
      height: row.height,
      fps: row.fps,
      range: { start: row.rangeStart, end: row.rangeEnd },
      status: interrupted ? 'failed' : row.status,
      progress: row.progress,
      ...(row.outputAssetId != null ? { outputAssetId: row.outputAssetId } : {}),
      ...(row.error != null || interrupted ? { error: row.error ?? 'the renderer went away — queue it again' } : {}),
      ...(row.claimedBy != null ? { claimedBy: row.claimedBy } : {}),
      ...(row.claimedAt != null ? { claimedAt: row.claimedAt } : {}),
      createdBy: row.createdBy,
      createdByName: row.createdByName,
      createdAt: row.createdAt,
      updatedAt: interrupted ? now : row.updatedAt,
      ...(row.finishedAt != null ? { finishedAt: row.finishedAt } : {}),
      ...(interrupted ? { finishedAt: row.finishedAt ?? now } : {}),
    }
    if (interrupted) {
      save(
        row.canvasId,
        db
          .update(t.renderJobs)
          .set({ status: 'failed', error: job.error ?? null, finishedAt: now, updatedAt: now })
          .where(eq(t.renderJobs.id, row.id)),
        undefined,
        writeSlot('render_jobs', row.canvasId, 'page', row.pageId, 'row', row.id),
      )
    }
    list.push(job)
    renderJobs.set(row.canvasId, list)
  }

  return {
    canvases,
    tasks,
    feedback,
    comments,
    chat,
    legacyCommentSelectors,
    activity,
    decisions,
    proposals,
    renderJobs,
    reviews,
  }
}

/** One-time import of the pre-DB data/store.json so existing canvases survive. */
export async function importLegacyJson(): Promise<Canvas[] | null> {
  const file = path.join(process.cwd(), 'data', 'store.json')
  let parsed: Canvas[]
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return null
  }
  if (!Array.isArray(parsed) || parsed.length === 0) return null
  for (const c of parsed) {
    await db
      .insert(t.canvases)
      .values({ id: c.id, name: c.name, createdAt: c.createdAt, updatedAt: c.updatedAt })
      .onConflictDoNothing()
    for (const f of c.frames) await writeFrame(f)
  }
  fs.renameSync(file, `${file}.imported`)
  console.log(`[db] imported ${parsed.length} canvas(es) from legacy store.json`)
  return parsed
}

/* ---- design libraries (server/libraries.ts, server/libraryIndex.ts) ---- */

/** A `libraries` row with the index's counts, as hydrated. */
export interface StoredLibrary {
  canvasId: string
  description: string
  rules: unknown
  taxonomy: LibraryTaxonomy
  visibility: LibraryVisibility
  indexState: LibraryIndexState | null
  rulesVersion: number
  disabledAt: number | null
  describeItems?: boolean
  createdAt: number
  updatedAt: number
  updatedBy: string | null
  counts: { items: number; variants: number }
}

/* library writes run in order per canvas: an upsert, then a delete, must
   not land the other way round on a pooled connection */
const libraryWrites = new Map<string, Promise<unknown>>()

function libraryWrite<T>(canvasId: string, write: () => Promise<T>): Promise<T> {
  const previous = libraryWrites.get(canvasId) ?? Promise.resolve()
  const next = previous.then(write, write)
  const settled = next.catch(() => {})
  libraryWrites.set(canvasId, settled)
  void settled.then(() => {
    if (libraryWrites.get(canvasId) === settled) libraryWrites.delete(canvasId)
  })
  return next
}

function libraryOp<T>(canvasId: string, label: string, write: () => Promise<T>, slot: string): Promise<T> {
  const run = () => libraryWrite(canvasId, write)
  if (writesSealed()) return Promise.reject(blockWrite(label, run, slot))
  return tracked(run(), run, slot)
}

/** Every write queued for a library has landed. */
export function libraryWritesSettled(canvasId: string): Promise<unknown> {
  return libraryWrites.get(canvasId) ?? Promise.resolve()
}

export async function loadLibraries(): Promise<StoredLibrary[]> {
  const [rows, counts] = await Promise.all([
    db.select().from(t.libraries),
    db
      .select({
        canvasId: t.libraryItems.canvasId,
        items: sql<number>`count(*) filter (where ${t.libraryItems.parentId} is null)`,
        variants: sql<number>`count(*) filter (where ${t.libraryItems.parentId} is not null)`,
      })
      .from(t.libraryItems)
      .groupBy(t.libraryItems.canvasId),
  ])
  const byCanvas = new Map(counts.map((c) => [c.canvasId, { items: Number(c.items), variants: Number(c.variants) }]))
  return rows.map((row) => ({
    ...row,
    indexState: row.indexState ?? null,
    counts: byCanvas.get(row.canvasId) ?? { items: 0, variants: 0 },
  }))
}

export function saveLibrary(record: Omit<StoredLibrary, 'counts'>): Promise<void> {
  const row = {
    canvasId: record.canvasId,
    description: record.description,
    rules: record.rules,
    taxonomy: record.taxonomy,
    visibility: record.visibility,
    indexState: record.indexState,
    rulesVersion: record.rulesVersion,
    disabledAt: record.disabledAt,
    describeItems: record.describeItems ?? false,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    updatedBy: record.updatedBy,
  }
  return libraryOp(
    record.canvasId,
    'libraries',
    async () => {
      await db.insert(t.libraries).values(row).onConflictDoUpdate({ target: t.libraries.canvasId, set: row })
    },
    writeSlot('libraries', record.canvasId),
  ).catch(() => {})
}

/** Drop a library's rows: the items, their meta and the row. One queued write
 *  per table so a refused row write is covered by the matching delete. */
export async function deleteLibrary(canvasId: string): Promise<void> {
  await libraryOp(
    canvasId,
    'library_items',
    () => db.delete(t.libraryItems).where(eq(t.libraryItems.canvasId, canvasId)),
    writeSlot('library_items', canvasId),
  ).catch(() => {})
  await libraryOp(
    canvasId,
    'library_item_meta',
    () => db.delete(t.libraryItemMeta).where(eq(t.libraryItemMeta.canvasId, canvasId)),
    writeSlot('library_item_meta', canvasId),
  ).catch(() => {})
  await libraryOp(
    canvasId,
    'libraries',
    () => db.delete(t.libraries).where(eq(t.libraries.canvasId, canvasId)),
    writeSlot('libraries', canvasId),
  ).catch(() => {})
}

function itemRow(item: LibraryItem) {
  const { useCount: _useCount, ...row } = item
  return row
}

/** Replace the items one frame yields. */
export function replaceFrameItems(canvasId: string, frameId: string, items: LibraryItem[]): Promise<void> {
  return libraryOp(
    canvasId,
    'library_items',
    async () => {
      await db.transaction(async (tx) => {
        await tx
          .delete(t.libraryItems)
          .where(and(eq(t.libraryItems.canvasId, canvasId), eq(t.libraryItems.frameId, frameId)))
        /* an id moved from another frame takes its place */
        if (items.length) {
          await tx.delete(t.libraryItems).where(
            and(
              eq(t.libraryItems.canvasId, canvasId),
              inArray(
                t.libraryItems.itemId,
                items.map((i) => i.itemId),
              ),
            ),
          )
          await tx.insert(t.libraryItems).values(items.map(itemRow))
        }
      })
    },
    writeSlot('library_items', canvasId, frameId),
  )
}

export function deleteItemsOfFrame(canvasId: string, frameId: string): Promise<void> {
  return libraryOp(
    canvasId,
    'library_items',
    async () => {
      await db
        .delete(t.libraryItems)
        .where(and(eq(t.libraryItems.canvasId, canvasId), eq(t.libraryItems.frameId, frameId)))
    },
    writeSlot('library_items', canvasId, frameId),
  )
}

/** Drop the whole projection of a library (a disable, a full rebuild). */
export function deleteLibraryItems(canvasId: string): Promise<void> {
  return libraryOp(
    canvasId,
    'library_items',
    async () => {
      await db.delete(t.libraryItems).where(eq(t.libraryItems.canvasId, canvasId))
    },
    writeSlot('library_items', canvasId),
  )
}

export async function loadLibraryItems(canvasId: string): Promise<LibraryItem[]> {
  await libraryWritesSettled(canvasId)
  const rows = await db.select().from(t.libraryItems).where(eq(t.libraryItems.canvasId, canvasId))
  return rows.map((row) => ({ ...row }))
}

export function saveItemMeta(meta: LibraryItemMeta): Promise<void> {
  const { canvasId, itemId, ...set } = meta
  return libraryOp(
    canvasId,
    'library_item_meta',
    async () => {
      await db
        .insert(t.libraryItemMeta)
        .values(meta)
        .onConflictDoUpdate({ target: [t.libraryItemMeta.canvasId, t.libraryItemMeta.itemId], set })
    },
    writeSlot('library_item_meta', canvasId, itemId),
  )
}

export async function loadItemMeta(canvasId: string): Promise<LibraryItemMeta[]> {
  await libraryWritesSettled(canvasId)
  return db.select().from(t.libraryItemMeta).where(eq(t.libraryItemMeta.canvasId, canvasId))
}

/** A duplicated library keeps what people curated. */
export async function copyItemMeta(fromCanvasId: string, toCanvasId: string): Promise<void> {
  const rows = await loadItemMeta(fromCanvasId)
  if (!rows.length) return
  await libraryOp(
    toCanvasId,
    'library_item_meta',
    async () => {
      await db
        .insert(t.libraryItemMeta)
        .values(rows.map((row) => ({ ...row, canvasId: toCanvasId })))
        .onConflictDoNothing()
    },
    writeSlot('library_item_meta', toCanvasId),
  )
}

/* ---- library curation jobs (server/libraryCuration.ts) ---- */

const curationWrites = new Map<string, Promise<unknown>>()

/** `writeRow` leaves the same row however often it runs; writes of one
 *  curation job, replays included, run in order, a newer one last. */
function queueCuration(jobId: string, writeRow: () => Promise<void>): Promise<void> {
  const previous = curationWrites.get(jobId) ?? Promise.resolve()
  const done = previous.catch(() => {}).then(writeRow)
  curationWrites.set(jobId, done)
  const release = () => {
    if (curationWrites.get(jobId) === done) curationWrites.delete(jobId)
  }
  void done.then(release, release)
  return done
}

/** Write a curation job; writes of one job run in order, a newer one last. */
export function saveCuration(job: CurationJob): Promise<void> {
  const row = {
    id: job.id,
    ownerId: job.ownerId,
    status: job.status,
    job,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
  }
  const writeRow = async () => {
    await db.insert(t.libraryCurations).values(row).onConflictDoUpdate({ target: t.libraryCurations.id, set: row })
  }
  const slot = writeSlot('library_curations', job.id)
  const replay = () => queueCuration(job.id, writeRow)
  if (writesSealed()) {
    blockWrite('library_curations', replay, slot)
    return Promise.resolve()
  }
  return tracked(queueCuration(job.id, writeRow), replay, slot).catch(() => {})
}

export async function loadCurations(): Promise<CurationJob[]> {
  const rows = await db.select().from(t.libraryCurations)
  return rows.map((row) => row.job)
}
