import { and, eq, inArray, notInArray, sql } from 'drizzle-orm'
import { db } from './db/index.ts'
import { oauthAccessToken, oauthConsent } from './db/auth-schema.ts'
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
} from './db/schema.ts'
import type { Canvas } from '../shared/types.ts'
import { forgetCanvasSecrets } from './db/persist.ts'
import { cancelDeviceAuth } from './modelAccounts.ts'
import { forgetSettingsInRust, rustAway, rustOwnsSettings } from './rustOwned.ts'
import { store } from './store.ts'
import { forgetWebhooks } from './webhooks.ts'
import { removeMember as leaveWorkspace, workspaceIdsFor } from './workspaces.ts'

/**
 * Everything a user owns or belongs to, before better-auth removes the user
 * row (App Store rule 5.1.1(v) requires in-app account deletion). Canvases only
 * the user could reach are deleted; canvases shared with other people or living
 * in a workspace stay with them, with the user removed from the member list.
 */
export async function purgeUserData(userId: string): Promise<{ deletedCanvases: number }> {
  /* Rust owns the settings tables (ADR 0019): with it away they cannot be
     emptied, so refuse before deleting anything. */
  if (rustAway()) throw new Error('Rust owns the settings and is not answering')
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
    for (const workspaceId of workspaceIdsFor(userId)) await leaveWorkspace(workspaceId, userId)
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
  return { deletedCanvases: deleteEmptiedCanvases(userId, emptied) }
}

/** Once the user row is gone: what a request still running wrote after its
 *  table was emptied. One that writes later sees the row gone
 *  (`undoIfAccountGone`). */
export async function forgetLatecomers(userId: string): Promise<void> {
  await disconnectAgents(userId)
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
