/*
 * ADR 0019: each table has one server that writes it, named in
 * `server/db/tableOwners.ts`. The tables each server writes are read from its
 * code, so a write added on the wrong side fails here.
 */
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { getTableName, isTable } from 'drizzle-orm'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'
import * as authSchema from '../server/db/auth-schema.ts'
import * as schema from '../server/db/schema.ts'
import {
  CANVAS_OWNER_TABLES,
  NODE_ACCOUNT_DELETION,
  NODE_CANVAS_WRITERS,
  NODE_WITHOUT_RUST,
  NODE_WORKER_ROWS,
  RUST_TRIAL_TABLES,
  TABLE_OWNERS,
  tableOwner,
} from '../server/db/tableOwners.ts'

const root = path.resolve(import.meta.dirname, '..')
const SQL_WRITE =
  /\b(?:insert\s+into|update(?!\s+(?:set|of|skip|nowait)\b)|delete\s+from|merge\s+into|truncate(?:\s+table)?|copy)\s+(?:only\s+)?(?:\\?"?public\\?"?\.)?\\?"?([a-z_]+)/gi

const SQL_VERB = /\b(?:insert\s+into|update|delete\s+from|merge\s+into|truncate(?:\s+table)?|copy)\s+(?:only\s+)?$/i

/** `resealSecrets` goes over a list of tables, which types cannot name. */
const ANY_TABLE = ['server/secretBackfill.ts']

interface Write {
  table: string
  file: string
}

const names = new Set<string>(
  [...Object.values(schema), ...Object.values(authSchema)].filter(isTable).map((table) => getTableName(table)),
)

function filesIn(folder: string, extension: string): string[] {
  return readdirSync(path.join(root, folder), { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith(extension))
    .map((file) => path.posix.join(folder, file.split(path.sep).join('/')))
}

/** Prose matches too ("update the"): only names of tables count. */
const sqlWrites = (text: string, file: string): Write[] =>
  [...text.matchAll(SQL_WRITE)]
    .map((found) => ({ table: found[1]!.toLowerCase(), file }))
    .filter(({ table }) => names.has(table))

const rustWrites = () =>
  ['.sql', '.rs'].flatMap((extension) =>
    filesIn('crates/diazo-server', extension)
      .filter((file) => !file.startsWith('crates/diazo-server/tests/'))
      .flatMap((file) => sqlWrites(readFileSync(path.join(root, file), 'utf8').replace(/^\s*\/\/.*$/gm, ''), file)),
  )

function nodeWrites(): { writes: Write[]; unnamed: string[] } {
  const { config } = ts.readConfigFile(path.join(root, 'tsconfig.json'), (file) => ts.sys.readFile(file))
  const { options } = ts.parseJsonConfigFileContent(config, ts.sys, root)
  const files = filesIn('server', '.ts')
  const program = ts.createProgram(
    files.map((file) => path.join(root, file)),
    { ...options, noEmit: true },
  )
  const checker = program.getTypeChecker()
  const writes: Write[] = []
  const unnamed: string[] = []

  /** The table names a Drizzle type stands for; undefined when it is no table. */
  function tablesOf(type: ts.Type, at: ts.Node): (string | undefined)[] | undefined {
    if (type.isUnion()) return type.types.flatMap((part) => tablesOf(part, at) ?? [])
    const inner = type.getProperty('_')
    const config = inner && checker.getTypeOfSymbolAtLocation(inner, at)
    if (!config?.getProperty('columns')) return undefined
    const name = config.getProperty('name')
    const literal = name && checker.getTypeOfSymbolAtLocation(name, at)
    return [literal?.isStringLiteral() ? literal.value : undefined]
  }

  const addTables = (expression: ts.Expression, file: string): void => {
    for (const table of tablesOf(checker.getTypeAtLocation(expression), expression) ?? []) {
      if (table) writes.push({ table, file })
      else unnamed.push(file)
    }
  }

  for (const file of files) {
    const source = program.getSourceFile(path.join(root, file))!
    const visit = (node: ts.Node): void => {
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        ['insert', 'update', 'delete'].includes(node.expression.name.text) &&
        node.arguments.length === 1
      ) {
        addTables(node.arguments[0]!, file)
      }
      if (ts.isStringLiteralLike(node)) writes.push(...sqlWrites(node.text, file))
      if (ts.isTemplateExpression(node)) {
        writes.push(...sqlWrites(node.getText(source), file))
        let before = node.head.text
        for (const { expression, literal } of node.templateSpans) {
          if (SQL_VERB.test(before)) addTables(expression, file)
          before = literal.text
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
  }
  return { writes, unnamed }
}

const listed = (writes: Write[]) => [...new Set(writes.map(({ table, file }) => `${table} in ${file}`))].sort()

describe('each table has one server that writes it', () => {
  it('names an owner for every table, and no other', () => {
    expect(Object.keys(TABLE_OWNERS).sort()).toEqual([...names].sort())
  })

  it("lets Rust write only Rust's tables", () => {
    const writes = rustWrites()
    expect(
      listed(writes.filter(({ table }) => TABLE_OWNERS[table] !== 'rust' && !RUST_TRIAL_TABLES.includes(table))),
    ).toEqual([])
    const written = new Set(writes.map(({ table }) => table))
    expect([...written].sort()).toEqual(
      [...names].filter((table) => TABLE_OWNERS[table] === 'rust' || RUST_TRIAL_TABLES.includes(table)).sort(),
    )
  })

  it('gives the canvas tables to Rust only when CANVAS_OWNER=rust', () => {
    expect(CANVAS_OWNER_TABLES.length).toBeGreaterThan(0)
    for (const table of names) {
      expect(tableOwner(table, 'node')).toBe(TABLE_OWNERS[table])
      if (CANVAS_OWNER_TABLES.includes(table)) {
        expect(RUST_TRIAL_TABLES).toContain(table)
        expect(tableOwner(table, 'rust')).toBe('rust')
      } else {
        expect(tableOwner(table, 'rust')).toBe(TABLE_OWNERS[table])
      }
    }
  })

  it("lets Node write only Node's tables, save where it works without Rust and the account deletion", () => {
    const { writes, unnamed } = nodeWrites()
    expect([...new Set(unnamed)]).toEqual(ANY_TABLE)
    expect(listed(writes.filter(({ table }) => TABLE_OWNERS[table] !== 'node'))).toEqual(
      [...NODE_WITHOUT_RUST, ...NODE_ACCOUNT_DELETION, ...NODE_WORKER_ROWS].sort(),
    )
    const canvasWrites = writes.filter(({ table }) => CANVAS_OWNER_TABLES.includes(table))
    expect([...new Set(canvasWrites.map(({ file }) => file))].sort()).toEqual([...NODE_CANVAS_WRITERS].sort())
  }, 120_000)
})
