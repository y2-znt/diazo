/**
 * The canvas chat as conversations (docs/runs.md, The thread). The log is one
 * list per canvas; the Ask panel shows one thread of it at a time, and in it
 * what each ask led to: the lines said, then its run, told once.
 *
 * Pure: the panel reads the store and draws what comes out of here.
 */
import { runnerKey } from '../../shared/agentRunner'
import { chatThreadId } from '../../shared/chat'
import { isOpen, isWorkOver, type Run, type RunState } from '../../shared/runs'
import type { ChatMessage } from '../../shared/types'

export interface AskThread {
  /** its first line's id */
  id: string
  /** oldest first */
  lines: ChatMessage[]
  /** its first words: what a recent conversation is called */
  title: string
  /** when something was last said in it */
  at: number
}

/** The conversations of a chat log (newest line first), the last to speak
 *  first. A thread whose first line is long out of the log still holds what
 *  is left of it. */
export function askThreads(chat: readonly ChatMessage[]): AskThread[] {
  const threads = new Map<string, AskThread>()
  for (const line of chat) {
    const id = chatThreadId(line)
    const thread = threads.get(id)
    if (thread) thread.lines.push(line)
    else threads.set(id, { id, lines: [line], title: '', at: line.at })
  }
  for (const thread of threads.values()) {
    thread.lines.reverse()
    thread.title = (thread.lines.find((line) => !line.agent) ?? thread.lines[0])?.text ?? ''
  }
  return [...threads.values()]
}

/** The run that answers an ask. */
export function runOfAsk(runs: readonly Run[], ask: ChatMessage): Run | undefined {
  return runs.find((run) => run.chatMessageId === ask.id)
}

/** The runs of a thread: its asks', and the cards its plans queued. */
export function runsOfThread(runs: readonly Run[], thread: AskThread): Run[] {
  const asks = new Set(thread.lines.map((line) => line.id))
  return runs.filter((run) => (run.chatMessageId ? asks.has(run.chatMessageId) : run.threadId === thread.id))
}

/** How long a conversation nobody closed is still the one to come back to. */
const FRESH_MS = 60 * 60_000

/** The conversation the panel opens on: the last one with work in it or a
 *  line from the last hour. None: a new one. */
export function threadToOpen(threads: readonly AskThread[], runs: readonly Run[], now: number): AskThread | undefined {
  const open = runs.filter((run) => isOpen(run.state))
  return threads.find((thread) => now - thread.at < FRESH_MS || runsOfThread(open, thread).length > 0)
}

/** What was asked and everything said about it. Asks the agent took on together
 *  share one; the lines from before any ask (a room that talked among itself)
 *  have none. */
export interface AskSection {
  /** its first ask's; the one without any is always the first, and stays the
   *  same as its lines leave the log */
  id: string
  /** oldest first */
  asks: ChatMessage[]
  /** in the order they were said, the asks among them */
  lines: ChatMessage[]
}

/** When the agent was done with an ask; not yet, for one it still works on. */
const endOf = (ask: ChatMessage) => ask.answeredAt ?? ask.failedAt ?? Infinity

/** When it was done with all of them; long ago, without any. */
const endOfAll = (asks: readonly ChatMessage[]) => Math.max(...asks.map(endOf))

const author = (line: ChatMessage) => (line.agent ? `agent:${line.from}` : (line.fromUserId ?? line.from))

/** Two asks that wait for the agent are answered in one go, by one line: the
 *  same person's, on the same connection, both there when it took the first.
 *  One that draws is worked by itself. */
function together(one: ChatMessage, next: ChatMessage): boolean {
  if (one.design || next.design || author(one) !== author(next)) return false
  if (one.targetAgent !== next.targetAgent || runnerKey(one.runner) !== runnerKey(next.runner)) return false
  const over = Math.min(endOf(one), endOf(next))
  return [next.at, one.claimedAt, next.claimedAt].every((at) => at === undefined || (at >= next.at && at <= over))
}

/**
 * A thread cut at its asks. A line belongs to the first ask before it that
 * was not over yet, so an ask sent while the agent works keeps its own answer
 * under it; to the last one once all are over.
 */
export function askSections(lines: readonly ChatMessage[]): AskSection[] {
  const sections: AskSection[] = []
  for (const line of lines) {
    const at = line.forAgent
      ? sections.find(({ asks }) => asks.length > 0 && together(asks.at(-1)!, line))
      : (sections.find(({ asks }) => endOfAll(asks) >= line.at) ?? sections.at(-1))
    const asks = line.forAgent ? [line] : []
    if (at) {
      at.lines.push(line)
      at.asks.push(...asks)
    } else sections.push({ id: line.forAgent ? line.id : 'before', asks, lines: [line] })
  }
  return sections
}

/** What a section tells of its runs. The ones of asks taken together move as
 *  one, unless somebody stopped one by itself: what goes on leads. */
const LEADS: readonly RunState[] = ['needs_input', 'running', 'queued', 'failed', 'stopped', 'needs_review', 'done']

export function leadRun(runs: readonly Run[]): Run | undefined {
  for (const state of LEADS) {
    const run = runs.find((one) => one.state === state)
    if (run) return run
  }
  return undefined
}

/** Lines in a row by the same author, drawn as one turn. */
export interface AskBlock {
  id: string
  agent: boolean
  lines: ChatMessage[]
  /** the section's run is told in this turn */
  tellsRun: boolean
}

/** The turns of a section's lines. A person who wrote while the agent worked
 *  and again once it was done has two: its last words come in between. */
function turns(lines: readonly ChatMessage[], end: number): AskBlock[] {
  const blocks: AskBlock[] = []
  for (const line of lines) {
    const last = blocks.at(-1)
    const before = last?.lines.at(-1)
    const joins = before && author(before) === author(line) && (line.agent || before.at > end || line.at <= end)
    if (joins) last!.lines.push(line)
    else blocks.push({ id: line.id, agent: !!line.agent, lines: [line], tellsRun: false })
  }
  return blocks
}

/**
 * A section's turns. Its run is told once, in a turn of the agent: the one it
 * finished on, or one of its own where it stands. While the work is open that
 * is the end; once it is over, what people say next comes after it.
 */
export function askBlocks({ id, asks, lines }: AskSection, run: Run | undefined): AskBlock[] {
  if (!asks.length) return turns(lines, Infinity)
  const end = run && !isWorkOver(run.state) ? Infinity : endOfAll(asks)
  const blocks = turns(lines, end)
  /* how many had begun when it was over */
  const begun = blocks.filter(({ lines: [first] }) => first && first.at <= end).length
  const told = blocks.slice(begun - 1, begun + 1).find((block) => block.agent)
  if (told) told.tellsRun = true
  else blocks.splice(begun, 0, { id: `${id}:run`, agent: true, lines: [], tellsRun: true })
  return blocks
}

/** The ask of a thread that waits on the person's words: a question, or a
 *  plan that can still change. A line sent in the thread answers it. */
export function waitingAsk(thread: AskThread | undefined, runs: readonly Run[]): Run | undefined {
  if (!thread) return undefined
  const asks = new Set(thread.lines.map((line) => line.id))
  return runs.find((run) => run.state === 'needs_input' && !!run.chatMessageId && asks.has(run.chatMessageId))
}
