import { DrizzleQueryError } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { loggable, WriteLost } from '../server/db/failure.ts'
import {
  allLanded,
  asJob,
  follow,
  followAll,
  landed,
  RECENT_MS,
  swallow,
  unfollow,
  waitedFor,
} from '../server/db/writeLog.ts'

/**
 * The writes nobody waits for, when a worker has to be told that they are in
 * the database (server/db/writeLog.ts): the refused ones are made again, in
 * the order they were asked for, and `landed` says when all of them are there.
 */

/** A table of one row, and a database that can go away. */
let row = ''
let away: Error | undefined
const made: string[] = []

async function save(value: string) {
  if (away) throw away
  made.push(value)
  row = value
}
const write = (value: string) => swallow(save(value), () => save(value))
const gone = () => new Error('Connection terminated')
const refusedForGood = () => Object.assign(new Error('value out of range'), { code: '22003' })

beforeEach(() => {
  row = ''
  away = undefined
  made.length = 0
  vi.spyOn(console, 'error').mockImplementation(() => {})
  follow('job')
})

afterEach(() => {
  unfollow('job')
  vi.restoreAllMocks()
})

describe('the writes of a job', () => {
  it('have not landed while the database refuses one, and do once it takes it', async () => {
    away = gone()
    asJob('job', () => write('one'))
    await expect(landed('job')).rejects.toThrow('Connection terminated')
    await expect(landed('job')).rejects.toThrow('Connection terminated')
    away = undefined
    await landed('job')
    expect(row).toBe('one')
    await landed('job')
    expect(made).toEqual(['one'])
  })

  it('are made again in order: the last one to write a row still has the last word', async () => {
    away = gone()
    asJob('job', () => write('one'))
    await vi.waitFor(() => expect(console.error).toHaveBeenCalled())
    away = undefined
    /* written since, by a person for example */
    write('two')
    await landed('job')
    expect(row).toBe('two')
    expect(made).toEqual(['two', 'one', 'two'])
  })

  it('are said to be lost, once, when the database will never take one', async () => {
    away = refusedForGood()
    asJob('job', () => write('one'))
    await expect(landed('job')).rejects.toBeInstanceOf(WriteLost)
    await landed('job')
  })

  it('are said to be lost when one cannot be made again', async () => {
    asJob('job', () => swallow(Promise.reject(gone())))
    await expect(landed('job')).rejects.toBeInstanceOf(WriteLost)
  })
})

describe('the log of a refused write', () => {
  const query = (cause: Error) =>
    new DrizzleQueryError('insert into "agent_jobs" values ($1)', ['the words of a run'], cause)

  it('has the reason and never what was written', () => {
    const cause = Object.assign(new Error('invalid input syntax for type json'), { code: '22P02' })
    const said = 'the database refused a query: invalid input syntax for type json (22P02)'
    expect(loggable(query(cause))).toBe(said)
    expect(loggable(new WriteLost(query(cause)))).toBe(said)
    swallow(Promise.reject(query(cause)))
    return vi.waitFor(() => expect(console.error).toHaveBeenCalledWith('[db] write failed', said))
  })

  it('keeps any other error whole', () => {
    const err = new Error('something else')
    expect(loggable(err)).toBe(err)
  })
})

describe('any other write', () => {
  it('is tried once, as before, and no job waits for it', async () => {
    away = gone()
    write('by a person')
    asJob('not followed', () => write('inline'))
    away = undefined
    await landed('job')
    await landed('not followed')
    expect(made).toEqual([])
    expect(console.error).toHaveBeenCalledTimes(2)
  })
})

/* last: there is no way back from a stop */
describe('the writes of a process that stops', () => {
  it('have all landed once the database is back, those refused just before the signal included', async () => {
    const refusals = (count: number) => vi.waitFor(() => expect(console.error).toHaveBeenCalledTimes(count))
    away = gone()
    write('long before')
    await refusals(1)
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + RECENT_MS })
    onTestFinished(() => void vi.useRealTimers())
    write('just before')
    away = refusedForGood()
    write('never')
    await refusals(3)
    away = undefined
    await waitedFor('row', () => save('waited for'))
    away = gone()
    await expect(waitedFor('row', () => save('told that it failed'))).rejects.toThrow('Connection terminated')
    made.length = 0
    write('under way')
    followAll()
    write('after')
    await expect(allLanded()).rejects.toThrow('Connection terminated')
    away = undefined
    await allLanded()
    expect(made).toEqual(['just before', 'never', 'waited for', 'under way', 'after'])
    await allLanded()
    expect(made).toHaveLength(5)
  })
})
