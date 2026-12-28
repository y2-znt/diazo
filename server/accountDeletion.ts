import { eq } from 'drizzle-orm'
import { db } from './db/index.ts'
import {
  acpAgentPreferences,
  agentDefaults,
  agentKeys,
  agentPreferences,
  frameDevTasks,
  linearOAuthStates,
  liveActivities,
  liveActivityStarters,
  localAgentPreferences,
  modelAccounts,
  notificationPrefs,
  slackOAuthStates,
} from './db/schema.ts'
import { cancelDeviceAuth } from './modelAccounts.ts'
import { forgetSettingsInRust, rustAway, rustOwnsSettings } from './rustOwned.ts'
import { store } from './store.ts'
import { leaveAllWorkspacesAndForget, type WorkspaceTx } from './workspaces.ts'

/**
 * Everything a user owns or belongs to, before better-auth removes the user
 * row (App Store rule 5.1.1(v) requires in-app account deletion). Canvases only
 * the user could reach are deleted; canvases shared with other people or living
 * in a workspace stay with them, with the user removed from the member list.
 */
export async function purgeUserData(userId: string): Promise<void> {
  /* Rust owns the settings tables (ADR 0019): with it away they cannot be
     emptied, so refuse before deleting anything. */
  if (rustAway()) throw new Error('Rust owns the settings and is not answering')
  if (rustOwnsSettings()) return forgetSettingsInRust(userId)
  await leaveAllWorkspacesAndForget(
    userId,
    () => purgePersonalData(userId),
    (tx) => forgetSettings(userId, tx),
  )
}

/** Once all workspace subscriptions are cancelled, purge the data Node owns. */
export async function purgePersonalData(userId: string): Promise<void> {
  /* approved later, a pending ChatGPT sign-in would write its account back */
  cancelDeviceAuth(userId)
  /* The agent installations go first: left behind, a Slack or Linear
     installation keeps its bot token, keeps queueing work billed to the
     vanished account, and blocks anyone else from connecting that workspace.
     Both job modules import auth.ts, which imports this module — hence lazy. */
  const [slack, linear] = await Promise.all([import('./slack/jobs.ts'), import('./linear/jobs.ts')])
  await slack.disconnectAgent(userId)
  await linear.disconnectAgent(userId)
  await db.delete(slackOAuthStates).where(eq(slackOAuthStates.userId, userId))
  await db.delete(linearOAuthStates).where(eq(linearOAuthStates.userId, userId))
  for (const canvas of store.allCanvases()) {
    const others = (canvas.memberIds ?? []).filter((id) => id !== userId)
    if (canvas.ownerId === userId && others.length === 0 && !canvas.workspaceId) {
      store.deleteCanvas(canvas.id)
    } else if (canvas.memberIds?.includes(userId)) {
      store.removeMember(canvas.id, userId)
    }
  }
  /* dev tasks on canvases that outlive the account (shared, workspace):
     the stored briefs must not — the rows on deleted canvases
     already went with them */
  await db.delete(frameDevTasks).where(eq(frameDevTasks.requestedByUserId, userId))
  await db.delete(liveActivities).where(eq(liveActivities.userId, userId))
  await db.delete(liveActivityStarters).where(eq(liveActivityStarters.userId, userId))
  /* the keys it holds to model providers */
  await db.delete(modelAccounts).where(eq(modelAccounts.userId, userId))
}

/** The tables `account_purge.sql` and `settings_forget.sql` empty. */
async function forgetSettings(userId: string, tx: WorkspaceTx): Promise<void> {
  await tx.delete(agentPreferences).where(eq(agentPreferences.userId, userId))
  await tx.delete(notificationPrefs).where(eq(notificationPrefs.userId, userId))
  await tx.delete(localAgentPreferences).where(eq(localAgentPreferences.userId, userId))
  await tx.delete(acpAgentPreferences).where(eq(acpAgentPreferences.userId, userId))
  await tx.delete(agentDefaults).where(eq(agentDefaults.userId, userId))
  await tx.delete(agentKeys).where(eq(agentKeys.userId, userId))
}
