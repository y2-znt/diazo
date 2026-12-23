import { expect, it } from 'vitest'
import { threadOfRun, waitsOnPlan } from '../src/lib/runThread'
import type { Run } from '../shared/runs'
import { aPlan, aRun, told } from './askRows'

it('knows the conversation a run belongs to', () => {
  const card = { ...aRun('running', { threadId: 'q1', taskId: 't' }), chatMessageId: undefined } as unknown as Run
  expect(threadOfRun(card)).toBe('q1')
  expect(threadOfRun(aRun('running'))).toBe('q1')
  expect(threadOfRun(undefined)).toBeUndefined()
})

it('tells a plan from a question', () => {
  const waits = aRun('needs_input')
  expect(waitsOnPlan([told('a1', 'A plan', 2, { plan: aPlan() })], waits)).toBe(true)
  expect(waitsOnPlan([told('a1', 'A plan', 2, { plan: aPlan({ status: 'canceled' }) })], waits)).toBe(false)
  /* the last word of the thread decides, the log is newest first */
  expect(waitsOnPlan([told('a2', 'Which font?', 3), told('a1', 'A plan', 2, { plan: aPlan() })], waits)).toBe(false)
})
