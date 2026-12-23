import { chatThreadId, isOpenPlan } from '../../shared/chat'
import type { Run } from '../../shared/runs'
import type { ChatMessage } from '../../shared/types'

/** The conversation a run belongs to: its ask's, or its plan's. */
export function threadOfRun(run: Run | undefined): string | undefined {
  return run?.threadId ?? run?.chatMessageId
}

/** What this ask waits on is a plan to launch or change, not an answer. */
export function waitsOnPlan(chat: readonly ChatMessage[], run: Run): boolean {
  const thread = threadOfRun(run)
  return isOpenPlan(chat.find((line) => !!line.agent && chatThreadId(line) === thread)?.plan)
}
