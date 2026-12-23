// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentRunners } from '../shared/agentRunner.ts'
const mocks = vi.hoisted(() => ({ runners: vi.fn(), saveLastPick: vi.fn(), saveFavoriteModels: vi.fn() }))
vi.mock('../src/lib/api', () => ({
  api: {
    agentRunners: mocks.runners,
    saveLastPick: mocks.saveLastPick,
    saveFavoriteModels: mocks.saveFavoriteModels,
  },
}))
import { latestSave } from '../src/lib/latestSave.ts'

/* The pick's way from the browser that kept it to the person who made it: the
   store is built afresh for each case, as a page load does. */
const KEY = 'doop:agent-runner'
const answer: AgentRunners = {
  runners: [{ provider: 'chatgpt', name: 'ChatGPT', model: 'gpt-5.6-terra', models: [] }],
  default: 'chatgpt',
  favorites: [],
}
const old = { provider: 'chatgpt', model: 'gpt-5.6-sol', effort: 'xhigh' }
const load = async (reply: AgentRunners) => {
  vi.resetModules()
  mocks.runners.mockResolvedValue(reply)
  const store = await import('../src/lib/runnerPick.ts')
  await store.loadRunners()
  await vi.waitFor(() => expect(mocks.runners).toHaveBeenCalled())
  await new Promise((resolve) => setTimeout(resolve, 0))
  return store
}
const copy = () => JSON.parse(localStorage.getItem(KEY) ?? 'null') as unknown

beforeEach(() => {
  vi.resetAllMocks()
  localStorage.clear()
  mocks.saveLastPick.mockResolvedValue({})
  mocks.saveFavoriteModels.mockResolvedValue({})
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('the pick this browser kept', () => {
  it('goes up once when the server has none, as the notch it was', async () => {
    localStorage.setItem(KEY, JSON.stringify(old))
    const { currentRunnerPick } = await load(answer)
    expect(mocks.saveLastPick).toHaveBeenCalledTimes(1)
    expect(mocks.saveLastPick).toHaveBeenCalledWith({ provider: 'chatgpt', model: 'gpt-5.6-sol', effort: 'max' })
    expect(currentRunnerPick()).toMatchObject({ model: 'gpt-5.6-sol', effort: 'max' })
    expect(copy()).toMatchObject({ model: 'gpt-5.6-sol', synced: true })
    await load({ ...answer, lastPick: { provider: 'chatgpt', model: 'gpt-5.6-sol', effort: 'max' } })
    expect(mocks.saveLastPick).toHaveBeenCalledTimes(1)
  })

  it('is kept for the next load when it could not be sent', async () => {
    localStorage.setItem(KEY, JSON.stringify(old))
    mocks.saveLastPick.mockRejectedValueOnce(new Error('offline'))
    const { currentRunnerPick } = await load(answer)
    expect(copy()).toEqual(old)
    expect(currentRunnerPick()).toMatchObject({ model: 'gpt-5.6-sol' })
    await load(answer)
    expect(mocks.saveLastPick).toHaveBeenCalledTimes(2)
  })

  it('gives way to the one the server has', async () => {
    localStorage.setItem(KEY, JSON.stringify(old))
    const { currentRunnerPick } = await load({
      ...answer,
      lastPick: { provider: 'chatgpt', model: 'gpt-6-astra', effort: 'low' },
    })
    expect(mocks.saveLastPick).not.toHaveBeenCalled()
    expect(currentRunnerPick()).toMatchObject({ model: 'gpt-6-astra', effort: 'low' })
  })

  it('is not another person’s: a copy already sent that the server does not know is dropped', async () => {
    localStorage.setItem(KEY, JSON.stringify({ ...old, synced: true }))
    const { currentRunnerPick } = await load(answer)
    expect(mocks.saveLastPick).not.toHaveBeenCalled()
    expect(copy()).toBeNull()
    expect(currentRunnerPick()).toMatchObject({ model: 'gpt-5.6-terra', effort: 'medium' })
  })

  it('stays put while the server cannot read its own', async () => {
    localStorage.setItem(KEY, JSON.stringify(old))
    const { favorites: _favorites, ...unread } = answer
    const { currentRunnerPick } = await load(unread)
    expect(mocks.saveLastPick).not.toHaveBeenCalled()
    expect(copy()).toEqual(old)
    expect(currentRunnerPick()).toMatchObject({ model: 'gpt-5.6-sol' })
  })
})

describe('the favourites', () => {
  it('stop at the limit in words, and save nothing', async () => {
    const favorites = Array.from({ length: 30 }, (_, i) => ({
      provider: 'chatgpt' as const,
      model: `m-${i}`,
      name: `M ${i}`,
      connection: 'ChatGPT',
      available: true,
    }))
    const { useRunnerPick } = await load({ ...answer, favorites })
    useRunnerPick.getState().toggleFavorite({ ...favorites[0]!, model: 'one-more' })
    expect(useRunnerPick.getState().problem).toBe('favoritesFull')
    expect(mocks.saveFavoriteModels).not.toHaveBeenCalled()
  })
})

describe('latestSave', () => {
  it('sends one save at a time and only the newest of those that waited', async () => {
    const settle: (() => void)[] = []
    const save = vi.fn((_value: number) => new Promise<void>((resolve) => settle.push(resolve)))
    const show = vi.fn()
    const saves = latestSave<number>({ save, read: async () => undefined, show, failed: vi.fn() })
    for (const value of [1, 2, 3]) saves.push(value)
    expect(show.mock.calls.map(([value]) => value)).toEqual([1, 2, 3])
    expect(save).toHaveBeenCalledTimes(1)
    settle.shift()!()
    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(2))
    expect(save).toHaveBeenLastCalledWith(3)
    settle.shift()!()
    await vi.waitFor(() => expect(saves.busy()).toBe(false))
  })

  it('goes back to the last value that was saved', async () => {
    const show = vi.fn()
    const failed = vi.fn()
    const save = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('down'))
    const saves = latestSave<number>({ save, read: () => Promise.reject(new Error('down')), show, failed })
    saves.confirm(0)
    saves.push(1)
    await vi.waitFor(() => expect(saves.busy()).toBe(false))
    saves.push(2)
    await vi.waitFor(() => expect(failed).toHaveBeenCalled())
    expect(show).toHaveBeenLastCalledWith(1)
  })
  it('then shows what the server holds, unless the person changed it meanwhile', async () => {
    const show = vi.fn()
    const save = vi.fn().mockRejectedValue(new Error('refused'))
    let answer = (_value: number) => {}
    const read = vi.fn(() => new Promise<number>((resolve) => (answer = resolve)))
    const saves = latestSave<number>({ save, read, show, failed: vi.fn() })
    saves.confirm(0)
    saves.push(1)
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1))
    expect(show).toHaveBeenLastCalledWith(0)
    answer(7)
    await vi.waitFor(() => expect(show).toHaveBeenLastCalledWith(7))

    saves.push(2)
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2))
    save.mockResolvedValue(undefined)
    saves.push(3)
    answer(8)
    await vi.waitFor(() => expect(saves.busy()).toBe(false))
    expect(show).toHaveBeenLastCalledWith(3)
  })
})
