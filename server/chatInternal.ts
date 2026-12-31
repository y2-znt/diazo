import express from 'express'
import type { ChatMessage } from '../shared/types.ts'
import { mentionedRole } from '../shared/agents.ts'
import { parseRunnerPick } from '../shared/agentRunner.ts'
import * as actions from './actions.ts'
import * as allowance from './allowance.ts'
import { readsVersions } from './canvasVersions.ts'
import * as runLifecycle from './runLifecycle.ts'
import { runForChat } from './runs.ts'

/**
 * The calls the Rust chat owner makes to Node while Node keeps the runs and
 * the worker (DIA-208): who a line answers, its model pick, the resident
 * task meter, and the committed line's wake-up.
 */
export function chatStopInfo(id: string): { waiting: boolean; planMessageId: string | null } {
  const run = runForChat(id)
  const waiting = run?.state === 'needs_input'
  const ask = run ? runLifecycle.openAskOf(run.id) : undefined
  const planMessageId =
    waiting && ask?.type === 'plan' && typeof ask.payload.messageId === 'string' ? ask.payload.messageId : null
  return { waiting, planMessageId }
}

export function chatInternalRouter() {
  const router = express.Router()
  router.use(express.json({ limit: '4mb' }))
  router.use((req, res, next) => {
    if (!readsVersions(req.get('x-diazo-secret'))) return void res.status(404).end()
    next()
  })

  router.post('/prepare', (req, res) => {
    const body = req.body as {
      text?: unknown
      threadId?: unknown
      thread?: unknown
      askAgent?: unknown
      runner?: unknown
    }
    const text = typeof body.text === 'string' ? body.text : ''
    const mentioned = mentionedRole(text)
    const thread = Array.isArray(body.thread) ? (body.thread as ChatMessage[]) : []
    const answers =
      typeof body.threadId === 'string' && body.threadId && body.askAgent === true
        ? runLifecycle.answerable(thread, mentioned ? { agent: mentioned.name } : {})
        : []
    const runner = parseRunnerPick(body.runner)
    res.json({
      mentionedName: mentioned?.name ?? null,
      runner: runner ?? null,
      answers: answers.map((run) => ({ runId: run.id, messageId: run.chatMessageId ?? null })),
    })
  })

  router.post('/consume', async (req, res, next) => {
    try {
      const userId = String((req.body as { userId?: unknown }).userId ?? '')
      const gate = await allowance.consumeResidentTask(userId)
      res.json({
        ok: gate.ok,
        used: gate.used,
        limit: gate.limit,
        metered: gate.ok && !gate.byoModel,
      })
    } catch (error) {
      next(error)
    }
  })

  router.post('/stop-info', (req, res) => {
    const id = typeof (req.body as { id?: unknown })?.id === 'string' ? String((req.body as { id: string }).id) : ''
    res.json(chatStopInfo(id))
  })

  router.post('/refund', async (req, res, next) => {
    try {
      const userId = String((req.body as { userId?: unknown }).userId ?? '')
      if (userId) await allowance.giveBackResidentTask(userId)
      res.status(204).end()
    } catch (error) {
      next(error)
    }
  })

  router.post('/committed', (req, res) => {
    const body = req.body as {
      message?: ChatMessage
      reopened?: ChatMessage[]
      answerRunIds?: string[]
    }
    if (!body.message) return void res.status(400).json({ error: 'message required' })
    actions.rustChatCommitted(
      body.message,
      Array.isArray(body.reopened) ? body.reopened : [],
      Array.isArray(body.answerRunIds) ? body.answerRunIds : [],
    )
    res.status(204).end()
  })

  return router
}
