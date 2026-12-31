import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChatMessage, ChatPlan } from '../shared/types.ts'

const mocks = vi.hoisted(() => ({ onFeedback: vi.fn() }))
vi.mock('../server/db/persist.ts', () => ({
  saveFrame: () => {},
  saveFrameNow: async () => {},
  saveCanvas: () => {},
  saveTask: () => {},
  saveFeedback: () => {},
  saveComment: () => {},
  saveChatMessage: () => {},
  saveActivity: () => {},
  saveDecision: () => {},
  saveProposal: () => {},
}))
vi.mock('../server/resident.ts', () => ({ onFeedback: mocks.onFeedback }))
vi.mock('../server/distill.ts', () => ({ onDecision: () => {} }))

const actions = await import('../server/actions.ts')
const runs = await import('../server/runs.ts')
const runLifecycle = await import('../server/runLifecycle.ts')
const { store } = await import('../server/store.ts')
const { chatStopInfo } = await import('../server/chatInternal.ts')
const { DEFAULT_ROLE_ID, roleName } = await import('../shared/agents.ts')

const AGENT = roleName(DEFAULT_ROLE_ID)
const PLAN: ChatPlan = {
  status: 'proposed',
  summary: 'A settings flow',
  screens: [{ name: 'Profile', width: 1440, height: 900, outline: 'profile form' }],
}
let canvasId = ''

beforeEach(() => {
  vi.clearAllMocks()
  runs._resetRuns()
  actions.wire(
    () => {},
    () => {},
  )
  canvasId = store.createCanvas('plans', 'owner').id
})

function ask(text: string): ChatMessage {
  return actions.postChatMessage(canvasId, { from: 'alice', fromUserId: 'alice', text, askAgent: true })!
}

function planMessage(threadId?: string): ChatMessage {
  return actions.postChatMessage(canvasId, {
    from: AGENT,
    agent: true,
    text: PLAN.summary,
    plan: PLAN,
    ...(threadId ? { threadId } : {}),
  })!
}

describe('chat actions committed by Rust', () => {
  it('stops a waiting run when its plan is canceled and updates memory', () => {
    const asked = ask('plan a settings page')
    const run = runs.runForChat(asked.id)!
    actions.takeChatAsksFor(canvasId, AGENT, 'alice', '')
    runLifecycle.agentAsked([run.id], {
      type: 'plan',
      payload: { summary: PLAN.summary, screens: ['Profile'], messageId: 'plan-rust' },
    })
    runLifecycle.chatWaits(asked)
    expect(runs.getRun(run.id)?.state).toBe('needs_input')
    expect(chatStopInfo(asked.id)).toEqual({ waiting: true, planMessageId: 'plan-rust' })
    const plan: ChatMessage = {
      ...planMessage(asked.id),
      id: 'plan-rust',
      plan: { ...PLAN, status: 'canceled' },
    }
    actions.rustChatAction({
      canvasId,
      action: 'plan-canceled',
      chatMessage: plan,
      chatThread: [asked, plan],
      by: 'Owner',
    })
    expect(runs.getRun(run.id)?.state).toBe('stopped')
    expect(actions.findChatMessage(plan.id)?.plan?.status).toBe('canceled')
  })

  it('ends a waiting run done when its plan launches', () => {
    const asked = ask('plan a launch')
    const run = runs.runForChat(asked.id)!
    actions.takeChatAsksFor(canvasId, AGENT, 'alice', '')
    runLifecycle.agentAsked([run.id], {
      type: 'plan',
      payload: { summary: PLAN.summary, screens: ['Profile'], messageId: 'plan-go' },
    })
    runLifecycle.chatWaits(asked)
    const plan: ChatMessage = {
      ...planMessage(asked.id),
      id: 'plan-go',
      plan: { ...PLAN, status: 'launched' },
    }
    const confirmation: ChatMessage = {
      ...planMessage(asked.id),
      id: 'plan-go-line',
      threadId: asked.id,
      plan: undefined,
      text: 'Go design — queued 1 card on the board: “Profile”. The plan above says where each one stands.',
    }
    actions.rustChatAction({
      canvasId,
      action: 'plan-launched',
      chatMessage: plan,
      chatThread: [asked, plan, confirmation],
      by: 'Owner',
    })
    expect(runs.getRun(run.id)?.state).toBe('done')
    expect(actions.findChatMessage(plan.id)?.plan?.status).toBe('launched')
    expect(actions.findChatMessage(confirmation.id)?.text).toContain('Go design')
  })

  it('stops an ask, cancels its waiting plan and leaves it retryable', () => {
    const asked = ask('plan then stop')
    const run = runs.runForChat(asked.id)!
    actions.takeChatAsksFor(canvasId, AGENT, 'alice', '')
    runLifecycle.agentAsked([run.id], {
      type: 'plan',
      payload: { summary: PLAN.summary, screens: ['Profile'], messageId: 'plan-stop' },
    })
    runLifecycle.chatWaits(asked)
    const plan: ChatMessage = {
      ...planMessage(asked.id),
      id: 'plan-stop',
      plan: { ...PLAN, status: 'canceled' },
    }
    const stopped: ChatMessage = { ...asked, failedAt: 42, failureReason: 'Stopped by Owner.', answeredAt: undefined }
    actions.rustChatAction({
      canvasId,
      action: 'ask-stopped',
      chatMessage: stopped,
      planMessage: plan,
      planThread: [stopped, plan],
      by: 'Owner',
    })
    expect(runs.getRun(run.id)?.state).toBe('stopped')
    expect(actions.findChatMessage(asked.id)).toMatchObject({ failedAt: 42, failureReason: 'Stopped by Owner.' })
    expect(actions.findChatMessage(plan.id)?.plan?.status).toBe('canceled')
  })

  it('requeues a failed ask on retry and wakes the resident', async () => {
    const asked = ask('retry me')
    actions.takeChatAsksFor(canvasId, AGENT, 'alice', '')
    actions.failChatAsk(asked.id, 'boom')
    const run = runs.runForChat(asked.id)!
    expect(run.state).toBe('failed')
    const retried: ChatMessage = { ...asked }
    delete retried.failedAt
    delete retried.failureReason
    delete retried.claimedBy
    delete retried.claimedAt
    actions.rustChatAction({ canvasId, action: 'ask-retried', chatMessage: retried })
    expect(runs.getRun(run.id)?.state).toBe('queued')
    expect(actions.findChatMessage(asked.id)).toEqual(retried)
    expect(actions.pendingWorkAgents(canvasId)).toEqual([AGENT])
    await vi.waitFor(() => expect(mocks.onFeedback).toHaveBeenCalledWith(canvasId))
  })

  it('keeps an edited plan in memory without touching runs', () => {
    const asked = ask('edit plan')
    const plan = planMessage(asked.id)
    const run = runs.runForChat(asked.id)!
    const edited: ChatMessage = { ...plan, plan: { ...PLAN, status: 'approved', summary: 'Shorter' } }
    actions.rustChatAction({ canvasId, action: 'plan-edited', chatMessage: edited })
    expect(actions.findChatMessage(plan.id)?.plan).toMatchObject({ status: 'approved', summary: 'Shorter' })
    expect(runs.getRun(run.id)?.state).toBe('queued')
  })
})
