import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import express from 'express'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
const mocks = vi.hoisted(() => ({
  wake: vi.fn(),
  online: vi.fn(),
  poll: vi.fn(),
  wantsCatalog: vi.fn(),
  cancel: vi.fn(),
  save: vi.fn(),
}))
vi.mock('../server/auth.ts', () => ({ isBanned: async () => false }))
vi.mock('../server/resident.ts', () => ({ onFeedback: mocks.wake }))
vi.mock('../server/access.ts', () => ({ canEditCanvas: () => true }))
vi.mock('../server/store.ts', () => ({ store: { canvases: new Map([['canvas', { id: 'canvas' }]]) } }))
vi.mock('../server/localAgentPreferences.ts', () => ({
  getLocalAgentPreference: async () => ({ enabled: true, model: 'claude-sonnet-5' }),
  saveLocalAgentPreference: mocks.save,
}))
vi.mock('../server/acpAgentPreferences.ts', () => ({
  getAcpPreference: async () => ({ enabled: true, model: 'swe-2-1' }),
  saveAcpPreference: vi.fn(),
}))
vi.mock('../server/localAgentRuns.ts', () => ({ localAgentRuns: mocks }))
import { localAgentRouter } from '../server/localAgent.ts'
import { claudeCatalog } from '../shared/localAgent.ts'
import { CLAUDE_CODE_LISTED } from './claudeCodeList.ts'
let server: Server
let origin: string
beforeAll(async () => {
  const app = express()
  app.use(express.json())
  app.use((req, _res, next) => {
    req.user = { id: 'alice' } as typeof req.user
    next()
  })
  app.use(localAgentRouter)
  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve)
  })
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
})
beforeEach(() => {
  vi.clearAllMocks()
  mocks.online.mockReturnValue(true)
  mocks.poll.mockReturnValue(null)
  mocks.wantsCatalog.mockReturnValue(false)
})
const DEVICE = '12345678-1234-4234-8234-123456789abc'
const poll = (more: object = {}, path = '/poll') =>
  fetch(`${origin}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceId: DEVICE, ...more }),
  })
it('does not sweep canvases on repeated idle polls from online desktops', async () => {
  for (let i = 0; i < 3; i++) expect((await poll()).status).toBe(200)
  expect(mocks.wake).not.toHaveBeenCalled()
})
it('wakes queued work when a desktop comes online', async () => {
  mocks.online.mockReturnValueOnce(false)
  expect((await poll()).status).toBe(200)
  expect(mocks.wake).toHaveBeenCalledExactlyOnceWith('canvas')
  await poll()
  expect(mocks.wake).toHaveBeenCalledOnce()
})

it('takes the models Claude Code lists with a poll, and asks for them when it has none', async () => {
  const catalog = claudeCatalog(CLAUDE_CODE_LISTED)
  mocks.wantsCatalog.mockReturnValueOnce(true)
  expect(await (await poll()).json()).toEqual({ job: null, enabled: true, wantsCatalog: true })
  expect(mocks.poll).toHaveBeenLastCalledWith('alice', DEVICE, expect.any(Number), 'claude', undefined)
  expect(await (await poll({ catalog })).json()).toMatchObject({ wantsCatalog: false })
  expect(mocks.poll).toHaveBeenLastCalledWith('alice', DEVICE, expect.any(Number), 'claude', catalog)
  /* it answered, and listed nothing */
  expect((await poll({ catalog: [] })).status).toBe(200)
  mocks.poll.mockClear()
  for (const bad of [[{ id: '--model', name: 'x' }], [{ id: 'claude-opus-5-6' }], 'opus', Array(101).fill(catalog[0])])
    expect((await poll({ catalog: bad })).status).toBe(400)
  expect(mocks.poll).not.toHaveBeenCalled()
})
it('wakes the work of a desktop agent once it can run, not on a first poll that says too little', async () => {
  /* Devin polled, and the server has yet to hear what it lists */
  mocks.online.mockReturnValue(false)
  expect((await poll({}, '/acp/devin/poll')).status).toBe(200)
  expect(mocks.wake).not.toHaveBeenCalled()
  mocks.online.mockReturnValueOnce(false).mockReturnValue(true)
  const catalog = [{ id: 'swe-2-1', name: 'SWE-2.1', family: 'SWE-2.1' }]
  expect((await poll({ catalog }, '/acp/devin/poll')).status).toBe(200)
  expect(mocks.poll).toHaveBeenLastCalledWith('alice', DEVICE, expect.any(Number), 'devin', catalog)
  expect(mocks.wake).toHaveBeenCalledExactlyOnceWith('canvas')
})

it('preserves an in-flight run when changing the selected model', async () => {
  const response = await fetch(origin, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled: true, model: 'claude-opus-5' }),
  })
  expect(response.status).toBe(200)
  expect(mocks.save).toHaveBeenCalledExactlyOnceWith('alice', { enabled: true, model: 'claude-opus-5' })
  expect(mocks.cancel).not.toHaveBeenCalled()
})
it('cancels an in-flight run when local execution is explicitly disabled', async () => {
  const response = await fetch(origin, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled: false, model: 'claude-opus-5' }),
  })
  expect(response.status).toBe(200)
  expect(mocks.cancel).toHaveBeenCalledExactlyOnceWith('alice')
})
