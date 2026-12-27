import { and, eq, inArray, notInArray, sql } from 'drizzle-orm'
import { db } from './db/index.ts'
import { account, oauthAccessToken, oauthConsent, session, user } from './db/auth-schema.ts'
import {
  acpAgentPreferences,
  agentDefaults,
  agentKeys,
  agentPreferences,
  builtHooks,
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
import { forgetCanvasSecrets } from './db/persist.ts'
import { cancelDeviceAuth } from './modelAccounts.ts'
import { forgetSettingsInRust, rustAway, rustOwnsSettings } from './rustOwned.ts'
import { store } from './store.ts'
import { forgetWebhooks } from './webhooks.ts'
import { removeMember as leaveWorkspace, workspaceIdsFor } from './workspaces.ts'

/** Canvases emptied before better-auth removes the user row; deleted only in
 *  `finishUserDeletion`, once the account is really gone. */
const emptiedForDeletion = new Map<string, Canvas[]>()
const ROLLBACK = Symbol('roll back the deletion preflight')

/**
 * Everything that can be refused, in a transaction that is rolled back: a
 * delete the database would refuse (any table, better-auth's included) stops
 * the deletion before anything is changed.
 */
async function preflightDeletion(userId: string): Promise<void> {
  const privateIds = [...store.allCanvases(), ...store.pendingCanvases()]
    .filter((canvas) => onlyFor(userId, canvas))
    .map((canvas) => canvas.id)
  try {
    await db.transaction(async (tx) => {
      await tx.delete(slackOAuthStates).where(eq(slackOAuthStates.userId, userId))
      await tx.delete(linearOAuthStates).where(eq(linearOAuthStates.userId, userId))
      await tx.delete(frameDevTasks).where(eq(frameDevTasks.requestedByUserId, userId))
      await tx.delete(workspaceMembers).where(eq(workspaceMembers.userId, userId))
      await tx.delete(liveActivities).where(eq(liveActivities.userId, userId))
      await tx.delete(liveActivityStarters).where(eq(liveActivityStarters.userId, userId))
      await tx.delete(modelAccounts).where(eq(modelAccounts.userId, userId))
      await tx.delete(webhooks).where(eq(webhooks.userId, userId))
      await tx.delete(integrations).where(eq(integrations.userId, userId))
      await tx.delete(githubConnections).where(eq(githubConnections.createdBy, userId))
      await tx.delete(oauthAccessToken).where(eq(oauthAccessToken.userId, userId))
      await tx.delete(oauthConsent).where(eq(oauthConsent.userId, userId))
      await tx.delete(speechCustomModels).where(sql`${speechCustomModels.model}->>'owner' = ${userId}`)
      for (const id of privateIds) {
        await tx.delete(githubConnections).where(eq(githubConnections.canvasId, id))
        await tx.delete(builtHooks).where(eq(builtHooks.canvasId, id))
        const keys = tx.select({ id: syncKeys.id }).from(syncKeys).where(eq(syncKeys.canvasId, id))
        await tx.delete(syncLinks).where(inArray(syncLinks.keyId, keys))
        await tx.delete(syncEdges).where(inArray(syncEdges.keyId, keys))
        await tx.delete(syncKeys).where(eq(syncKeys.canvasId, id))
      }
      const kept = tx.select({ id: canvases.id }).from(canvases)
      await tx.delete(builtHooks).where(and(eq(builtHooks.createdBy, userId), notInArray(builtHooks.canvasId, kept)))
      const orphans = and(eq(syncKeys.createdBy, userId), notInArray(syncKeys.canvasId, kept))
      const keys = tx.select({ id: syncKeys.id }).from(syncKeys).where(orphans)
      await tx.delete(syncLinks).where(inArray(syncLinks.keyId, keys))
      await tx.delete(syncEdges).where(inArray(syncEdges.keyId, keys))
      await tx.delete(syncKeys).where(orphans)
      await tx.delete(agentPreferences).where(eq(agentPreferences.userId, userId))
      await tx.delete(notificationPrefs).where(eq(notificationPrefs.userId, userId))
      await tx.delete(localAgentPreferences).where(eq(localAgentPreferences.userId, userId))
      await tx.delete(acpAgentPreferences).where(eq(acpAgentPreferences.userId, userId))
      await tx.delete(agentDefaults).where(eq(agentDefaults.userId, userId))
      await tx.delete(agentKeys).where(eq(agentKeys.userId, userId))
      await tx.delete(session).where(eq(session.userId, userId))
      await tx.delete(account).where(eq(account.userId, userId))
      await tx.delete(user).where(eq(user.id, userId))
      throw ROLLBACK
    })
  } catch (error) {
    if (error !== ROLLBACK) throw error
  }
}

/**
 * Everything a user owns or belongs to, before better-auth removes the user
 * row (App Store rule 5.1.1(v) requires in-app account deletion). Canvases only
 * the user could reach are emptied and closed here; they, their shared
 * canvases' memberships and the workspaces are left in `finishUserDeletion`,
 * once the account is really gone.
 */
export async function prepareUserDeletion(userId: string): Promise<void> {
  /* Rust owns the settings tables (ADR 0019): with it away they cannot be
     emptied, so refuse before deleting anything. */
  if (rustAway()) throw new Error('Rust owns the settings and is not answering')
  await preflightDeletion(userId)
  /* approved later, a pending ChatGPT sign-in would write its account back */
  cancelDeviceAuth(userId)
  /* The agent installations go first: left behind, a Slack or Linear
     installation keeps its bot token, keeps queueing work billed to the
     vanished account, and blocks anyone else from connecting that workspace. */
  await disconnectAgents(userId)
  await db.delete(slackOAuthStates).where(eq(slackOAuthStates.userId, userId))
  await db.delete(linearOAuthStates).where(eq(linearOAuthStates.userId, userId))
  /* The canvases are emptied and closed, not deleted yet: an error below or
     in the settings leaves an account with all its canvases to try again. */
  const emptied = await emptyPrivateCanvases(userId)
  try {
    /* dev tasks on canvases that outlive the account (shared, workspace):
       the stored briefs must not — the rows on deleted canvases
       already went with them */
    await db.delete(frameDevTasks).where(eq(frameDevTasks.requestedByUserId, userId))
    await db.delete(liveActivities).where(eq(liveActivities.userId, userId))
    await db.delete(liveActivityStarters).where(eq(liveActivityStarters.userId, userId))
    await forgetSecrets(userId)
    /* Last: a step that fails above leaves an account that keeps its settings
       and its keys. */
    await (rustOwnsSettings() ? forgetSettingsInRust(userId) : forgetSettings(userId))
  } catch (error) {
    releaseCanvases(emptied)
    throw error
  }
  emptiedForDeletion.set(userId, emptied)
}

export async function finishUserDeletion(userId: string): Promise<{ deletedCanvases: number }> {
  const emptied = emptiedForDeletion.get(userId) ?? []
  emptiedForDeletion.delete(userId)
  const deletedCanvases = deleteEmptiedCanvases(userId, emptied)
  for (const workspaceId of workspaceIdsFor(userId)) await leaveWorkspace(workspaceId, userId)
  return { deletedCanvases }
}

export async function purgeUserData(userId: string): Promise<{ deletedCanvases: number }> {
  await prepareUserDeletion(userId)
  return finishUserDeletion(userId)
}

/** Once the user row is gone: what a request still running wrote after its
 *  table was emptied. One that writes later sees the row gone
 *  (`undoIfAccountGone`). */
export async function forgetLatecomers(userId: string): Promise<void> {
  await disconnectAgents(userId)
  for (const workspaceId of workspaceIdsFor(userId)) await leaveWorkspace(workspaceId, userId)
  const emptied = await emptyPrivateCanvases(userId)
  deleteEmptiedCanvases(userId, emptied)
  await forgetSecrets(userId)
  await (rustOwnsSettings() ? forgetSettingsInRust(userId) : forgetSettings(userId))
}

/** Waits for the secrets of the person's own canvases to go, and closes each
 *  canvas while it does: joined or moved into a workspace meanwhile, it would
 *  stay without its keys. Nothing is deleted yet, so a failure leaves every
 *  canvas to try again; the caller deletes them once all its steps passed. */
async function emptyPrivateCanvases(userId: string): Promise<Canvas[]> {
  const emptied: Canvas[] = []
  const marked: string[] = []
  try {
    for (const canvas of [...store.allCanvases(), ...store.pendingCanvases()]) {
      if (!onlyFor(userId, canvas)) continue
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

function deleteEmptiedCanvases(userId: string, emptied: Canvas[]): number {
  let deleted = 0
  for (const canvas of emptied) if (store.deleteCanvas(canvas.id)) deleted += 1
  for (const canvas of store.allCanvases()) {
    if (canvas.memberIds?.includes(userId)) store.removeMember(canvas.id, userId)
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
async function forgetSecrets(userId: string): Promise<void> {
  /* the keys it holds to model providers */
  await db.delete(modelAccounts).where(eq(modelAccounts.userId, userId))
  await forgetWebhooks(userId)
  await db.delete(integrations).where(eq(integrations.userId, userId))
  await db.delete(githubConnections).where(eq(githubConnections.createdBy, userId))
  /* the client itself stays: other people can be connected through it */
  await db.delete(oauthAccessToken).where(eq(oauthAccessToken.userId, userId))
  await db.delete(oauthConsent).where(eq(oauthConsent.userId, userId))
  await db.delete(speechCustomModels).where(sql`${speechCustomModels.model}->>'owner' = ${userId}`)
  /* left by a canvas deleted before its secrets went with it */
  const kept = db.select({ id: canvases.id }).from(canvases)
  await db.delete(builtHooks).where(and(eq(builtHooks.createdBy, userId), notInArray(builtHooks.canvasId, kept)))
  const orphans = and(eq(syncKeys.createdBy, userId), notInArray(syncKeys.canvasId, kept))
  const keys = db.select({ id: syncKeys.id }).from(syncKeys).where(orphans)
  await db.delete(syncLinks).where(inArray(syncLinks.keyId, keys))
  await db.delete(syncEdges).where(inArray(syncEdges.keyId, keys))
  await db.delete(syncKeys).where(orphans)
}

/** The tables `settings_forget.sql` empties when Rust owns them. */
async function forgetSettings(userId: string): Promise<void> {
  await db.delete(agentPreferences).where(eq(agentPreferences.userId, userId))
  await db.delete(notificationPrefs).where(eq(notificationPrefs.userId, userId))
  await db.delete(localAgentPreferences).where(eq(localAgentPreferences.userId, userId))
  await db.delete(acpAgentPreferences).where(eq(acpAgentPreferences.userId, userId))
  await db.delete(agentDefaults).where(eq(agentDefaults.userId, userId))
  await db.delete(agentKeys).where(eq(agentKeys.userId, userId))
}
