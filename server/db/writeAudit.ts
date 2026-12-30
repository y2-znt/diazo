import { getTableName, isTable } from 'drizzle-orm'
import { env } from '../env.ts'
import { RUST_CANVAS_OFF } from '../canvasOwnerMode.ts'
import { tableOwner } from './tableOwners.ts'

/** A Node write to a table Rust owns in canvas owner mode. */
export class RustOwnedTableWrite extends Error {
  constructor(readonly table: string) {
    super(`${RUST_CANVAS_OFF} (${table})`)
    this.name = 'RustOwnedTableWrite'
  }
}

export function auditNodeTableWrite(table: string | undefined): void {
  if (!table || env.CANVAS_OWNER !== 'rust') return
  if (tableOwner(table, 'rust') === 'rust') throw new RustOwnedTableWrite(table)
}

/** Wraps a Drizzle database or transaction so every insert/update/delete on a
 *  canvas table is refused while Rust owns canvases. */
export function auditWriter<T extends object>(writer: T): T {
  const methods = new Set(['insert', 'update', 'delete'])
  const wrap = <W extends object>(target: W): W =>
    new Proxy(target, {
      get(obj, prop, receiver) {
        const value: unknown = Reflect.get(obj, prop, receiver)
        if (typeof prop === 'string' && methods.has(prop) && typeof value === 'function') {
          return (table: unknown) => {
            if (isTable(table)) auditNodeTableWrite(getTableName(table))
            return (value as (table: unknown) => unknown).call(obj, table)
          }
        }
        if (prop === 'transaction' && typeof value === 'function') {
          return (...args: unknown[]) => {
            const [first, ...rest] = args
            if (typeof first === 'function') {
              const callback = first as (tx: unknown) => unknown
              return (value as (...a: unknown[]) => unknown).call(
                obj,
                (tx: unknown) => callback(wrap(tx as object)),
                ...rest,
              )
            }
            return (value as (...a: unknown[]) => unknown).apply(obj, args)
          }
        }
        return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(obj) : value
      },
    })
  return wrap(writer)
}
