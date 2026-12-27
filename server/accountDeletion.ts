import { and, eq, inArray, notInArray, sql } from 'drizzle-orm'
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
  workspaceMembers,
} from './db/schema.ts'
import type { Canvas } from '../shared/types.ts'
import { deleteCanvasRows, forgetCanvasSecrets } from './db/persist.ts'
import { cancelDeviceAuth } from './modelAccounts.ts'
import { rustAway } from './rustOwned.ts'
import { store } from './store.ts'
import { forgetWebhooks } from './webhooks.ts'
import { forgetMemberLocally, removeMember as leaveWorkspace, workspaceIdsFor } from './workspaces.ts'

type Writer = Pick<typeof db, 'delete' | 'select'>
const ROLLBACK = Symbol('roll back the deletion preflight')

/** Deletes every row of the account in one transaction: what the person
 *  connected, the canvases only they could reach, the settings tables, and
 *  better-auth's sessions, accounts and user row. */
async function deleteUserRows(tx: Writer, userId: string, privateIds: string[]): Promise<void> {
  await tx.delete(slackOAuthStates).where(eq(slackOAuthStates.userId, userId))
  await tx.delete(linearOAuthStates).where(eq(linearOAuthStates.userId, userId))
  /* dev tasks on canvases that outlive the account (shared, workspace):
     the stored briefs must not — the rows on deleted canvases
     already went with them */
  await tx.delete(frameDevTasks).where(eq(frameDevTasks.requestedByUserId, userId))
  await tx.delete(workspaceMembers).where(eq(workspaceMembers.userId, userId))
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
}

/** The same deletes, rolled back: a refusal (constraint, trigger, deferred
 *  check) stops the deletion before anything is changed. */
async function preflightDeletion(userId: string, privateIds: string[]): Promise<void> {
  try {
    await db.transaction(async (tx) => {
      await deleteUserRows(tx, userId, privateIds)
      throw ROLLBACK
    })
  } catch (error) {
    if (error !== ROLLBACK) throw error
  }
}

/** The canvases only this person can reach right now, pending copies included. */
function privateCanvasesOf(userId: string): Canvas[] {
  return [...store.allCanvases(), ...store.pendingCanvases()].filter((canvas) => onlyFor(userId, canvas))
}

/**
 * Everything a user owns or belongs to (App Store rule 5.1.1(v) requires
 * in-app account deletion). Everything in Postgres, better-auth's rows
 * included, goes in one transaction; once it commits, the canvases leave
 * memory and the workspaces lose the member. If anything is refused, nothing
 * is deleted and the closing marks are released.
 */
export async function prepareUserDeletion(userId: string): Promise<{ deletedCanvases: number }> {
  /* Rust owns the settings tables (ADR 0019): with it away they cannot be
     emptied, so refuse before deleting anything. */
  if (rustAway()) throw new Error('Rust owns the settings and is not answering')
  const canvases = privateCanvasesOf(userId)
  const privateIds = canvases.map((canvas) => canvas.id)
  await preflightDeletion(userId, privateIds)
  /* approved later, a pending ChatGPT sign-in would write its account back */
  cancelDeviceAuth(userId)
  /* The agent installations go first: left behind, a Slack or Linear
     installation keeps its bot token, keeps queueing work billed to the
     vanished account, and blocks anyone else from connecting that workspace. */
  await disconnectAgents(userId)
  for (const canvas of canvases) store.beginCanvasDeletion(canvas.id)
  try {
    await db.transaction(async (tx) => deleteUserRows(tx, userId, privateIds))
  } catch (error) {
    releaseCanvases(canvases)
    throw error
  }
  /* Committed: the rows are gone. An error here cannot bring the account back. */
  try {
    await forgetWebhooks(userId)
  } catch (error) {
    console.error('[account] could not clear the webhooks of a deleted account', error)
  }
  for (const workspaceId of workspaceIdsFor(userId)) forgetMemberLocally(workspaceId, userId)
  const deletedCanvases = deleteEmptiedCanvases(userId, canvases, false)
  return { deletedCanvases }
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

function onlyFor(userId: string, canvas: Canvas): boolean {
  return canvas.ownerId === userId && !canvas.workspaceId && !canvas.memberIds?.some((id) => id !== userId)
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
