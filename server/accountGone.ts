import { eq } from 'drizzle-orm'
import { user } from './db/auth-schema.ts'
import { db } from './db/index.ts'

/** To call once a secret is written, when another service was asked first: the
 *  person may have deleted their account meanwhile, and nobody could remove it.
 *  A deletion that ends later finds it (`forgetLatecomers`). */
export async function undoIfAccountGone(userId: string, undo: () => Promise<unknown>): Promise<void> {
  const [found] = await db.select({ id: user.id }).from(user).where(eq(user.id, userId))
  if (found) return
  await undo()
  throw new Error('this account was deleted')
}
