import { describe, expect, it, vi } from 'vitest'
import { catalogSender } from '../src/lib/catalogSender'

/** A desktop polls every three seconds; its list rides on the polls that need it. */
describe('the models a desktop sends', () => {
  it('go once, then again when they change or when the server asks', async () => {
    const sent: (readonly string[] | undefined)[] = []
    const answers: { wantsCatalog?: boolean }[] = []
    const send = vi.fn(async (models: readonly string[] | undefined) => {
      sent.push(models)
      return answers.shift() ?? {}
    })
    const sender = catalogSender<string>()
    await sender.poll(['a'], send)
    await sender.poll(['a'], send)
    /* the same models read again are the same list */
    await sender.poll([...'a'], send)
    expect(sent).toEqual([['a'], undefined, undefined])
    await sender.poll(['a', 'b'], send)
    expect(sent.at(-1)).toEqual(['a', 'b'])
    /* the server restarted: it says so, and the next poll carries the list */
    answers.push({ wantsCatalog: true })
    await sender.poll(['a', 'b'], send)
    expect(sent.at(-1)).toBeUndefined()
    await sender.poll(['a', 'b'], send)
    expect(sent.at(-1)).toEqual(['a', 'b'])
  })

  it('say that the CLI listed none, and stay silent for a shell that never asks', async () => {
    const sent: unknown[] = []
    const send = async (models: readonly string[] | undefined) => {
      sent.push(models)
      return {}
    }
    await catalogSender<string>().poll([], send)
    await catalogSender<string>().poll(undefined, send)
    expect(sent).toEqual([[], undefined])
  })

  it('are sent again after a poll that did not get through', async () => {
    const sender = catalogSender<string>()
    await expect(sender.poll(['a'], () => Promise.reject(new Error('offline')))).rejects.toThrow('offline')
    const send = vi.fn(async (_models: readonly string[] | undefined) => ({}))
    await sender.poll(['a'], send)
    expect(send).toHaveBeenCalledWith(['a'])
  })
})
