/*
 * Copies everything a PGlite database holds into an empty Postgres that has the
 * same tables, then compares the two (ADR 0018). A Postgres cannot open the
 * folder of a PGlite: one is built for 32 bits, the other for 64.
 */
import type { PGlite } from '@electric-sql/pglite'
import { createWriteStream } from 'node:fs'
import { rm } from 'node:fs/promises'
import path from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import pg from 'pg'

/** What one step reads, on average. PGlite holds it in memory. */
const STEP_BYTES = 32 * 1024 * 1024
const PAGE_BYTES = 8192

const OURS = `n.nspname not in ('pg_catalog', 'information_schema', 'pg_toast', 'drizzle')`

const TABLES = `
  select format('%I.%I', n.nspname, c.relname) as name,
         string_agg(format('%I', a.attname), ', ' order by a.attname) as columns,
         (pg_relation_size(c.oid) / ${PAGE_BYTES})::int as pages,
         pg_table_size(c.oid)::float8 as bytes
  from pg_class c
  join pg_namespace n on n.oid = c.relnamespace
  join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped and a.attgenerated = ''
  where c.relkind = 'r' and ${OURS}
  group by c.oid, n.nspname, c.relname
  order by 1`

const SEQUENCES = `
  select format('%I.%I', n.nspname, c.relname) as name
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
  where c.relkind = 'S' and ${OURS}
  order by 1`

const SCHEMA = `
  select format('column %s.%s %s %s %s', c.oid::regclass, a.attname, format_type(a.atttypid, a.atttypmod),
                a.attnotnull, pg_get_expr(d.adbin, d.adrelid)) as line
  from pg_class c
  join pg_namespace n on n.oid = c.relnamespace
  join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
  left join pg_attrdef d on d.adrelid = c.oid and d.adnum = a.attnum
  where c.relkind in ('r', 'v', 'm', 'p') and ${OURS}
  union all
  select pg_get_indexdef(i.indexrelid)
  from pg_index i join pg_class c on c.oid = i.indexrelid join pg_namespace n on n.oid = c.relnamespace
  where ${OURS}
  union all
  select format('constraint %s on %s: %s', k.conname, k.conrelid::regclass, pg_get_constraintdef(k.oid))
  from pg_constraint k join pg_namespace n on n.oid = k.connamespace
  where k.contype <> 'n' and ${OURS}
  union all
  select format('trigger %s', pg_get_triggerdef(t.oid))
  from pg_trigger t join pg_class c on c.oid = t.tgrelid join pg_namespace n on n.oid = c.relnamespace
  where not t.tgisinternal and ${OURS}
  union all
  select format('function %s', p.oid::regprocedure)
  from pg_proc p join pg_namespace n on n.oid = p.pronamespace
  where ${OURS}`

interface Table {
  name: string
  columns: string
  pages: number
  bytes: number
}

type Read = <T>(sql: string) => Promise<T[]>

/** `scratch` is an empty folder both this process and Postgres can use. */
export async function movePglite(
  from: PGlite,
  to: string | pg.ClientConfig,
  scratch: string,
): Promise<{ tables: number; rows: number }> {
  const client = new pg.Client(typeof to === 'string' ? { connectionString: to } : to)
  /* if Postgres dies, the query under way fails; without a listener the process ends */
  client.on('error', () => {})
  const old: Read = async <T>(sql: string) => (await from.query<T>(sql)).rows
  const fresh: Read = async <T>(sql: string) => (await client.query(sql)).rows as T[]
  await client.connect()
  try {
    /* both write a time the same way, and a row can come before the one it
       points to */
    await from.exec(`set timezone = 'UTC'`)
    await client.query(`set timezone = 'UTC'; set session_replication_role = replica`)
    differences('the tables', await lines(old, SCHEMA), await lines(fresh, SCHEMA))

    const tables = await old<Table>(TABLES)
    for (const table of await fresh<Table>(TABLES)) await client.query(`truncate ${table.name} cascade`)
    for (const table of tables) await copy(from, client, table, scratch)
    const sequences = await old<{ name: string }>(SEQUENCES)
    for (const { name } of sequences) {
      const [at] = await old<{ last: string; called: boolean }>(
        `select last_value::text as last, is_called as called from ${name}`,
      )
      if (at) await client.query('select setval($1, $2, $3)', [name, at.last, at.called])
    }

    let rows = 0
    for (const { name, columns } of tables) {
      const [before] = await old<Content>(content(name, columns))
      const [after] = await fresh<Content>(content(name, columns))
      if (!before || before.rows !== after?.rows || before.sum !== after.sum) {
        throw new Error(`${name} is not the same after the copy (${before?.rows} rows, then ${after?.rows})`)
      }
      rows += Number(before.rows)
    }
    for (const { name } of sequences) {
      const state = `select last_value::text || is_called::text as line from ${name}`
      differences(name, await lines(old, state), await lines(fresh, state))
    }
    await client.query('analyze')
    return { tables: tables.length, rows }
  } finally {
    await client.end()
  }
}

/** Through a file, a few pages at a time: a whole table may not fit in memory. */
async function copy(from: PGlite, to: pg.Client, table: Table, scratch: string): Promise<void> {
  const file = path.join(scratch, 'rows')
  const step = Math.max(1, Math.floor((table.pages * STEP_BYTES) / Math.max(table.bytes, 1)))
  for (let page = 0; page < table.pages; page += step) {
    const { blob } = await from.query(
      `copy (select ${table.columns} from ${table.name}
             where ctid >= '(${page},0)' and ctid < '(${page + step},0)') to '/dev/blob'`,
    )
    if (!blob?.size) continue
    await pipeline(Readable.fromWeb(blob.stream() as never), createWriteStream(file, { mode: 0o600 }))
    await to.query(`copy ${table.name} (${table.columns}) from ${pg.escapeLiteral(file)}`)
  }
  await rm(file, { force: true })
}

interface Content {
  rows: string
  sum: string | null
}

/** The order of the rows does not count. */
const content = (table: string, columns: string) => `
  select count(*)::text as rows, sum(('x' || left(md5(row(${columns})::text), 15))::bit(60)::bigint)::text as sum
  from ${table}`

const lines = async (read: Read, sql: string) =>
  (await read<{ line: string }>(sql)).map(({ line }) => line).sort((a, b) => (a < b ? -1 : 1))

function differences(what: string, before: string[], after: string[]): void {
  const only = [
    ...before.filter((line) => !after.includes(line)).map((line) => `- ${line}`),
    ...after.filter((line) => !before.includes(line)).map((line) => `+ ${line}`),
  ]
  if (only.length) throw new Error(`${what}: not the same after the copy\n${only.slice(0, 10).join('\n')}`)
}
