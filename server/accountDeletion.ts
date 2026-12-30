import { and, desc, eq, inArray, ne, notInArray, or, sql } from 'drizzle-orm'
import { db } from './db/index.ts'
import { account, oauthAccessToken, oauthConsent, session, user } from './db/auth-schema.ts'
import {
  acpAgentPreferences,
  agentDefaults,
  agentKeys,
  agentPreferences,
  builtHooks,
  canvasMembers,
  canvases,
  frameDevTasks,
  githubConnections,
  integrations,
  linearOAuthStates,
  liveActivities,
  liveActivityStarters,
  localAgentPreferences,
  modelAccounts,
  notificationPrefs,
  slackOAuthStates,
  speechCustomModels,
  syncEdges,
  syncKeys,
  syncLinks,
  webhooks,
  workspaceInvites,
  workspaceMembers,
  workspaces,
} from './db/schema.ts'
import type { Canvas } from '../shared/types.ts'
import { deleteCanvasRows, forgetCanvasSecrets } from './db/persist.ts'
import { cancelDeviceAuth } from './modelAccounts.ts'
import { rustAway } from './rustOwned.ts'
import { env } from './env.ts'
import { RUST_CANVAS_OFF } from './canvasOwnerMode.ts'
import { store } from './store.ts'
import { forgetWebhooks } from './webhooks.ts'
import {
  removeMember as leaveWorkspace,
  applyAccountWorkspaceChanges,
  holdAccountWorkspaces,
  inAccountWorkspaceWriteOrder,
  type AccountWorkspaceChange,
  workspaceIdsFor,
  type WorkspaceTx,
} from './workspaces.ts'
import { AccountSubscriptionCancellationError, billingEnabled, cancelSubscription } from './billing.ts'

type Writer = Pick<typeof db, 'delete' | 'select' | 'update' | 'execute'>
type SlackJobs = typeof import('./slack/jobs.ts')
type LinearJobs = typeof import('./linear/jobs.ts')
const ROLLBACK = Symbol('roll back the deletion preflight')
/** Accounts whose rows committed; the auth route turns a repeated delete's
 *  failure into the success it is. */
const committed = new Set<string>()
/** The attempt currently holding each account's closing marks: an older
 *  background retry must not release the marks of a newer attempt. */
const deletionTokens = new Map<string, symbol>()

export function deletionCommitted(userId: string): boolean {
  return committed.has(userId)
}

export function clearDeletionCommitted(userId: string): void {
  committed.delete(userId)
}

/** Deletes every row of the account in one transaction: what the person
 *  connected, the canvases only they could reach, the settings tables, and
 *  better-auth's sessions, accounts and user row. */
async function deleteUserRows(
  tx: Writer,
  userId: string,
  privateIds: string[],
  slack: SlackJobs,
  linear: LinearJobs,
): Promise<{
  slack: Awaited<ReturnType<SlackJobs['disconnectAgentIn']>>
  linear: Awaited<ReturnType<LinearJobs['disconnectAgentIn']>>
}> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`model-accounts:${userId}`}))`)
  const stoppedSlack = await slack.disconnectAgentIn(tx, userId)
  const stoppedLinear = await linear.disconnectAgentIn(tx, userId)
  await tx.delete(slackOAuthStates).where(eq(slackOAuthStates.userId, userId))
  await tx.delete(linearOAuthStates).where(eq(linearOAuthStates.userId, userId))
  /* dev tasks on canvases that outlive the account (shared, workspace):
     the stored briefs must not — the rows on deleted canvases
     already went with them */
  await tx.delete(frameDevTasks).where(eq(frameDevTasks.requestedByUserId, userId))
  await tx.delete(liveActivities).where(eq(liveActivities.userId, userId))
  await tx.delete(liveActivityStarters).where(eq(liveActivityStarters.userId, userId))
  await tx.delete(canvasMembers).where(eq(canvasMembers.userId, userId))
  await tx.delete(webhooks).where(eq(webhooks.userId, userId))
  await forgetSecretsIn(tx, userId)
  for (const id of privateIds) await deleteCanvasRows(tx, id)
  await forgetSettingsIn(tx, userId)
  await tx.delete(session).where(eq(session.userId, userId))
  await tx.delete(account).where(eq(account.userId, userId))
  await tx.delete(user).where(eq(user.id, userId))
  return { slack: stoppedSlack, linear: stoppedLinear }
}

/** The same deletes, rolled back: a refusal (constraint, trigger, deferred
 *  check) stops the deletion before anything is changed. */
async function preflightDeletion(userId: string, slack: SlackJobs, linear: LinearJobs): Promise<void> {
  try {
    await db.transaction(async (tx) => {
      await tx.execute(sql`set local lock_timeout = '4s'`)
      const { doomed } = await leaveWorkspacesIn(tx, userId)
      await deleteUserRows(
        tx,
        userId,
        privateCanvasesOf(userId, doomed).map((canvas) => canvas.id),
        slack,
        linear,
      )
      await tx.execute(sql`set constraints all immediate`)
      throw ROLLBACK
    })
  } catch (error) {
    if (error !== ROLLBACK) throw error
  }
}

/** The canvases only this person can reach right now, pending copies included. */
function privateCanvasesOf(userId: string, doomed = new Set<string>()): Canvas[] {
  return [...store.allCanvases(), ...store.pendingCanvases()].filter((canvas) => onlyFor(userId, canvas, doomed))
}

async function leaveWorkspacesIn(tx: WorkspaceTx, userId: string) {
  const memberships = tx
    .select({ id: workspaceMembers.workspaceId })
    .from(workspaceMembers)
    .where(eq(workspaceMembers.userId, userId))
  const involved = or(eq(workspaces.ownerId, userId), inArray(workspaces.id, memberships))
  const ids = await tx.select({ id: workspaces.id }).from(workspaces).where(involved).orderBy(workspaces.id)
  const doomed = new Set<string>()
  const subscriptions: Array<typeof workspaces.$inferSelect> = []
  const changes: AccountWorkspaceChange[] = []
  for (const { id } of ids) {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('workspaces:' || ${id}))`)
    const [workspace] = await tx.select().from(workspaces).where(eq(workspaces.id, id)).for('update')
    if (!workspace) continue
    if (workspace.ownerId === userId) {
      const [next] = await tx
        .select({ id: workspaceMembers.userId })
        .from(workspaceMembers)
        .innerJoin(user, eq(user.id, workspaceMembers.userId))
        .where(
          and(
            eq(workspaceMembers.workspaceId, id),
            ne(workspaceMembers.userId, userId),
            inArray(workspaceMembers.role, ['owner', 'admin', 'member']),
          ),
        )
        .orderBy(
          desc(sql`case ${workspaceMembers.role} when 'owner' then 2 when 'admin' then 1 else 0 end`),
          workspaceMembers.addedAt,
          workspaceMembers.userId,
        )
        .limit(1)
      if (next) {
        changes.push({ kind: 'owner-changed', workspaceId: id, previousOwnerId: userId, userId: next.id })
        await tx.update(workspaces).set({ ownerId: next.id }).where(eq(workspaces.id, id))
        await tx
          .update(workspaceMembers)
          .set({ role: 'owner' })
          .where(and(eq(workspaceMembers.workspaceId, id), eq(workspaceMembers.userId, next.id)))
      } else {
        await tx.delete(workspaceInvites).where(eq(workspaceInvites.workspaceId, id))
        await tx.delete(workspaceMembers).where(eq(workspaceMembers.workspaceId, id))
        await tx.update(canvases).set({ workspaceId: null }).where(eq(canvases.workspaceId, id))
        await tx.delete(workspaces).where(eq(workspaces.id, id))
        doomed.add(id)
        changes.push({ kind: 'deleted', id })
        if (workspace.stripeSubscriptionId) subscriptions.push(workspace)
      }
    } else {
      changes.push({ kind: 'member-removed', workspaceId: id, userId })
    }
  }
  await tx.delete(workspaceMembers).where(eq(workspaceMembers.userId, userId))
  return { doomed, subscriptions, changes }
}

/**
 * Everything a user owns or belongs to (App Store rule 5.1.1(v) requires
 * in-app account deletion). Everything in Postgres, better-auth's rows
 * included, goes in one transaction; once it commits, the canvases leave
 * memory and the workspaces lose the member. If anything is refused, nothing
 * is deleted and the closing marks are released.
 */
export async function prepareUserDeletion(userId: string): Promise<{ deletedCanvases: number }> {
  return inAccountWorkspaceWriteOrder(userId, () => prepareUserDeletionInOrder(userId))
}

async function prepareUserDeletionInOrder(userId: string): Promise<{ deletedCanvases: number }> {
  /* Rust owns the settings tables (ADR 0019): with it away they cannot be
     emptied, so refuse before deleting anything. */
  if (deletionTokens.has(userId)) throw new Error('an account deletion is still pending')
  if (env.CANVAS_OWNER === 'rust') throw new Error(RUST_CANVAS_OFF)
  if (rustAway()) throw new Error('Rust owns the settings and is not answering')
  /* The agent installations go with the transaction: left behind, a Slack or
     Linear installation keeps its bot token and keeps queueing work billed to
     the vanished account. */
  const [slack, linear] = await Promise.all([import('./slack/jobs.ts'), import('./linear/jobs.ts')])
  await preflightDeletion(userId, slack, linear)
  /* Shared or moved into a workspace during the dry run: the share counts,
     the canvas and its keys stay. Re-read and close without yielding. */
  const token = Symbol('account deletion')
  deletionTokens.set(userId, token)
  let canvases: Canvas[] = []
  let workspaceChanges: AccountWorkspaceChange[] = []
  let stopped: Awaited<ReturnType<typeof deleteUserRows>>
  try {
    stopped = await db.transaction(async (tx) => {
      await tx.execute(sql`set local lock_timeout = '4s'`)
      const { doomed, subscriptions, changes } = await leaveWorkspacesIn(tx, userId)
      workspaceChanges = changes
      /* Re-read after the preflight and workspace reads. Close without yielding. */
      canvases = privateCanvasesOf(userId, doomed)
      for (const canvas of canvases) store.beginCanvasDeletion(canvas.id)
      const stopped = await deleteUserRows(
        tx,
        userId,
        canvases.map((canvas) => canvas.id),
        slack,
        linear,
      )
      await tx.execute(sql`set constraints all immediate`)
      if (billingEnabled()) {
        for (const workspace of subscriptions) {
          try {
            await cancelSubscription(workspace)
          } catch (error) {
            throw new AccountSubscriptionCancellationError({ cause: error })
          }
        }
      }
      return stopped
    })
  } catch (error) {
    /* The COMMIT may have landed and only its answer got lost: look at the
       user row. Gone means the deletion holds; there means nothing changed;
       unreadable keeps the canvases closed for another try. */
    let accountThere: boolean
    try {
      accountThere = await accountStillThere(userId)
    } catch {
      recoverDeletion(userId, canvases, token, workspaceChanges)
      throw error
    }
    if (accountThere) {
      if (deletionTokens.get(userId) === token) {
        releaseCanvases(canvases)
        deletionTokens.delete(userId)
      }
      throw error
    }
    stopped = { slack: [], linear: [] }
  }
  committed.add(userId)
  cancelDeviceAuth(userId)
  /* Committed: the rows are gone. An error here cannot bring the account back. */
  try {
    slack.stopDisconnectedAgent(stopped.slack)
    linear.stopDisconnectedAgent(stopped.linear)
  } catch (error) {
    console.error('[account] could not stop the disconnected agent cards', error)
  }
  try {
    await forgetWebhooks(userId)
  } catch (error) {
    console.error('[account] could not clear the webhooks of a deleted account', error)
  }
  /* Written through the per-canvas queue: pending edits land first, then the
     deletion runs after them and bumps the versions Rust caches. */
  const deletedCanvases = deleteEmptiedCanvases(userId, canvases, true)
  try {
    if (workspaceChanges.length) await applyAccountWorkspaceChanges(workspaceChanges)
  } catch (error) {
    console.error('[account] could not refresh the workspaces of a deleted account', error)
    recoverDeletion(userId, canvases, token, workspaceChanges)
    return { deletedCanvases }
  }
  if (deletionTokens.get(userId) === token) deletionTokens.delete(userId)
  return { deletedCanvases }
}

/** Waits for a COMMIT still running on the row, then tells whether it is there. */
async function accountStillThere(userId: string): Promise<boolean> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`set local lock_timeout = '10s'`)
    return (await tx.select({ id: user.id }).from(user).where(eq(user.id, userId)).for('key share')).length > 0
  })
}

function recoverDeletion(
  userId: string,
  canvases: Canvas[],
  token: symbol,
  workspaceChanges: AccountWorkspaceChange[],
): void {
  const workspaceIds = workspaceChanges.map((change) => (change.kind === 'deleted' ? change.id : change.workspaceId))
  const release = holdAccountWorkspaces(userId, workspaceIds, token)
  void settleLater(userId, canvases, workspaceChanges, workspaceIds, release)
}

async function settleLater(
  userId: string,
  canvases: Canvas[],
  workspaceChanges: AccountWorkspaceChange[],
  workspaceIds: string[],
  release: () => void,
): Promise<void> {
  for (let wait = 250; ; wait = Math.min(wait * 2, 30_000)) {
    await new Promise((resolve) => setTimeout(resolve, wait).unref())
    try {
      await inAccountWorkspaceWriteOrder(
        userId,
        async () => {
          if (await accountStillThere(userId)) {
            releaseCanvases(canvases)
          } else {
            try {
              await forgetWebhooks(userId)
            } catch (error) {
              console.error('[account] could not clear the webhooks of a deleted account', error)
            }
            cancelDeviceAuth(userId)
            await forgetSecretsIn(db, userId)
            deleteEmptiedCanvases(userId, canvases, true)
            if (workspaceChanges.length) await applyAccountWorkspaceChanges(workspaceChanges, true)
          }
          deletionTokens.delete(userId)
          release()
        },
        workspaceIds,
      )
      return
    } catch {
      /* still unreachable */
    }
  }
}

export async function purgeUserData(userId: string): Promise<{ deletedCanvases: number }> {
  return prepareUserDeletion(userId)
}

/** Kept for the two-step callers: the rows go with the account in
 *  `prepareUserDeletion`, so nothing is left to delete once it is gone. */
export async function finishUserDeletion(_userId: string): Promise<{ deletedCanvases: number }> {
  return { deletedCanvases: 0 }
}

/** Once the user row is gone: what a request still running wrote after its
 *  table was emptied. One that writes later sees the row gone
 *  (`undoIfAccountGone`). */
export async function forgetLatecomers(userId: string): Promise<void> {
  await disconnectAgents(userId)
  for (const workspaceId of workspaceIdsFor(userId)) await leaveWorkspace(workspaceId, userId)
  await forgetWebhooks(userId)
  const emptied = await emptyPrivateCanvases(userId)
  deleteEmptiedCanvases(userId, emptied, true)
  await forgetSecretsIn(db, userId)
  await forgetSettingsIn(db, userId)
}

/** Waits for the secrets of the person's own late canvases to go, and closes
 *  each one while it does. */
async function emptyPrivateCanvases(userId: string): Promise<Canvas[]> {
  const emptied: Canvas[] = []
  const marked: string[] = []
  try {
    for (const canvas of privateCanvasesOf(userId)) {
      store.beginCanvasDeletion(canvas.id)
      marked.push(canvas.id)
      await forgetCanvasSecrets(canvas.id)
      emptied.push(canvas)
    }
  } catch (error) {
    for (const id of marked) store.cancelCanvasDeletion(id)
    throw error
  }
  return emptied
}

function releaseCanvases(canvases: Canvas[]): void {
  for (const canvas of canvases) store.cancelCanvasDeletion(canvas.id)
}

function deleteEmptiedCanvases(userId: string, emptied: Canvas[], write: boolean): number {
  let deleted = 0
  for (const canvas of emptied) if (store.deleteCanvas(canvas.id, write)) deleted += 1
  for (const canvas of store.allCanvases()) {
    if (canvas.memberIds?.includes(userId)) store.removeMember(canvas.id, userId, write)
  }
  return deleted
}

function onlyFor(userId: string, canvas: Canvas, doomed: Set<string>): boolean {
  return (
    canvas.ownerId === userId &&
    (!canvas.workspaceId || doomed.has(canvas.workspaceId)) &&
    !canvas.memberIds?.some((id) => id !== userId)
  )
}

/** Both job modules import auth.ts, which imports this module — hence lazy. */
async function disconnectAgents(userId: string): Promise<void> {
  const [slack, linear] = await Promise.all([import('./slack/jobs.ts'), import('./linear/jobs.ts')])
  await slack.disconnectAgent(userId)
  await linear.disconnectAgent(userId)
}

/** What gives access to a service or to Diazo in this person's name. On a canvas
 *  that stays, their GitHub access goes, but not its deploy hook nor its sync
 *  keys: the canvas works through them for everyone, and its members can revoke
 *  them. Those of a canvas that is deleted go with it (`persist.deleteCanvas`). */
async function forgetSecretsIn(writer: Writer, userId: string): Promise<void> {
  /* the keys it holds to model providers */
  await writer.delete(modelAccounts).where(eq(modelAccounts.userId, userId))
  await writer.delete(integrations).where(eq(integrations.userId, userId))
  await writer.delete(githubConnections).where(eq(githubConnections.createdBy, userId))
  /* the client itself stays: other people can be connected through it */
  await writer.delete(oauthAccessToken).where(eq(oauthAccessToken.userId, userId))
  await writer.delete(oauthConsent).where(eq(oauthConsent.userId, userId))
  await writer.delete(speechCustomModels).where(sql`${speechCustomModels.model}->>'owner' = ${userId}`)
  /* left by a canvas deleted before its secrets went with it */
  const kept = writer.select({ id: canvases.id }).from(canvases)
  await writer.delete(builtHooks).where(and(eq(builtHooks.createdBy, userId), notInArray(builtHooks.canvasId, kept)))
  const orphans = and(eq(syncKeys.createdBy, userId), notInArray(syncKeys.canvasId, kept))
  const keys = writer.select({ id: syncKeys.id }).from(syncKeys).where(orphans)
  await writer.delete(syncLinks).where(inArray(syncLinks.keyId, keys))
  await writer.delete(syncEdges).where(inArray(syncEdges.keyId, keys))
  await writer.delete(syncKeys).where(orphans)
}

/** The tables `settings_forget.sql` empties when Rust owns them. */
async function forgetSettingsIn(writer: Writer, userId: string): Promise<void> {
  await writer.delete(agentPreferences).where(eq(agentPreferences.userId, userId))
  await writer.delete(notificationPrefs).where(eq(notificationPrefs.userId, userId))
  await writer.delete(localAgentPreferences).where(eq(localAgentPreferences.userId, userId))
  await writer.delete(acpAgentPreferences).where(eq(acpAgentPreferences.userId, userId))
  await writer.delete(agentDefaults).where(eq(agentDefaults.userId, userId))
  await writer.delete(agentKeys).where(eq(agentKeys.userId, userId))
}
