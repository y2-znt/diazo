/*
 * Local trial only: Rust writes the `session` table (crates/diazo-server/src/session_writes.rs).
 * Better Auth keeps its routes, checks and reads in Node. Off unless
 * DIAZO_TEST_SESSION_WRITES=1 outside production, with Rust in front and Postgres.
 * Account deletion still removes sessions inside its own Node transaction.
 */
import { generateId, type BetterAuthPlugin } from 'better-auth'
import type { drizzleAdapter } from 'better-auth/adapters/drizzle'
import { createAuthEndpoint, createAuthMiddleware, signOut } from 'better-auth/api'
import { deleteSessionCookie } from 'better-auth/cookies'
import { env } from './env.ts'
import { rustOwnsSettings, writeSessionInRust } from './rustOwned.ts'

type AdapterFactory = ReturnType<typeof drizzleAdapter>
type Adapter = ReturnType<AdapterFactory>

interface Clause {
  field: string
  value: unknown
  operator?: string
}

interface SessionRow {
  id: string
  token: string
  user_id: string
  expires_at: string
  created_at: string
  updated_at: string
  ip_address: string | null
  user_agent: string | null
  impersonated_by: string | null
}

export function sessionsInRust(): boolean {
  return !env.isProduction && env.DIAZO_TEST_SESSION_WRITES && rustOwnsSettings()
}

const utc = (text: string) => new Date(`${text}Z`)

function fromRow(row: SessionRow) {
  return {
    expiresAt: utc(row.expires_at),
    token: row.token,
    createdAt: utc(row.created_at),
    updatedAt: utc(row.updated_at),
    ipAddress: row.ip_address,
    userAgent: row.user_agent,
    userId: row.user_id,
    impersonatedBy: row.impersonated_by,
    id: row.id,
  }
}

function unsupported(): never {
  throw new Error('unsupported session write: Rust does not take it over')
}

function onlyClause(where: Clause[] | undefined): Clause {
  if (where?.length !== 1) unsupported()
  return where[0]!
}

function textFor(clause: Clause, field: string): string {
  const plain = clause.operator === undefined || clause.operator === 'eq'
  if (clause.field !== field || !plain || typeof clause.value !== 'string') unsupported()
  return clause.value
}

async function deleteSessions(where: Clause[] | undefined): Promise<number> {
  const clause = onlyClause(where)
  if (clause.field === 'userId') {
    return writeSessionInRust({ op: 'delete_user', user_id: textFor(clause, 'userId') })
  }
  if (clause.field === 'token' && clause.operator === 'in' && Array.isArray(clause.value)) {
    return writeSessionInRust({ op: 'delete_tokens', tokens: clause.value as string[] })
  }
  return writeSessionInRust({ op: 'delete_tokens', tokens: [textFor(clause, 'token')] })
}

async function createSession(data: Record<string, unknown>) {
  const at = (value: unknown) => (value instanceof Date ? value.toISOString() : new Date().toISOString())
  if (!(data.expiresAt instanceof Date)) unsupported()
  const row = await writeSessionInRust<SessionRow>({
    op: 'create',
    session: {
      id: (data.id as string | undefined) ?? generateId(),
      token: data.token as string,
      user_id: data.userId as string,
      expires_at: at(data.expiresAt),
      created_at: at(data.createdAt),
      updated_at: at(data.updatedAt),
      ip_address: (data.ipAddress as string | null | undefined) ?? null,
      user_agent: (data.userAgent as string | null | undefined) ?? null,
      impersonated_by: (data.impersonatedBy as string | null | undefined) ?? null,
    },
  })
  return fromRow(row)
}

async function renewSession(where: Clause[] | undefined, update: Record<string, unknown>) {
  const { expiresAt, updatedAt, ...rest } = update
  if (Object.keys(rest).length) unsupported()
  const row = await writeSessionInRust<SessionRow | null>({
    op: 'renew',
    token: textFor(onlyClause(where), 'token'),
    expires_at: expiresAt instanceof Date ? expiresAt.toISOString() : null,
    updated_at: (updatedAt instanceof Date ? updatedAt : new Date()).toISOString(),
  })
  return row && fromRow(row)
}

export function withSessionsInRust(factory: AdapterFactory): AdapterFactory {
  return (options) => {
    const inner = factory(options)
    if (!sessionsInRust()) return inner
    const wrapped = {
      ...inner,
      create: (input: Parameters<Adapter['create']>[0]) =>
        input.model === 'session' ? createSession(input.data) : inner.create(input),
      update: (input: Parameters<Adapter['update']>[0]) =>
        input.model === 'session' ? renewSession(input.where, input.update) : inner.update(input),
      updateMany: (input: Parameters<Adapter['updateMany']>[0]) =>
        input.model === 'session' ? unsupported() : inner.updateMany(input),
      delete: async (input: Parameters<Adapter['delete']>[0]) => {
        if (input.model !== 'session') return inner.delete(input)
        await deleteSessions(input.where)
      },
      deleteMany: (input: Parameters<Adapter['deleteMany']>[0]) =>
        input.model === 'session' ? deleteSessions(input.where) : inner.deleteMany(input),
      consumeOne: (input: Parameters<Adapter['consumeOne']>[0]) =>
        input.model === 'session' ? unsupported() : inner.consumeOne(input),
      incrementOne: (input: Parameters<Adapter['incrementOne']>[0]) =>
        input.model === 'session' ? unsupported() : inner.incrementOne(input),
      // The Drizzle adapter runs without a database transaction; this keeps its callback on the wrapped writes.
      transaction: <T>(run: (trx: Adapter) => Promise<T>) => run(wrapped as unknown as Adapter),
    } as unknown as Adapter
    return wrapped
  }
}

/** Routes that write another table before they delete sessions: Rust must answer before they start. */
function needsRustFirst(path: string, body: unknown): boolean {
  if (path === '/sign-up/email' || path.startsWith('/callback/') || path.startsWith('/oauth2/callback/')) return true
  if (path === '/admin/ban-user' || path === '/admin/remove-user' || path === '/admin/revoke-user-sessions') return true
  if (path === '/change-password')
    return Boolean((body as { revokeOtherSessions?: unknown } | undefined)?.revokeOtherSessions)
  if (path === '/admin/update-user') return (body as { data?: { banned?: unknown } } | undefined)?.data?.banned === true
  return false
}

/** Sign-out answers 503 and keeps the cookie until Rust has removed the row. */
export function rustSessionTrial() {
  return {
    id: 'diazo-rust-session-trial',
    endpoints: {
      signOut: createAuthEndpoint('/sign-out', signOut.options, async (ctx) => {
        const token = await ctx.getSignedCookie(ctx.context.authCookies.sessionToken.name, ctx.context.secret)
        if (token) {
          if (sessionsInRust()) await ctx.context.internalAdapter.deleteSession(token)
          else
            await ctx.context.internalAdapter.deleteSession(token).catch((error: unknown) => {
              ctx.context.logger.error('Failed to delete session from database', error)
            })
        }
        deleteSessionCookie(ctx)
        return ctx.json({ success: true })
      }),
    },
    hooks: {
      before: [
        {
          matcher: (ctx) => sessionsInRust() && needsRustFirst(ctx.path ?? '', ctx.body),
          handler: createAuthMiddleware(async () => {
            await writeSessionInRust({ op: 'probe' })
          }),
        },
      ],
    },
  } satisfies BetterAuthPlugin
}
