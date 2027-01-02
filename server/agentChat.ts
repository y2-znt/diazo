import { CHAT_HISTORY_LINES, chatThreadId } from '../shared/chat.ts'
import type { Actor, ChatMessage, ChatPlan } from '../shared/types.ts'
import * as chat from './chatOwner.ts'
import { contextNote } from './askContext.ts'
import * as runFrames from './runFrames.ts'
import * as runs from './runs.ts'

/**
 * The chat thread as the agent uses it: the lines it posts, and what it reads
 * back before it answers or draws (docs/runs.md).
 */

/** The runs of a thread whose frames are recalled, the newest ones. */
const RUNS_RECALLED = 12

/** A line of the agent in the thread of `ref`, or in a thread of its own. */
export async function postAgentChat(
  canvasId: string,
  actor: Pick<Actor, 'name'>,
  ref: ChatMessage | undefined,
  text: string,
  plan?: ChatPlan,
): Promise<ChatMessage | undefined> {
  return chat.postChatMessage(canvasId, {
    from: actor.name,
    agent: true,
    text,
    ...(ref ? { threadId: ref.id } : {}),
    ...(plan ? { plan } : {}),
    /* the plan remembers the connection its ask was sent to, so Go design
       runs the screens on the model the person picked */
    ...(ref?.runner ? { runner: ref.runner } : {}),
  })
}

/** The agent's last line on an ask. `revived`: a restart cut its session off,
 *  maybe while this very line was being posted, so one already there stands. */
export async function postLastLine(
  canvasId: string,
  actor: Actor,
  ask: ChatMessage,
  text: string,
  revived: boolean,
): Promise<void> {
  const last = revived ? (await chat.chatThread(canvasId, chatThreadId(ask))).at(-1) : undefined
  if (last?.agent && last.from === actor.name && last.text === text.trim()) return
  await postAgentChat(canvasId, actor, ask, text)
}

/** An ask as the agent reads it: who, their words, what they pointed at. */
export function askLine(ask: ChatMessage): string {
  return `- ${ask.id} — ${ask.from}: "${ask.text}"${contextNote(ask.canvasId, ask.context)}`
}

/** What a line pointed at, by name, for the ones said before. */
function pointedAt({ context }: ChatMessage): string {
  if (!context) return ''
  const { element, frames = [], pages = [], attachments = [] } = context
  const names = [
    ...(element ? [`${element.label} in frame ${element.frameId}`] : []),
    ...frames.map((frame) => `${frame.name} (${frame.id})`),
    ...pages.map((page) => `page ${page.name}`),
    ...attachments.map((image) => `attached image ${image.name} (${image.id})`),
  ]
  return names.length ? ` [about ${names.join(', ')}]` : ''
}

const REVIEWED = { pending: 'waiting for a review', kept: 'kept', reverted: 'reverted by the person' }

/** The frames the runs of this thread left, so "make it darker" finds what
 *  "it" is: an ask's own, and those of the cards its plan queued. */
async function framesLeft(canvasId: string, threadId: string): Promise<string[]> {
  const past = (await runs.threadRuns(canvasId, threadId)).slice(-RUNS_RECALLED)
  const records = await Promise.all(past.map((run) => runFrames.runFrameRecords(run.id)))
  return past.flatMap((run, i) =>
    records[i]!.map(
      (record) =>
        `- frame ${record.frameId} ("${record.name}"), ${record.created ? 'created' : 'changed'} for "${run.title.replace(/\s+/g, ' ').slice(0, 80)}", ${REVIEWED[record.decision]}`,
    ),
  )
}

/** The thread so far, and the frames its earlier runs left. */
export async function threadSections(canvasId: string, threadId: string, title: string): Promise<string[]> {
  const lines = (await chat.chatThread(canvasId, threadId)).slice(-CHAT_HISTORY_LINES)
  const said = lines.map((m) => {
    const words = m.plan ? `[design plan — ${m.plan.status}] ${m.plan.summary}` : m.text
    return `- ${m.from}${m.agent ? ' (agent)' : ''}: ${words}${pointedAt(m)}`
  })
  const left = await framesLeft(canvasId, threadId)
  return [
    ...(said.length ? [`${title}\n${said.join('\n')}`] : []),
    ...(left.length ? [`Frames this conversation already produced or changed:\n${left.join('\n')}`] : []),
  ]
}
