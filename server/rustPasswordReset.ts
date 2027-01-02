import { BASE_ERROR_CODES, type BetterAuthPlugin } from 'better-auth'
import { APIError, createAuthEndpoint, resetPassword } from 'better-auth/api'
import { and, desc, eq, gt, sql } from 'drizzle-orm'
import { db } from './db/index.ts'
import { writeSessionInRust } from './rustOwned.ts'
import { sessionsInRust } from './rustSession.ts'
import { account, session, user, verification } from './db/auth-schema.ts'

function invalidToken(): never {
  throw APIError.from('BAD_REQUEST', BASE_ERROR_CODES.INVALID_TOKEN)
}

function storageFailure(error: unknown): never {
  if (error instanceof APIError) throw error
  // Drizzle attaches the reset token and password hash to failed queries.
  console.error('[auth] password reset storage unavailable')
  throw new APIError('INTERNAL_SERVER_ERROR', { message: 'Password reset failed' })
}

export function rustPasswordReset() {
  return {
    id: 'rust-password-reset',
    endpoints: {
      resetPassword: createAuthEndpoint('/reset-password', resetPassword.options, async (ctx) => {
        const token = ctx.body.token || ctx.query?.token
        if (!token) invalidToken()

        const { newPassword } = ctx.body
        const { minPasswordLength, maxPasswordLength } = ctx.context.password.config
        if (newPassword.length < minPasswordLength) {
          throw APIError.from('BAD_REQUEST', BASE_ERROR_CODES.PASSWORD_TOO_SHORT)
        }
        if (newPassword.length > maxPasswordLength) {
          throw APIError.from('BAD_REQUEST', BASE_ERROR_CODES.PASSWORD_TOO_LONG)
        }

        const matchesToken = eq(verification.identifier, `reset-password:${token}`)
        const [candidate] = await db
          .select()
          .from(verification)
          .where(matchesToken)
          .orderBy(desc(verification.createdAt))
          .limit(1)
          .catch(storageFailure)
        if (!candidate || candidate.expiresAt <= new Date()) invalidToken()

        // Do the expensive work before taking any lock or consuming the link.
        const password = await ctx.context.password.hash(newPassword).catch((error: unknown) => {
          if (error instanceof APIError) throw error
          throw new APIError('INTERNAL_SERVER_ERROR', { message: 'Password calculation failed' })
        })
        await db
          .transaction(async (tx) => {
            const userId = candidate.value
            const [owner] = await tx.select({ id: user.id }).from(user).where(eq(user.id, userId)).for('update')
            if (!owner) invalidToken()

            const [claimed] = await tx
              .delete(verification)
              .where(
                and(
                  matchesToken,
                  eq(verification.id, candidate.id),
                  eq(verification.value, userId),
                  gt(verification.expiresAt, sql`timezone('UTC', clock_timestamp())`),
                ),
              )
              .returning({ id: verification.id })
            if (!claimed) invalidToken()
            await tx.delete(verification).where(matchesToken)

            const credentials = and(eq(account.userId, userId), eq(account.providerId, 'credential'))
            const updated = await tx.update(account).set({ password }).where(credentials).returning({ id: account.id })
            if (updated.length === 0) {
              const id = ctx.context.generateId({ model: 'account' })
              if (!id) throw new APIError('INTERNAL_SERVER_ERROR')
              await tx.insert(account).values({ id, userId, providerId: 'credential', accountId: userId, password })
            }
            if (ctx.context.options.emailAndPassword?.revokeSessionsOnPasswordReset) {
              // Before the commit: a failure leaves the link usable, never a session alive after the new password.
              if (sessionsInRust()) await writeSessionInRust({ op: 'delete_user', user_id: userId })
              else await tx.delete(session).where(eq(session.userId, userId))
            }
          })
          .catch(storageFailure)
        return ctx.json({ status: true })
      }),
    },
  } satisfies BetterAuthPlugin
}
