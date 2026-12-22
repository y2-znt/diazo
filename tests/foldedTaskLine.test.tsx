// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Run } from '../shared/runs'
import type { AgentTask, Canvas, Presence } from '../shared/types'

/* The one line the task cards fold into while the properties are open: it has
   no second line to name the agent, so its title says who draws what. */

vi.mock('../src/lib/posthog', () => ({ posthog: { capture: vi.fn() } }))
vi.mock('../src/components/TeamAllowance', () => ({ isResidentLimit: () => false }))

const { useStore } = await import('../src/lib/store')
const { AgentTaskStack } = await import('../src/components/editor/AgentTaskStack')

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

const task = (patch: Partial<AgentTask> = {}) =>
  ({
    id: 't1',
    agentName: 'Diazo',
    status: 'Adding the yearly toggle',
    frameIds: ['f1'],
    startedAt: 1,
    ...patch,
  }) as AgentTask

const presence = (activeFrameId: string): Record<string, Presence> => ({
  'agent:Diazo': { clientId: 'agent:Diazo', name: 'Diazo', color: '#000', kind: 'agent', activeFrameId },
})

function line(tasks: AgentTask[], presences: Record<string, Presence>): string | null | undefined {
  const frames = [
    { id: 'f1', name: 'Pricing — Toggle' },
    { id: 'f2', name: 'Landing — Hero' },
  ]
  useStore.setState({
    canvas: { id: 'c', role: 'edit', pages: [{ id: 'p', name: 'Page' }], frames } as unknown as Canvas,
    runs: [{ id: 'r1', agent: 'Diazo', state: 'running', frameIds: ['f1', 'f2'] } as Run],
    pendingFrames: {},
    streams: {},
    tasks,
    presences,
  })
  act(() => root.render(<AgentTaskStack folded onShowAll={() => {}} />))
  return container.querySelector('[data-tasks-folded]')?.textContent
}

describe('the folded task line', () => {
  it('names the agent and the frame it draws', () => {
    expect(line([task()], presence('f1'))).toBe('Diazo is drafting Pricing — Toggle')
  })

  it('counts the tasks behind it', () => {
    expect(line([task(), task({ id: 't2' }), task({ id: 't3' })], presence('f1'))).toBe(
      'Diazo is drafting Pricing — Toggle2 more',
    )
  })

  it('keeps the task’s own words while the agent is on another frame', () => {
    expect(line([task()], presence('f2'))).toBe('Adding the yearly toggle')
  })

  it('keeps the task’s own words for another agent’s work on the frame', () => {
    expect(line([task({ agentName: 'Claude Code' })], presence('f1'))).toBe('Adding the yearly toggle')
  })
})
