/*
 * The queries of the Rust server, on a database made by the migrations of the
 * Node server, which owns the schema (ADR 0017). Each is a file, so that a new
 * one is tested here without a word.
 */
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { startDatabase } from './workerRig.ts'

const CRATE = path.join(import.meta.dirname, '..', 'crates', 'diazo-server')
const read = (...file: string[]) => readFileSync(path.join(CRATE, ...file), 'utf8')
const QUERIES = readdirSync(path.join(CRATE, 'queries'))

describe('the queries of the Rust server', () => {
  let database: Awaited<ReturnType<typeof startDatabase>>
  let client: pg.Client

  beforeAll(async () => {
    database = await startDatabase()
    client = new pg.Client(database.pg.url)
    await client.connect()
  })

  afterAll(async () => {
    await client?.end()
    await database?.remove()
  })

  it.each(QUERIES)('%s fits the schema', async (file) => {
    const query = read('queries', file)
    const parameters = new Set(query.match(/\$\d+/g))
    await client.query(
      query,
      Array.from(parameters, () => null),
    )
  })

  it('are all in the folder read here', () => {
    const sources = readdirSync(path.join(CRATE, 'src'), { encoding: 'utf8', recursive: true })
    const elsewhere = sources.filter(
      (file) => file.endsWith('.rs') && /(^|")\s*(select|insert into|update|delete from)\s/im.test(read('src', file)),
    )
    expect(QUERIES).not.toEqual([])
    expect(elsewhere).toEqual([])
  })
})
