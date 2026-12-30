import { env } from './env.ts'
import { RUST_CANVAS_OFF } from './canvasOwnerMode.ts'
import express from 'express'
import { and, eq, inArray } from 'drizzle-orm'
import { nanoid } from 'nanoid'
import { db } from './db/index.ts'
import { inOrder, swallow, waitedFor, writeSlot, WRITE_TURN_MS } from './db/writeLog.ts'
import * as t from './db/schema.ts'
import * as authSchema from './db/auth-schema.ts'
import { store } from './store.ts'
import { canvasChanged, readsVersions } from './canvasVersions.ts'
import * as billing from './billing.ts'
import { mailerConfigured, sendMail } from './mailer.ts'
import { dropWorkspaceFonts } from './fonts.ts'
import { notifyUsers } from './userEvents.ts'
import {
  acceptWorkspaceInviteInRust,
  actWorkspaceInRust,
  addWorkspaceMemberInRust,
  deleteWorkspaceInviteInRust,
  removeWorkspaceMemberInRust,
  rustOwnsWorkspaces,
  setWorkspaceCustomerInRust,
  setWorkspaceSeatsInRust,
  workspacesAway,
  writeWorkspaceBillingInRust,
} from './rustOwned.ts'
import { avatarUrl } from '../shared/avatar.ts'
import { isBillingInterval, isWorkspaceActive } from '../shared/billing.ts'
import type { BillingInterval, WorkspaceStatus } from '../shared/billing.ts'
import { isWorkspaceRole } from '../shared/types.ts'
import { parseFrameStatuses, type FrameStatus } from '../shared/frameStatuses.ts'
import {
  forgetFrameStatuses,
  frameStatusesOf,
  hasCustomFrameStatuses,
  rememberFrameStatuses,
} from './frameStatusLists.ts'
import type {
  WorkspaceDetail,
  WorkspaceInvite,
  WorkspaceMember,
  WorkspaceRole,
  WorkspaceSummary,
} from '../shared/types.ts'

/**
 * Shared workspaces: the org-level home for canvases. Membership is the
 * whole access model — a member opens every canvas in the workspace — so the
 * membership index lives in memory next to the canvases (canAccessCanvas
 * runs on every request and every MCP call) and is written through to the
 * database the way the store does it.
 *
 * Paid: with Stripe configured (server/billing.ts) a workspace must hold a
 * live per-seat subscription before it can GROW — create canvases, invite,
 * take canvases in. Its existing canvases stay reachable whatever the
 * subscription does; a lapsed card never locks a team out of its work.
 * Without Stripe every workspace is active.
 */

export interface WorkspaceRecord {
  id: string
  name: string
  ownerId: string
  status: WorkspaceStatus
  plan: 'team' | null
  interval: BillingInterval | null
  seats: number
  stripeCustomerId: string | null
  stripeSubscriptionId: string | null
  currentPeriodEnd: number | null
  cancelAtPeriodEnd: boolean
  billingEventAt: number | null
  /** its frame statuses; null uses the defaults */
  frameStatuses: FrameStatus[] | null
  createdAt: number
  updatedAt: number
}

interface Membership {
  role: WorkspaceRole
  addedAt: number
}

const records = new Map<string, WorkspaceRecord>()
/** workspaceId -> userId -> membership */
const members = new Map<string, Map<string, Membership>>()

const ORIGIN = env.BETTER_AUTH_URL

const workspaceWrites = new Map<string, Promise<void>>()

function inWorkspaceWriteOrder<T>(keys: string[], write: () => Promise<T>, waitMs?: number): Promise<T> {
  const prior = Promise.all(keys.map((key) => workspaceWrites.get(key)))
  let expired = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const result = prior.then(() => {
    clearTimeout(timer)
    if (expired) throw new Error('workspace write is still pending')
    return write()
  })
  const tail = result.then(
    () => {},
    () => {},
  )
  for (const key of keys) workspaceWrites.set(key, tail)
  void tail.then(() => {
    for (const key of keys) if (workspaceWrites.get(key) === tail) workspaceWrites.delete(key)
  })
  if (waitMs === undefined) return result
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      expired = true
      reject(new Error('workspace write is still pending'))
    }, waitMs)
  })
  return Promise.race([result, timeout])
}

const workspaceKey = (id: string) => `workspace:${id}`
const accountKey = (id: string) => `account:${id}`

const joiningWorkspaces = new Map<string, Set<Promise<void>>>()
const deletingWorkspaceAccounts = new Set<string>()
const recoveringWorkspaceAccounts = new Set<string>()
const pendingAccountWorkspaces = new Map<string, Set<symbol>>()
const joinsAfterRecovery = new Map<string, Map<string, () => Promise<unknown>>>()
const workspaceDeletionPending = 'workspace account deletion is still pending, try again'

class WorkspaceDeletionPending extends Error {
  constructor() {
    super(workspaceDeletionPending)
  }
}

function ensureWorkspaceWritable(id: string): void {
  if (pendingAccountWorkspaces.has(id)) throw new WorkspaceDeletionPending()
}

function writeMembership<T>(
  userId: string,
  workspaceId: string,
  write: () => Promise<T>,
  accountDeleting: T,
  deferred?: { key: string; join: () => Promise<unknown> },
): Promise<T> {
  if (recoveringWorkspaceAccounts.has(userId)) return Promise.reject(new WorkspaceDeletionPending())
  if (deletingWorkspaceAccounts.has(userId)) return Promise.resolve(accountDeleting)
  const result = inWorkspaceWriteOrder([workspaceKey(workspaceId)], async () => {
    if (deferred && pendingAccountWorkspaces.has(workspaceId)) {
      const joins = joinsAfterRecovery.get(workspaceId) ?? new Map<string, () => Promise<unknown>>()
      joins.set(deferred.key, deferred.join)
      joinsAfterRecovery.set(workspaceId, joins)
      return accountDeleting
    }
    ensureWorkspaceWritable(workspaceId)
    return write()
  })
  const done = result.then(
    () => {},
    () => {},
  )
  const pending = joiningWorkspaces.get(userId) ?? new Set<Promise<void>>()
  pending.add(done)
  joiningWorkspaces.set(userId, pending)
  void done.then(() => {
    pending.delete(done)
    if (!pending.size) joiningWorkspaces.delete(userId)
  })
  return result
}

/** Drain only the departing account and the workspaces it can write. */
export function inAccountWorkspaceWriteOrder<T>(
  userId: string,
  write: () => Promise<T>,
  recoveringWorkspaceIds?: string[],
): Promise<T> {
  return inWorkspaceWriteOrder(
    [accountKey(userId)],
    async () => {
      deletingWorkspaceAccounts.add(userId)
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([
          Promise.all(joiningWorkspaces.get(userId) ?? []),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error('workspace membership write is still pending')), WRITE_TURN_MS)
          }),
        ])
        clearTimeout(timer)
        const ids = recoveringWorkspaceIds ?? workspaceIdsFor(userId)
        return await inWorkspaceWriteOrder(
          ids.map(workspaceKey),
          () => {
            if (!recoveringWorkspaceIds) {
              for (const id of ids) ensureWorkspaceWritable(id)
            }
            return write()
          },
          WRITE_TURN_MS,
        )
      } finally {
        clearTimeout(timer)
        deletingWorkspaceAccounts.delete(userId)
      }
    },
    WRITE_TURN_MS,
  )
}

/** `write` leaves the same rows however often it runs. */
function save(workspaceId: string, write: () => Promise<unknown>, keys: string | readonly string[]) {
  swallow(
    inWorkspaceWriteOrder([workspaceKey(workspaceId)], () => inOrder(workspaceId, write)),
    write,
    keys,
    workspaceId,
  )
}

const rowKey = (workspaceId: string, column: string) => writeSlot('workspaces', workspaceId, 'row', column)
const memberSlot = (workspaceId: string, userId: string) => writeSlot('workspaces', workspaceId, 'member', userId)
const memberRoleSlot = (workspaceId: string, userId: string) =>
  writeSlot('workspaces', workspaceId, 'member', userId, 'role')

export type WorkspaceTx = Parameters<Parameters<typeof db.transaction>[0]>[0]

/**
 * A workspace is gone: its canvases leave the workspace, and those only its
 * departing owner could reach go with it. A canvas shared with someone else
 * stays with them, with the owner removed from its members.
 */
function detachWorkspaceCanvases(workspaceId: string, ownerId: string): void {
  const detached = canvasIdsOfWorkspace(workspaceId)
  store.detachWorkspace(workspaceId)
  for (const canvasId of detached) {
    const canvas = store.getCanvas(canvasId)
    if (!canvas) continue
    const others = (canvas.memberIds ?? []).filter((id) => id !== ownerId)
    if (canvas.ownerId === ownerId && others.length === 0) {
      store.deleteCanvas(canvasId)
      continue
    }
    store.removeMember(canvasId, ownerId)
  }
}

interface WorkspaceState {
  records: Map<string, WorkspaceRecord>
  members: Map<string, Map<string, Membership>>
}

async function readWorkspaceState(): Promise<WorkspaceState> {
  const [rows, memberRows] = await Promise.all([db.select().from(t.workspaces), db.select().from(t.workspaceMembers)])
  const nextRecords = new Map<string, WorkspaceRecord>()
  const nextMembers = new Map<string, Map<string, Membership>>()
  for (const r of rows) {
    const frameStatuses = storedStatuses(r.frameStatuses)
    nextRecords.set(r.id, {
      id: r.id,
      name: r.name,
      ownerId: r.ownerId,
      status: r.status as WorkspaceStatus,
      plan: r.plan === 'team' ? 'team' : null,
      interval: isBillingInterval(r.interval) ? r.interval : null,
      seats: r.seats,
      stripeCustomerId: r.stripeCustomerId,
      stripeSubscriptionId: r.stripeSubscriptionId,
      currentPeriodEnd: r.currentPeriodEnd,
      cancelAtPeriodEnd: r.cancelAtPeriodEnd,
      billingEventAt: r.billingEventAt,
      frameStatuses,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
    })
  }
  for (const m of memberRows) {
    if (!nextRecords.has(m.workspaceId) || !isWorkspaceRole(m.role)) continue
    let map = nextMembers.get(m.workspaceId)
    if (!map) nextMembers.set(m.workspaceId, (map = new Map()))
    map.set(m.userId, { role: m.role, addedAt: m.addedAt })
  }
  return { records: nextRecords, members: nextMembers }
}

function installWorkspaceState(next: WorkspaceState): void {
  records.clear()
  members.clear()
  forgetFrameStatuses()
  for (const [id, record] of next.records) {
    records.set(id, record)
    if (record.frameStatuses) rememberFrameStatuses(id, record.frameStatuses)
  }
  for (const [id, map] of next.members) members.set(id, map)
}

export async function hydrateWorkspaces(): Promise<void> {
  installWorkspaceState(await readWorkspaceState())
}

/** A stored list read back; one that no longer parses (hand-edited) is the defaults. */
function storedStatuses(raw: unknown): FrameStatus[] | null {
  if (raw == null) return null
  const parsed = parseFrameStatuses(raw)
  return typeof parsed === 'string' ? null : parsed
}

function membersOf(workspaceId: string): Map<string, Membership> {
  let map = members.get(workspaceId)
  if (!map) members.set(workspaceId, (map = new Map()))
  return map
}

/** Its members or its frame statuses changed, and so did what its canvases
 *  answer (./canvasVersions.ts). In the same turn as the change. */
function canvasesChanged(workspaceId: string): void {
  for (const canvas of store.allCanvases()) if (canvas.workspaceId === workspaceId) canvasChanged(canvas.id)
}

function canvasIdsOfWorkspace(workspaceId: string): string[] {
  const ids: string[] = []
  for (const canvas of store.allCanvases()) if (canvas.workspaceId === workspaceId) ids.push(canvas.id)
  return ids
}

/* Registered at boot (server/index.ts): the open rooms of these canvases
   re-read who may stay in them. */
let accessChanged: (canvasIds: string[]) => void = () => {}

export function onCanvasesAccessChanged(listener: (canvasIds: string[]) => void) {
  accessChanged = listener
}

function membersChanged(workspaceId: string): void {
  canvasesChanged(workspaceId)
  accessChanged(canvasIdsOfWorkspace(workspaceId))
}

/* ---- reads ---- */

export function getWorkspace(id: string): WorkspaceRecord | undefined {
  return records.get(id)
}

export function isWorkspaceMember(workspaceId: string, userId: string | undefined): boolean {
  return !!userId && !!members.get(workspaceId)?.has(userId)
}

export function roleOf(workspaceId: string, userId: string | undefined): WorkspaceRole | undefined {
  return userId ? members.get(workspaceId)?.get(userId)?.role : undefined
}

const RANK: Record<WorkspaceRole, number> = { member: 0, admin: 1, owner: 2 }

export function hasRole(workspaceId: string, userId: string | undefined, atLeast: WorkspaceRole): boolean {
  const role = roleOf(workspaceId, userId)
  return !!role && RANK[role] >= RANK[atLeast]
}

/** Every member of a workspace — the people a workspace canvas is shared with. */
export function workspaceMemberIds(workspaceId: string): string[] {
  return [...(members.get(workspaceId)?.keys() ?? [])]
}

export function workspaceIdsFor(userId: string): string[] {
  const ids: string[] = []
  for (const [id, map] of members) if (map.has(userId)) ids.push(id)
  return ids
}

/** Everything the dashboard lists for a user: personal, invited, and every
 *  canvas of every workspace they belong to. */
export function canvasesFor(userId: string) {
  return store.listCanvases(userId, workspaceIdsFor(userId))
}

/** May members grow this workspace right now? */
export function isActive(ws: WorkspaceRecord): boolean {
  return !billing.billingEnabled() || isWorkspaceActive(ws.status)
}

/** Where a copy of a canvas goes for this user: the source's workspace when
 *  they are a member of it and it may still take canvases, otherwise their
 *  personal space (undefined). The duplicate route and MCP `duplicate_canvas`. */
export function copyWorkspaceFor(source: { workspaceId?: string }, userId: string): string | undefined {
  const ws = source.workspaceId ? getWorkspace(source.workspaceId) : undefined
  return ws && isWorkspaceMember(ws.id, userId) && isActive(ws) ? ws.id : undefined
}

/** 'team' when the user belongs to at least one live paid workspace. */
export function planFor(userId: string): 'free' | 'team' {
  if (!billing.billingEnabled()) return 'free'
  for (const id of workspaceIdsFor(userId)) {
    const ws = records.get(id)
    if (ws && isWorkspaceActive(ws.status)) return 'team'
  }
  return 'free'
}

export function summaryFor(ws: WorkspaceRecord, viewerId: string): WorkspaceSummary {
  return {
    id: ws.id,
    name: ws.name,
    ownerId: ws.ownerId,
    role: roleOf(ws.id, viewerId) ?? 'member',
    status: ws.status,
    active: isActive(ws),
    plan: ws.plan,
    interval: ws.interval,
    seats: ws.seats,
    memberCount: members.get(ws.id)?.size ?? 0,
    canvasCount: store.countWorkspaceCanvases(ws.id),
    ...(ws.currentPeriodEnd ? { currentPeriodEnd: ws.currentPeriodEnd } : {}),
    cancelAtPeriodEnd: ws.cancelAtPeriodEnd,
    frameStatuses: frameStatusesOf(ws.id),
    frameStatusesCustom: hasCustomFrameStatuses(ws.id),
    createdAt: ws.createdAt,
    updatedAt: ws.updatedAt,
  }
}

/** Every workspace on the instance, for the admin's default-workspace pick. */
export function listAll(): { id: string; name: string; memberCount: number }[] {
  return [...records.values()]
    .sort((a, b) => a.createdAt - b.createdAt)
    .map((ws) => ({ id: ws.id, name: ws.name, memberCount: members.get(ws.id)?.size ?? 0 }))
}

export function listFor(userId: string): WorkspaceSummary[] {
  return workspaceIdsFor(userId)
    .map((id) => records.get(id))
    .filter((ws): ws is WorkspaceRecord => !!ws)
    .sort((a, b) => a.createdAt - b.createdAt)
    .map((ws) => summaryFor(ws, userId))
}

/* ---- writes ---- */

export function createWorkspace(name: string, ownerId: string): Promise<WorkspaceRecord> {
  return inWorkspaceWriteOrder([accountKey(ownerId)], async () => {
    if (recoveringWorkspaceAccounts.has(ownerId)) throw new WorkspaceDeletionPending()
    if (!(await accountExists(ownerId))) throw new Error('workspace owner no longer exists')
    const now = Date.now()
    const ws: WorkspaceRecord = {
      id: nanoid(10),
      name,
      ownerId,
      status: 'inactive',
      plan: null,
      interval: null,
      seats: 0,
      stripeCustomerId: null,
      stripeSubscriptionId: null,
      currentPeriodEnd: null,
      cancelAtPeriodEnd: false,
      billingEventAt: null,
      frameStatuses: null,
      createdAt: now,
      updatedAt: now,
    }
    records.set(ws.id, ws)
    membersOf(ws.id).set(ownerId, { role: 'owner', addedAt: now })
    save(
      ws.id,
      () =>
        db.transaction(async (tx) => {
          await tx.insert(t.workspaces).values(ws).onConflictDoNothing()
          await tx
            .insert(t.workspaceMembers)
            .values({ workspaceId: ws.id, userId: ownerId, role: 'owner', addedBy: ownerId, addedAt: now })
            .onConflictDoNothing()
        }),
      [writeSlot('workspaces', ws.id, 'row'), memberSlot(ws.id, ownerId)],
    )
    return ws
  })
}

/* Who hears that a workspace's frame statuses changed: its open canvases,
   through the room (registered at boot, server/index.ts). */
let statusesChanged: (workspaceId: string) => void = () => {}

export function onFrameStatusesChanged(listener: (workspaceId: string) => void) {
  statusesChanged = listener
}

/** Set the workspace's frame statuses, or go back to the defaults (null).
 *  Frames whose status is gone from the list read as the first status of
 *  their category (shared/frameStatuses.ts), so nothing is rewritten. */
export function setFrameStatuses(id: string, statuses: FrameStatus[] | null): WorkspaceRecord | undefined {
  const ws = records.get(id)
  if (!ws) return undefined
  ws.frameStatuses = statuses
  ws.updatedAt = Date.now()
  rememberFrameStatuses(id, statuses)
  save(
    id,
    () =>
      db.update(t.workspaces).set({ frameStatuses: statuses, updatedAt: ws.updatedAt }).where(eq(t.workspaces.id, id)),
    [rowKey(id, 'frameStatuses'), rowKey(id, 'updatedAt')],
  )
  canvasesChanged(id)
  statusesChanged(id)
  return ws
}

export function renameWorkspace(id: string, name: string): WorkspaceRecord | undefined {
  const ws = records.get(id)
  if (!ws) return undefined
  ws.name = name
  ws.updatedAt = Date.now()
  save(id, () => db.update(t.workspaces).set({ name, updatedAt: ws.updatedAt }).where(eq(t.workspaces.id, id)), [
    rowKey(id, 'name'),
    rowKey(id, 'updatedAt'),
  ])
  return ws
}

/** Tear a workspace down: its canvases return to their owners' personal
 *  spaces (nothing is deleted), its subscription is canceled on Stripe. */
async function deleteWorkspace(id: string): Promise<void> {
  /* Rust detaches canvases itself in owner mode; Node must not remove a
     workspace row without them. */
  if (env.CANVAS_OWNER === 'rust') throw new Error(RUST_CANVAS_OFF)
  const ws = records.get(id)
  if (!ws) return
  if (billing.billingEnabled()) await billing.cancelSubscription(ws)
  await waitedFor(
    id,
    () =>
      db.transaction(async (tx) => {
        await tx.delete(t.workspaceMembers).where(eq(t.workspaceMembers.workspaceId, id))
        await tx.delete(t.workspaceInvites).where(eq(t.workspaceInvites.workspaceId, id))
        await tx.delete(t.workspaces).where(eq(t.workspaces.id, id))
      }),
    undefined,
    writeSlot('workspaces', id),
  )
  const detached = canvasIdsOfWorkspace(id)
  store.detachWorkspace(id)
  records.delete(id)
  const former = [...(members.get(id)?.keys() ?? [])]
  members.delete(id)
  rememberFrameStatuses(id, null)
  accessChanged(detached)
  notifyUsers(former, { type: 'canvases' })
  await dropWorkspaceFonts(id)
}

/** Mirror a Stripe subscription onto the row. The one place billing state
 *  changes — the webhook and the post-checkout sync both land here.
 *
 *  Durable before it answers: the webhook must not acknowledge an event
 *  whose write failed (Stripe would never retry it). Ordered: Stripe does
 *  not promise delivery order, so an event older than the last one applied
 *  is dropped rather than rolling a cancellation back to active. Single:
 *  if a different, still-live subscription was on file — two checkouts
 *  completed — the older one is cancelled so nobody is billed twice. */
const billingChains = new Map<string, Promise<unknown>>()

export function applySubscription(
  id: string,
  patch: billing.SubscriptionPatch,
): Promise<{ ws: WorkspaceRecord; applied: boolean } | undefined> {
  /* one at a time per workspace: two overlapping webhooks (or a webhook and
     the post-checkout sync) must not both pass the ordering check on the
     same stale state */
  const next = (billingChains.get(id) ?? Promise.resolve()).then(
    () => applySubscriptionNow(id, patch),
    () => applySubscriptionNow(id, patch),
  )
  billingChains.set(id, next)
  return next
}

async function applySubscriptionNow(
  id: string,
  patch: billing.SubscriptionPatch,
): Promise<{ ws: WorkspaceRecord; applied: boolean } | undefined> {
  const ws = records.get(id)
  if (!ws) return undefined
  /* the ordering guard holds across subscriptions too: a delayed event for
     the subscription this workspace already left must not overwrite the
     current one — or, worse, cancel it as "superseded" */
  if (ws.billingEventAt !== null && patch.billingEventAt < ws.billingEventAt) {
    return { ws, applied: false }
  }
  const sameSubscription = ws.stripeSubscriptionId === patch.stripeSubscriptionId
  const superseded =
    !sameSubscription && ws.stripeSubscriptionId && isWorkspaceActive(ws.status) ? ws.stripeSubscriptionId : null
  const updatedAt = Date.now()
  if (rustOwnsWorkspaces()) await writeWorkspaceBillingInRust(id, { ...patch, updatedAt })
  else
    await db
      .update(t.workspaces)
      .set({ ...patch, updatedAt })
      .where(eq(t.workspaces.id, id))
  const current = records.get(id) ?? ws
  Object.assign(current, patch, { updatedAt })
  if (superseded) {
    console.warn(
      `[billing] workspace ${id} moved to subscription ${patch.stripeSubscriptionId}; cancelling ${superseded}`,
    )
    billing.cancelSubscriptionById(superseded).catch((err) => console.error('[billing] cancel superseded failed', err))
  }
  return { ws: current, applied: true }
}

export function setCustomer(id: string, stripeCustomerId: string): void {
  const ws = records.get(id)
  if (!ws || ws.stripeCustomerId === stripeCustomerId) return
  ws.stripeCustomerId = stripeCustomerId
  if (rustOwnsWorkspaces()) {
    setWorkspaceCustomerInRust(id, stripeCustomerId).catch((err: unknown) =>
      console.error(`[billing] customer not saved for workspace ${id}`, err),
    )
  } else {
    save(id, () => db.update(t.workspaces).set({ stripeCustomerId }).where(eq(t.workspaces.id, id)), [
      rowKey(id, 'customer'),
    ])
  }
}

/** Keep Stripe's quantity equal to the member count, in the background:
 *  seat changes must never make the invite itself fail. One chain per
 *  workspace, and the count is read when the update runs, not when it was
 *  queued — so a burst of adds and removes settles on the real number
 *  instead of whichever request finished last. */
const seatChains = new Map<string, Promise<void>>()

function reconcileSeats(ws: WorkspaceRecord): void {
  if (!billing.billingEnabled() || !ws.stripeSubscriptionId) return
  const run = async () => {
    const seats = members.get(ws.id)?.size ?? 0
    if (!records.has(ws.id)) return // deleted while queued
    await billing.syncSeats(ws, seats)
    if (ws.seats !== seats) {
      ws.seats = seats
      if (rustOwnsWorkspaces()) await setWorkspaceSeatsInRust(ws.id, seats)
      else await db.update(t.workspaces).set({ seats }).where(eq(t.workspaces.id, ws.id))
    }
  }
  const next = (seatChains.get(ws.id) ?? Promise.resolve())
    .then(run)
    .catch((err) => console.error(`[billing] seat sync failed for workspace ${ws.id}`, err))
  seatChains.set(ws.id, next)
}

export async function addMember(
  workspaceId: string,
  userId: string,
  role: WorkspaceRole,
  addedBy?: string,
  deferred?: { key: string; join: () => Promise<unknown> },
): Promise<boolean> {
  const addedAt = Date.now()
  if (rustOwnsWorkspaces()) {
    const actor = addedBy ?? records.get(workspaceId)?.ownerId
    return actor ? addWorkspaceMemberInRust(workspaceId, userId, role, actor, addedAt) : false
  }
  return writeMembership(
    userId,
    workspaceId,
    async () => {
      const ws = records.get(workspaceId)
      if (!ws || !hasRole(workspaceId, addedBy ?? ws.ownerId, 'admin') || !(await accountExists(userId))) return false
      const map = membersOf(workspaceId)
      if (map.has(userId)) return false
      await waitedFor(
        workspaceId,
        () =>
          db
            .insert(t.workspaceMembers)
            .values({ workspaceId, userId, role, addedBy: addedBy ?? ws.ownerId, addedAt })
            .onConflictDoNothing(),
        undefined,
        memberSlot(workspaceId, userId),
      )
      map.set(userId, { role, addedAt })
      membersChanged(workspaceId)
      reconcileSeats(ws)
      notifyUsers([userId], { type: 'canvases' })
      return true
    },
    false,
    deferred,
  )
}

/** A new account joins the instance's default workspace (Admin → Sign-in)
 *  as a member. Nothing to do without one, with one that cannot grow
 *  (billing), or for someone already in it. */
export async function joinDefaultWorkspace(userId: string, workspaceId: string | null): Promise<boolean> {
  if (!workspaceId) return false
  const ws = records.get(workspaceId)
  if (!ws) return false
  if (!isActive(ws)) {
    console.warn(`[workspaces] default workspace ${ws.name} is inactive — ${userId} not added`)
    return false
  }
  try {
    return await addMember(workspaceId, userId, 'member', undefined, {
      key: `default:${userId}`,
      join: () => joinDefaultWorkspace(userId, workspaceId),
    })
  } catch (err) {
    console.error(`[workspaces] default workspace ${ws.name} not joined by ${userId}`, err)
    return false
  }
}

async function setRole(workspaceId: string, userId: string, role: WorkspaceRole): Promise<boolean> {
  const entry = members.get(workspaceId)?.get(userId)
  if (!entry) return false
  await waitedFor(
    workspaceId,
    () =>
      db
        .update(t.workspaceMembers)
        .set({ role })
        .where(and(eq(t.workspaceMembers.workspaceId, workspaceId), eq(t.workspaceMembers.userId, userId))),
    undefined,
    memberRoleSlot(workspaceId, userId),
  )
  entry.role = role
  return true
}

/** Unlike an add or a role change, a revocation is durable before it
 *  answers: one that only reached memory would quietly come back at the
 *  next restart, with the member's access to every workspace canvas. */
export async function removeMember(workspaceId: string, userId: string): Promise<boolean> {
  if (rustOwnsWorkspaces()) return removeWorkspaceMemberInRust(workspaceId, userId)
  return inWorkspaceWriteOrder([workspaceKey(workspaceId)], () => {
    ensureWorkspaceWritable(workspaceId)
    return removeMemberNow(workspaceId, userId)
  })
}

async function removeMemberNow(workspaceId: string, userId: string): Promise<boolean> {
  const ws = records.get(workspaceId)
  const map = members.get(workspaceId)
  if (!ws || !map?.has(userId)) return false
  if (userId === ws.ownerId) {
    const successor = [...map.entries()]
      .filter(([id]) => id !== userId)
      .sort((a, b) => RANK[b[1].role] - RANK[a[1].role] || a[1].addedAt - b[1].addedAt || a[0].localeCompare(b[0]))[0]
    if (!successor) {
      const owned = store
        .allCanvases()
        .filter(
          (canvas) => canvas.workspaceId === workspaceId && canvas.ownerId === userId && !canvas.memberIds?.length,
        )
        .map((canvas) => canvas.id)
      await deleteWorkspace(workspaceId)
      for (const canvasId of owned) store.deleteCanvas(canvasId)
      return true
    }
    const nextOwner = successor[0]
    await waitedFor(
      workspaceId,
      () =>
        db.transaction(async (tx) => {
          await tx
            .delete(t.workspaceMembers)
            .where(and(eq(t.workspaceMembers.workspaceId, workspaceId), eq(t.workspaceMembers.userId, userId)))
          await tx
            .update(t.workspaceMembers)
            .set({ role: 'owner' })
            .where(and(eq(t.workspaceMembers.workspaceId, workspaceId), eq(t.workspaceMembers.userId, nextOwner)))
          await tx.update(t.workspaces).set({ ownerId: nextOwner }).where(eq(t.workspaces.id, workspaceId))
        }),
      undefined,
      [memberSlot(workspaceId, userId), memberRoleSlot(workspaceId, nextOwner), rowKey(workspaceId, 'ownerId')],
    )
    map.delete(userId)
    const promoted = map.get(nextOwner)
    if (promoted) promoted.role = 'owner'
    ws.ownerId = nextOwner
    membersChanged(workspaceId)
    reconcileSeats(ws)
    notifyUsers([userId], { type: 'canvases' })
    return true
  }
  await waitedFor(
    workspaceId,
    () =>
      db
        .delete(t.workspaceMembers)
        .where(and(eq(t.workspaceMembers.workspaceId, workspaceId), eq(t.workspaceMembers.userId, userId))),
    undefined,
    memberSlot(workspaceId, userId),
  )
  return forgetMemberLocally(workspaceId, userId)
}

/** Drop a membership from memory once its row went (account deletion). */
export function forgetMemberLocally(workspaceId: string, userId: string): boolean {
  const ws = records.get(workspaceId)
  const map = members.get(workspaceId)
  if (!ws || !map?.has(userId)) return false
  map.delete(userId)
  membersChanged(workspaceId)
  reconcileSeats(ws)
  notifyUsers([userId], { type: 'canvases' })
  return true
}

/* ---- invites for people without an account ---- */

async function createInvite(workspaceId: string, email: string, role: WorkspaceRole, invitedBy: string) {
  return inWorkspaceWriteOrder([workspaceKey(workspaceId)], async () => {
    ensureWorkspaceWritable(workspaceId)
    if (!hasRole(workspaceId, invitedBy, 'admin')) return
    const invite = { id: nanoid(12), workspaceId, email, role, invitedBy, createdAt: Date.now() }
    const [stored] = await db
      .insert(t.workspaceInvites)
      .values(invite)
      .onConflictDoUpdate({
        target: [t.workspaceInvites.workspaceId, t.workspaceInvites.email],
        set: { role, invitedBy, createdAt: invite.createdAt },
      })
      .returning({ id: t.workspaceInvites.id })
    return stored ? { ...invite, id: stored.id } : invite
  })
}

async function listInvites(workspaceId: string): Promise<WorkspaceInvite[]> {
  const rows = await db.select().from(t.workspaceInvites).where(eq(t.workspaceInvites.workspaceId, workspaceId))
  const inviterIds = [...new Set(rows.map((r) => r.invitedBy))]
  const names = await userRows(inviterIds)
  return rows
    .map((r) => ({
      id: r.id,
      email: r.email,
      role: isWorkspaceRole(r.role) ? r.role : 'member',
      invitedByName: names.get(r.invitedBy)?.name ?? 'someone',
      createdAt: r.createdAt,
    }))
    .sort((a, b) => b.createdAt - a.createdAt)
}

/** Invites can only be honoured for an address someone has proven they
 *  own. With a mailer that is email verification; without one nobody can
 *  ever verify, so in production such invites are refused up front (the
 *  same line ADMIN_EMAILS draws) and local development takes the address
 *  at face value. */
export function unknownEmailInvitesAllowed(): boolean {
  return mailerConfigured || !env.isProduction
}

/** Turn an invite into a membership: the member row and the invite's
 *  deletion land in one transaction, so a failed write leaves the invite
 *  to retry rather than a person with neither access nor an invite. */
async function acceptInvite(
  ws: WorkspaceRecord,
  userId: string,
  invite: { id: string; role: string; invitedBy: string },
): Promise<void> {
  const role: WorkspaceRole = isWorkspaceRole(invite.role) ? invite.role : 'member'
  const addedAt = Date.now()
  if (rustOwnsWorkspaces()) {
    await acceptWorkspaceInviteInRust(ws.id, invite.id, userId, role, invite.invitedBy, addedAt)
    return
  }
  await writeMembership(
    userId,
    ws.id,
    async () => {
      if (!records.has(ws.id) || !(await accountExists(userId))) return
      await waitedFor(
        ws.id,
        () =>
          db.transaction(async (tx) => {
            await tx
              .insert(t.workspaceMembers)
              .values({ workspaceId: ws.id, userId, role, addedBy: invite.invitedBy, addedAt })
              .onConflictDoNothing()
            await tx.delete(t.workspaceInvites).where(eq(t.workspaceInvites.id, invite.id))
          }),
        undefined,
        [memberSlot(ws.id, userId), writeSlot('workspaces', ws.id, 'invite', invite.id)],
      )
      const map = membersOf(ws.id)
      if (!map.has(userId)) {
        map.set(userId, { role, addedAt })
        membersChanged(ws.id)
        reconcileSeats(ws)
        notifyUsers([userId], { type: 'canvases' })
      }
    },
    undefined,
    {
      key: 'invites',
      join: async () => {
        const current = records.get(ws.id)
        if (current && isActive(current)) await acceptPendingInvitesFor(current)
      },
    },
  )
}

/** A new account with an invited email joins its workspaces on arrival.
 *  Called from the auth hooks — after email verification where a mailer
 *  exists, after signup in mailer-less development. An invite whose
 *  workspace cannot take members right now (no plan, lapsed) is kept, so
 *  reactivating the workspace does not lose the people it invited. */
export async function acceptInvites(userId: string, email: string): Promise<void> {
  const clean = email.trim().toLowerCase()
  const rows = await db.select().from(t.workspaceInvites).where(eq(t.workspaceInvites.email, clean))
  for (const invite of rows) {
    const ws = records.get(invite.workspaceId)
    if (!ws) {
      /* the workspace is gone; nothing to wait for */
      if (rustOwnsWorkspaces()) await deleteWorkspaceInviteInRust(invite.id)
      else await db.delete(t.workspaceInvites).where(eq(t.workspaceInvites.id, invite.id))
      continue
    }
    if (!isActive(ws)) continue
    await acceptInvite(ws, userId, invite)
  }
}

/** Reactivation catches up on invites whose people signed up meanwhile. */
async function acceptPendingInvitesFor(ws: WorkspaceRecord): Promise<void> {
  const rows = await db.select().from(t.workspaceInvites).where(eq(t.workspaceInvites.workspaceId, ws.id))
  if (!rows.length) return
  const users = await db
    .select({ id: authSchema.user.id, email: authSchema.user.email, emailVerified: authSchema.user.emailVerified })
    .from(authSchema.user)
    .where(
      inArray(
        authSchema.user.email,
        rows.map((r) => r.email),
      ),
    )
  for (const u of users) {
    if (mailerConfigured && !u.emailVerified) continue
    const invite = rows.find((r) => r.email === u.email)
    if (invite) await acceptInvite(ws, u.id, invite)
  }
}

async function accountExists(userId: string): Promise<boolean> {
  const [account] = await db
    .select({ id: authSchema.user.id })
    .from(authSchema.user)
    .where(eq(authSchema.user.id, userId))
  return Boolean(account)
}

async function userRows(ids: string[]) {
  const rows = ids.length
    ? await db
        .select({
          id: authSchema.user.id,
          name: authSchema.user.name,
          email: authSchema.user.email,
          image: authSchema.user.image,
        })
        .from(authSchema.user)
        .where(inArray(authSchema.user.id, ids))
    : []
  return new Map(rows.map((r) => [r.id, r]))
}

async function listMembers(workspaceId: string): Promise<WorkspaceMember[]> {
  const map = members.get(workspaceId) ?? new Map<string, Membership>()
  const users = await userRows([...map.keys()])
  return [...map]
    .map(([userId, m]) => ({
      userId,
      name: users.get(userId)?.name ?? 'Unknown',
      email: users.get(userId)?.email ?? '',
      image: avatarUrl(users.get(userId)?.image),
      role: m.role,
      addedAt: m.addedAt,
    }))
    .sort((a, b) => RANK[b.role] - RANK[a.role] || a.addedAt - b.addedAt)
}

async function detailFor(ws: WorkspaceRecord, viewerId: string): Promise<WorkspaceDetail> {
  const admin = hasRole(ws.id, viewerId, 'admin')
  const [memberList, invites] = await Promise.all([listMembers(ws.id), admin ? listInvites(ws.id) : []])
  return {
    ...summaryFor(ws, viewerId),
    members: memberList,
    invites,
    billing: { enabled: billing.billingEnabled(), portal: !!ws.stripeCustomerId },
  }
}

/* ------------------------------------------------------------------ */
/* Routes: /api/workspaces (behind the session gate in index.ts)       */
/* ------------------------------------------------------------------ */

export const workspacesRouter = express.Router()

function isWorkspaceMutation(method: string, url: string): boolean {
  const pathname = url.split('?')[0]!.replace(/\/$/, '')
  const parts = pathname
    .split('/')
    .filter(Boolean)
    .map((part) => part.toLowerCase())
  if (parts[0] !== 'api' || parts[1] !== 'workspaces') return false
  const rest = parts.slice(2)
  if (rest.length === 0) return method === 'POST'
  if (rest.length === 1) return method === 'PATCH' || method === 'DELETE'
  if (rest.length === 2) {
    return (rest[1] === 'frame-statuses' && method === 'PUT') || (rest[1] === 'members' && method === 'POST')
  }
  if (rest.length === 3) {
    return (
      (rest[1] === 'members' && (method === 'PATCH' || method === 'DELETE')) ||
      (rest[1] === 'invites' && method === 'DELETE')
    )
  }
  return false
}

workspacesRouter.use(async (req, res, next) => {
  if (workspacesAway()) return void res.status(503).json({ error: 'the server is not available, try again' })
  if (rustOwnsWorkspaces() && isWorkspaceMutation(req.method, req.originalUrl)) {
    try {
      const said = await actWorkspaceInRust(req.method, req.originalUrl, req.user!.id, req.body)
      res.status(said.status).set('Content-Type', 'application/json; charset=utf-8').send(said.body)
    } catch (err) {
      console.error('[workspaces] Rust did not answer', err)
      res.status(503).json({ error: 'the server is not available, try again' })
    }
    return
  }
  next()
})

/** 402 with a stable error code — every client surface turns this into the
 *  upgrade modal for that workspace. */
export function planRequired(res: express.Response, ws: WorkspaceRecord) {
  return res.status(402).json({
    error: 'workspace_plan_required',
    workspaceId: ws.id,
    message: `"${ws.name}" needs a Team plan before it can grow`,
  })
}

function requireWorkspace(req: express.Request, res: express.Response, id: string, atLeast: WorkspaceRole = 'member') {
  const ws = records.get(id)
  if (!ws || !isWorkspaceMember(id, req.user!.id)) {
    /* 404 for non-members: a workspace's existence is its members' business */
    res.status(404).json({ error: 'workspace not found' })
    return null
  }
  if (req.method !== 'GET' && req.method !== 'HEAD' && pendingAccountWorkspaces.has(id)) {
    res.status(503).json({ error: workspaceDeletionPending })
    return null
  }
  if (!hasRole(id, req.user!.id, atLeast)) {
    res.status(403).json({ error: `only workspace ${atLeast === 'owner' ? 'owners' : 'admins'} can do that` })
    return null
  }
  return ws
}

workspacesRouter.get('/', (req, res) => {
  res.json({ workspaces: listFor(req.user!.id), billing: { enabled: billing.billingEnabled() } })
})

workspacesRouter.post('/', async (req, res, next) => {
  const name = typeof req.body?.name === 'string' ? req.body.name.trim().slice(0, 80) : ''
  if (!name) return res.status(400).json({ error: 'name required' })
  try {
    const ws = await createWorkspace(name, req.user!.id)
    res.json(summaryFor(ws, req.user!.id))
  } catch (error) {
    next(error)
  }
})

workspacesRouter.get('/:id', async (req, res) => {
  const ws = requireWorkspace(req, res, req.params.id)
  if (!ws) return
  res.json(await detailFor(ws, req.user!.id))
})

workspacesRouter.patch('/:id', (req, res) => {
  const ws = requireWorkspace(req, res, req.params.id, 'admin')
  if (!ws) return
  const name = typeof req.body?.name === 'string' ? req.body.name.trim().slice(0, 80) : ''
  if (!name) return res.status(400).json({ error: 'name required' })
  renameWorkspace(ws.id, name)
  res.json(summaryFor(ws, req.user!.id))
})

/* The workspace's frame statuses: { statuses } replaces the list, { statuses:
   null } goes back to the defaults. Admins only. */
workspacesRouter.put('/:id/frame-statuses', (req, res) => {
  const ws = requireWorkspace(req, res, req.params.id, 'admin')
  if (!ws) return
  const raw: unknown = req.body?.statuses
  const statuses = raw === null ? null : parseFrameStatuses(raw)
  if (typeof statuses === 'string') return res.status(400).json({ error: statuses })
  setFrameStatuses(ws.id, statuses)
  res.json(summaryFor(ws, req.user!.id))
})

workspacesRouter.delete('/:id', async (req, res) => {
  try {
    await inWorkspaceWriteOrder([workspaceKey(req.params.id)], async () => {
      const ws = requireWorkspace(req, res, req.params.id, 'owner')
      if (!ws) return
      await deleteWorkspace(ws.id)
      res.json({ ok: true })
    })
  } catch (err) {
    if (err instanceof Error && err.message === RUST_CANVAS_OFF) {
      return res.status(503).json({ error: RUST_CANVAS_OFF })
    }
    console.error('[workspaces] delete failed', err)
    res.status(500).json({ error: 'could not delete the workspace — try again' })
  }
})

/* ---- members ---- */

workspacesRouter.post('/:id/members', async (req, res, next) => {
  const ws = requireWorkspace(req, res, req.params.id, 'admin')
  if (!ws) return
  if (!isActive(ws)) return planRequired(res, ws)
  const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : ''
  if (!email || !email.includes('@')) return res.status(400).json({ error: 'a valid email is required' })
  const role: WorkspaceRole = req.body?.role === 'admin' ? 'admin' : 'member'
  const [row] = await db
    .select({
      id: authSchema.user.id,
      name: authSchema.user.name,
      email: authSchema.user.email,
      image: authSchema.user.image,
    })
    .from(authSchema.user)
    .where(eq(authSchema.user.email, email))
  if (row) {
    try {
      if (!(await addMember(ws.id, row.id, role, req.user!.id)))
        return res.status(400).json({ error: 'already a member' })
    } catch (error) {
      return next(error)
    }
    const member: WorkspaceMember = {
      userId: row.id,
      name: row.name,
      email: row.email,
      image: avatarUrl(row.image),
      role,
      addedAt: Date.now(),
    }
    return res.json({ member })
  }
  if (!unknownEmailInvitesAllowed())
    return res.status(404).json({ error: 'no Diazo account with that email — ask them to sign up first' })
  let invite: Awaited<ReturnType<typeof createInvite>>
  try {
    invite = await createInvite(ws.id, email, role, req.user!.id)
  } catch (error) {
    return next(error)
  }
  if (!invite) return res.status(404).json({ error: 'workspace not found' })
  if (mailerConfigured) {
    sendMail({
      to: email,
      subject: `${req.user!.name} invited you to "${ws.name}" on Diazo`,
      text: `${req.user!.name} invited you to the "${ws.name}" workspace on Diazo.\n\nCreate an account with this email address and you'll be in:\n\n${ORIGIN}/\n`,
    }).catch((err) => console.error('[workspaces] invite email failed', err))
  }
  const pending: WorkspaceInvite = {
    id: invite.id,
    email,
    role,
    invitedByName: req.user!.name,
    createdAt: invite.createdAt,
  }
  res.json({ invite: pending, emailed: mailerConfigured })
})

workspacesRouter.patch('/:id/members/:userId', async (req, res, next) => {
  const role = req.body?.role
  try {
    await inWorkspaceWriteOrder([workspaceKey(req.params.id)], async () => {
      const ws = requireWorkspace(req, res, req.params.id, 'admin')
      if (!ws) return
      if (role !== 'admin' && role !== 'member') return res.status(400).json({ error: 'role must be admin or member' })
      if (req.params.userId === ws.ownerId) return res.status(400).json({ error: 'the owner keeps the owner role' })
      if (!(await setRole(ws.id, req.params.userId, role))) return res.status(404).json({ error: 'not a member' })
      res.json({ ok: true })
    })
  } catch (error) {
    next(error)
  }
})

workspacesRouter.delete('/:id/members/:userId', async (req, res, next) => {
  try {
    await inWorkspaceWriteOrder([workspaceKey(req.params.id)], async () => {
      const ws = requireWorkspace(req, res, req.params.id)
      if (!ws) return
      const target = req.params.userId
      const self = target === req.user!.id
      if (!self && !hasRole(ws.id, req.user!.id, 'admin'))
        return res.status(403).json({ error: 'only workspace admins can remove people' })
      if (target === ws.ownerId)
        return res
          .status(400)
          .json({ error: self ? 'delete the workspace instead of leaving it' : 'the owner cannot be removed' })
      const removed = rustOwnsWorkspaces()
        ? await removeWorkspaceMemberInRust(ws.id, target)
        : await removeMemberNow(ws.id, target)
      if (!removed) return res.status(404).json({ error: 'not a member' })
      res.json({ ok: true })
    })
  } catch (error) {
    next(error)
  }
})

workspacesRouter.delete('/:id/invites/:inviteId', async (req, res, next) => {
  try {
    await inWorkspaceWriteOrder([workspaceKey(req.params.id)], async () => {
      const ws = requireWorkspace(req, res, req.params.id, 'admin')
      if (!ws) return
      await db
        .delete(t.workspaceInvites)
        .where(and(eq(t.workspaceInvites.workspaceId, ws.id), eq(t.workspaceInvites.id, req.params.inviteId)))
      res.json({ ok: true })
    })
  } catch (error) {
    next(error)
  }
})

/* ---- billing: hosted Stripe pages, and the mirror ---- */

/* The owner pays: the Stripe customer is theirs, and only they can start or
   manage a subscription. Admins run the people list; the bill is not theirs
   to move under their own name. */
workspacesRouter.post('/:id/billing/checkout', async (req, res) => {
  const ws = requireWorkspace(req, res, req.params.id, 'owner')
  if (!ws) return
  if (!billing.billingEnabled()) return res.status(400).json({ error: 'billing is not configured on this server' })
  const interval = req.body?.interval
  if (!isBillingInterval(interval)) return res.status(400).json({ error: 'interval must be month or year' })
  /* one subscription per workspace: a second checkout would bill twice
     while only the last one is on file */
  if (ws.stripeSubscriptionId && isWorkspaceActive(ws.status))
    return res.status(409).json({ error: 'this workspace already has a plan — change it from the billing portal' })
  try {
    const customerId = await billing.ensureCustomer(ws, req.user!.email)
    setCustomer(ws.id, customerId)
    const seats = members.get(ws.id)?.size ?? 1
    const url = await billing.createCheckout({ ...ws, stripeCustomerId: customerId }, interval, seats)
    res.json({ url })
  } catch (err) {
    console.error('[billing] checkout failed', err)
    res.status(502).json({ error: err instanceof Error ? err.message : 'could not start checkout' })
  }
})

workspacesRouter.post('/:id/billing/portal', async (req, res) => {
  const ws = requireWorkspace(req, res, req.params.id, 'owner')
  if (!ws) return
  if (!billing.billingEnabled()) return res.status(400).json({ error: 'billing is not configured on this server' })
  if (!ws.stripeCustomerId) return res.status(400).json({ error: 'no billing account yet — choose a plan first' })
  try {
    res.json({ url: await billing.createPortal({ ...ws, stripeCustomerId: ws.stripeCustomerId }) })
  } catch (err) {
    console.error('[billing] portal failed', err)
    res.status(502).json({ error: 'could not open the billing portal' })
  }
})

/* The browser is back from Checkout: pull the subscription now rather than
   wait for the webhook, so the workspace unlocks on the page they land on. */
workspacesRouter.post('/:id/billing/sync', async (req, res) => {
  const ws = requireWorkspace(req, res, req.params.id, 'admin')
  if (!ws) return
  if (!billing.billingEnabled()) return res.json(summaryFor(ws, req.user!.id))
  const sessionId = typeof req.body?.sessionId === 'string' ? req.body.sessionId : undefined
  try {
    const patch = await billing.fetchSubscription(ws, sessionId)
    if (patch) {
      const result = await applySubscription(ws.id, patch)
      if (result?.applied && isActive(ws)) await acceptPendingInvitesFor(ws)
    }
    res.json(summaryFor(ws, req.user!.id))
  } catch (err) {
    console.error('[billing] sync failed', err)
    res.status(502).json({ error: 'could not read the subscription from Stripe' })
  }
})

const handleWorkspaceError: express.ErrorRequestHandler = (error, _req, res, next) => {
  if (error instanceof WorkspaceDeletionPending) {
    res.status(503).json({ error: error.message })
    return
  }
  next(error)
}
workspacesRouter.use(handleWorkspaceError)

/** Stripe → workspace row. Mounted outside the session gate in index.ts with
 *  the raw body (signatures are over the exact bytes). */
export async function handleStripeWebhook(req: express.Request, res: express.Response): Promise<void> {
  if (!billing.webhookConfigured()) {
    res.status(501).json({ error: 'webhook not configured' })
    return
  }
  let event
  try {
    event = billing.parseWebhook(req.body as Buffer, req.header('stripe-signature'))
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'bad signature' })
    return
  }
  try {
    const found = await billing.subscriptionFromEvent(event)
    if (found) {
      const result = await applySubscription(found.workspaceId, found.patch)
      if (result?.applied) {
        const { ws } = result
        console.log(`[billing] ${event.type}: workspace ${ws.id} → ${ws.status} (${ws.seats} seats)`)
        if (isActive(ws)) await acceptPendingInvitesFor(ws)
      } else if (result) {
        console.log(`[billing] ${event.type}: stale for workspace ${result.ws.id} — ignored`)
      }
    }
    res.json({ received: true })
  } catch (err) {
    /* a 5xx makes Stripe retry, which is what we want for a transient failure */
    console.error('[billing] webhook failed', err)
    res.status(500).json({ error: 'webhook handling failed' })
  }
}

/* ------------------------------------------------------------------ */
/* For the Rust server, under /internal/workspaces                     */
/* ------------------------------------------------------------------ */

/** The workspace rows Rust owns changed in Postgres: its memory here follows,
 *  and so do the open rooms, the canvases' versions and the live events. */
export const workspaceInternalRouter = express.Router()

/* mounted before the app's express.json */
workspaceInternalRouter.use(express.json({ limit: '1mb' }))

workspaceInternalRouter.use((req, res, next) => {
  if (!readsVersions(req.get('x-diazo-secret'))) return void res.status(404).end()
  next()
})

workspaceInternalRouter.get('/counts', (_req, res) => {
  const counts: Record<string, number> = {}
  for (const canvas of store.allCanvases()) {
    if (canvas.workspaceId) counts[canvas.workspaceId] = (counts[canvas.workspaceId] ?? 0) + 1
  }
  res.json({ counts })
})

/** Rust could not deliver an event: Node reads Postgres and restores memory and rooms. */
workspaceInternalRouter.post('/resync', async (req, res, next) => {
  try {
    const purgeOwnerId =
      typeof (req.body as { purgeOwnerId?: unknown } | undefined)?.purgeOwnerId === 'string'
        ? (req.body as { purgeOwnerId: string }).purgeOwnerId
        : undefined
    workspaceGeneration += 1
    await inWorkspaceOrder(() => resyncWorkspacesFromDb(purgeOwnerId))
    res.status(204).end()
  } catch (err) {
    next(err)
  }
})

/** Rust does an account purge: cancel the Stripe subscriptions of doomed workspaces first. */
workspaceInternalRouter.post('/:id/cancel-subscription', async (req, res) => {
  const body = (req.body ?? {}) as Record<string, unknown>
  const ws = {
    id: req.params.id,
    name: typeof body.name === 'string' ? body.name : '',
    stripeCustomerId: typeof body.stripeCustomerId === 'string' ? body.stripeCustomerId : null,
    stripeSubscriptionId: typeof body.stripeSubscriptionId === 'string' ? body.stripeSubscriptionId : null,
  }
  try {
    if (billing.billingEnabled()) await billing.cancelSubscription(ws)
    res.status(204).end()
  } catch (err) {
    console.error('[billing] subscription cancellation failed', err)
    res.status(500).json({ error: 'could not cancel the subscription' })
  }
})

/** Before Rust deletes the row: the subscription belongs to Stripe, not Postgres. */
workspaceInternalRouter.post('/:id/before-delete', async (req, res) => {
  const ws = records.get(req.params.id)
  try {
    if (ws && billing.billingEnabled()) await billing.cancelSubscription(ws)
    res.status(204).end()
  } catch (err) {
    console.error('[workspaces] delete failed', err)
    res.status(500).json({ error: 'could not delete the workspace — try again' })
  }
})

interface WorkspaceEvent {
  kind: string
  workspace?: Record<string, unknown>
  id?: string
  name?: string
  updatedAt?: number
  workspaceId?: string
  userId?: string
  role?: WorkspaceRole
  addedAt?: number
  frameStatuses?: FrameStatus[] | null
  previousOwnerId?: string
  purgeOwnerId?: string
  to?: string
  inviterName?: string
  workspaceName?: string
}

let workspaceGeneration = 0
let workspaceSerial: Promise<void> = Promise.resolve()

function inWorkspaceOrder<T>(work: () => Promise<T>): Promise<T> {
  const next = workspaceSerial.then(work, work)
  workspaceSerial = next.then(
    () => {},
    () => {},
  )
  return next
}

/** Account deletion wrote workspace rows in the same transaction as the user row. */
export type AccountWorkspaceChange =
  | { kind: 'deleted'; id: string }
  | { kind: 'owner-changed'; workspaceId: string; previousOwnerId: string; userId: string }
  | { kind: 'member-removed'; workspaceId: string; userId: string }

/** Keep writes away from ownership and memberships that may already have changed in Postgres. */
export function holdAccountWorkspaces(userId: string, workspaceIds: string[], token: symbol): () => void {
  recoveringWorkspaceAccounts.add(userId)
  for (const id of workspaceIds) {
    const pending = pendingAccountWorkspaces.get(id) ?? new Set<symbol>()
    pending.add(token)
    pendingAccountWorkspaces.set(id, pending)
  }
  return () => {
    recoveringWorkspaceAccounts.delete(userId)
    for (const id of workspaceIds) {
      const pending = pendingAccountWorkspaces.get(id)
      pending?.delete(token)
      if (pending?.size) continue
      pendingAccountWorkspaces.delete(id)
      const joins = joinsAfterRecovery.get(id)
      joinsAfterRecovery.delete(id)
      if (joins) void replayWorkspaceJoins(joins)
    }
  }
}

async function replayWorkspaceJoins(joins: Map<string, () => Promise<unknown>>): Promise<void> {
  for (const join of joins.values()) {
    try {
      await join()
    } catch (error) {
      console.error('[workspaces] could not finish a delayed join', error)
    }
  }
}

export function applyAccountWorkspaceChanges(changes: AccountWorkspaceChange[], refresh = false): Promise<void> {
  workspaceGeneration += 1
  return inWorkspaceOrder(async () => {
    for (const change of changes) {
      if (!refresh || change.kind !== 'owner-changed') {
        await applyWorkspaceEvent(change)
        continue
      }
      const [current] = await db
        .select({ ownerId: t.workspaces.ownerId })
        .from(t.workspaces)
        .where(eq(t.workspaces.id, change.workspaceId))
      if (current) await applyWorkspaceEvent({ ...change, userId: current.ownerId })
      else await applyWorkspaceEvent({ kind: 'deleted', id: change.workspaceId })
    }
  })
}

/** Rust starts again (or an event was missed): memory and rooms follow Postgres. */
async function resyncWorkspacesFromDb(purgeOwnerId?: string): Promise<void> {
  let generation = workspaceGeneration
  let snapshot = await readWorkspaceState()
  for (let retry = 0; retry < 3 && generation !== workspaceGeneration; retry += 1) {
    generation = workspaceGeneration
    snapshot = await readWorkspaceState()
  }
  const oldRecords = new Map(records)
  const oldMembers = new Map([...members].map(([id, map]) => [id, new Map(map)]))
  installWorkspaceState(snapshot)
  for (const id of oldRecords.keys()) {
    if (records.has(id)) continue
    const detached = canvasIdsOfWorkspace(id)
    const former = [...(oldMembers.get(id)?.keys() ?? [])]
    if (purgeOwnerId) detachWorkspaceCanvases(id, purgeOwnerId)
    else store.detachWorkspace(id)
    rememberFrameStatuses(id, null)
    if (detached.length) accessChanged(detached)
    if (former.length) notifyUsers(former, { type: 'canvases' })
    await dropWorkspaceFonts(id)
  }
  for (const [id, ws] of records) {
    const old = oldRecords.get(id)
    const oldMap = oldMembers.get(id) ?? new Map<string, Membership>()
    const newMap = members.get(id) ?? new Map<string, Membership>()
    const added = [...newMap.keys()].filter((userId) => !oldMap.has(userId))
    const removed = [...oldMap.keys()].filter((userId) => !newMap.has(userId))
    if (!old) {
      canvasesChanged(id)
      const ids = canvasIdsOfWorkspace(id)
      if (ids.length) accessChanged(ids)
      if (newMap.size) notifyUsers(newMap.keys(), { type: 'canvases' })
      reconcileSeats(ws)
      continue
    }
    if (added.length || removed.length) {
      canvasesChanged(id)
      const ids = canvasIdsOfWorkspace(id)
      if (ids.length) accessChanged(ids)
      notifyUsers([...added, ...removed], { type: 'canvases' })
      reconcileSeats(ws)
    }
    if (JSON.stringify(old.frameStatuses) !== JSON.stringify(ws.frameStatuses)) {
      canvasesChanged(id)
      statusesChanged(id)
    }
    if (old.ownerId !== ws.ownerId) notifyUsers(newMap.keys(), { type: 'canvases' })
  }
  const stale = [
    ...new Set(
      store
        .allCanvases()
        .map((canvas) => canvas.workspaceId)
        .filter((id): id is string => !!id && !records.has(id)),
    ),
  ]
  for (const id of stale) {
    const detached = canvasIdsOfWorkspace(id)
    if (purgeOwnerId) detachWorkspaceCanvases(id, purgeOwnerId)
    else store.detachWorkspace(id)
    if (detached.length) accessChanged(detached)
  }
}

async function applyWorkspaceEvent(event: WorkspaceEvent): Promise<void> {
  switch (event.kind) {
    case 'created': {
      const raw = event.workspace ?? {}
      const id = String(raw.id)
      const status = String(raw.status ?? 'inactive') as WorkspaceRecord['status']
      const plan = raw.plan === 'team' ? 'team' : null
      const interval = isBillingInterval(raw.interval) ? raw.interval : null
      const frameStatuses = storedStatuses(raw.frameStatuses)
      const record: WorkspaceRecord = {
        id,
        name: String(raw.name),
        ownerId: String(raw.ownerId),
        status,
        plan,
        interval,
        seats: Number(raw.seats ?? 0),
        stripeCustomerId: typeof raw.stripeCustomerId === 'string' ? raw.stripeCustomerId : null,
        stripeSubscriptionId: typeof raw.stripeSubscriptionId === 'string' ? raw.stripeSubscriptionId : null,
        currentPeriodEnd: typeof raw.currentPeriodEnd === 'number' ? raw.currentPeriodEnd : null,
        cancelAtPeriodEnd: raw.cancelAtPeriodEnd === true,
        billingEventAt: typeof raw.billingEventAt === 'number' ? raw.billingEventAt : null,
        frameStatuses,
        createdAt: Number(raw.createdAt),
        updatedAt: Number(raw.updatedAt),
      }
      records.set(id, record)
      rememberFrameStatuses(id, frameStatuses)
      membersOf(id).set(record.ownerId, { role: 'owner', addedAt: record.createdAt })
      return
    }
    case 'renamed': {
      const ws = event.id ? records.get(event.id) : undefined
      if (ws && typeof event.name === 'string') {
        ws.name = event.name
        if (typeof event.updatedAt === 'number') ws.updatedAt = event.updatedAt
      }
      return
    }
    case 'deleted': {
      const id = event.id ?? ''
      const detached = canvasIdsOfWorkspace(id)
      const former = [...(members.get(id)?.keys() ?? [])]
      if (event.purgeOwnerId) detachWorkspaceCanvases(id, event.purgeOwnerId)
      else store.detachWorkspace(id)
      records.delete(id)
      members.delete(id)
      rememberFrameStatuses(id, null)
      accessChanged(detached)
      notifyUsers(former, { type: 'canvases' })
      await dropWorkspaceFonts(id)
      return
    }
    case 'member-added': {
      const { workspaceId, userId } = event
      const ws = workspaceId ? records.get(workspaceId) : undefined
      if (!workspaceId || !userId || !ws) return
      const map = membersOf(workspaceId)
      const had = map.has(userId)
      map.set(userId, { role: event.role ?? 'member', addedAt: event.addedAt ?? Date.now() })
      if (had) return
      membersChanged(workspaceId)
      reconcileSeats(ws)
      notifyUsers([userId], { type: 'canvases' })
      return
    }
    case 'member-role': {
      const { workspaceId, userId } = event
      if (!workspaceId || !userId || !event.role) return
      const entry = members.get(workspaceId)?.get(userId)
      if (entry) entry.role = event.role
      return
    }
    case 'member-removed': {
      const { workspaceId, userId } = event
      if (!workspaceId || !userId) return
      const ws = records.get(workspaceId)
      const map = members.get(workspaceId)
      if (!ws || !map?.has(userId)) return
      map.delete(userId)
      membersChanged(workspaceId)
      reconcileSeats(ws)
      notifyUsers([userId], { type: 'canvases' })
      return
    }
    case 'frame-statuses': {
      const id = event.id ?? ''
      const ws = records.get(id)
      if (!ws) return
      const statuses = storedStatuses(event.frameStatuses)
      ws.frameStatuses = statuses
      if (typeof event.updatedAt === 'number') ws.updatedAt = event.updatedAt
      rememberFrameStatuses(id, statuses)
      canvasesChanged(id)
      statusesChanged(id)
      return
    }
    case 'owner-changed': {
      const { workspaceId, previousOwnerId, userId } = event
      const ws = workspaceId ? records.get(workspaceId) : undefined
      if (!workspaceId || !userId || !ws) return
      const map = membersOf(workspaceId)
      const had = previousOwnerId ? map.delete(previousOwnerId) : false
      const next = map.get(userId)
      if (next) next.role = 'owner'
      else map.set(userId, { role: 'owner', addedAt: Date.now() })
      ws.ownerId = userId
      if (had) {
        membersChanged(workspaceId)
        reconcileSeats(ws)
        if (previousOwnerId) notifyUsers([previousOwnerId], { type: 'canvases' })
      }
      return
    }
    case 'resync': {
      await resyncWorkspacesFromDb(event.purgeOwnerId)
      return
    }
    case 'invite-mail': {
      if (!mailerConfigured || !event.to) return
      const inviterName = event.inviterName ?? ''
      const workspaceName = event.workspaceName ?? ''
      void sendMail({
        to: event.to,
        subject: `${inviterName} invited you to "${workspaceName}" on Diazo`,
        text: `${inviterName} invited you to the "${workspaceName}" workspace on Diazo.\n\nCreate an account with this email address and you'll be in:\n\n${ORIGIN}/\n`,
      }).catch((err) => console.error('[workspaces] invite email failed', err))
      return
    }
    default:
      throw new Error(`unknown workspace event: ${event.kind}`)
  }
}

workspaceInternalRouter.post('/events', async (req, res, next) => {
  try {
    const event = req.body as WorkspaceEvent
    workspaceGeneration += 1
    await inWorkspaceOrder(() => applyWorkspaceEvent(event))
    res.status(204).end()
  } catch (err) {
    next(err)
  }
})
