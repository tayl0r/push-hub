import { and, count, eq, inArray, isNull, lte } from 'drizzle-orm'
import { pushTokens } from './db/schema.js'
import { dbTimed } from './metrics.js'

type Db = any // drizzle instance; kept loose so store fns work with the app db and the test db

export async function registerToken(db: Db, appSlug: string, userId: string, token: string, platform: 'ios' | 'android'): Promise<void> {
  await dbTimed('register_token', () =>
    db.insert(pushTokens)
      .values({ appSlug, userId, token, platform, lastSeenAt: new Date() })
      // conflict target is the (appSlug, token) unique constraint: a re-register within the same app reassigns the user;
      // the same token string under another app is a separate row (structural tenant isolation, never a cross-tenant evict)
      // it also makes a stopped token live again: the app has just been handed it by the provider
      .onConflictDoUpdate({
        target: [pushTokens.appSlug, pushTokens.token],
        set: { userId, platform, lastSeenAt: new Date(), stoppedAt: null, stoppedReason: null },
      }), { userId, platform })
}

export async function removeToken(db: Db, appSlug: string, token: string): Promise<number> {
  const deleted = await dbTimed<any[]>('remove_token', () =>
    db.delete(pushTokens)
      .where(and(eq(pushTokens.appSlug, appSlug), eq(pushTokens.token, token)))
      .returning())
  return deleted.length
}

/** The users' live tokens. A stopped one is never sent to. */
export async function tokensForUsers(db: Db, appSlug: string, userIds: string[]): Promise<Array<{ id: string; token: string; platform: 'ios' | 'android'; userId: string }>> {
  if (userIds.length === 0) return []
  return dbTimed('tokens_for_users', () =>
    db.select({ id: pushTokens.id, token: pushTokens.token, platform: pushTokens.platform, userId: pushTokens.userId })
      .from(pushTokens)
      .where(and(eq(pushTokens.appSlug, appSlug), inArray(pushTokens.userId, userIds), isNull(pushTokens.stoppedAt))), { userIds })
}

/**
 * Stops the tokens a send found dead. Stopped, never deleted: a provider's dead answer can be wrong, and only the app can
 * bring a deleted token back. A token registered after `sentAt` stays live, since that's newer than the answer.
 */
export async function stopByIds(db: Db, appSlug: string, dead: Array<{ id: string; reason: string }>, sentAt: Date): Promise<void> {
  for (const reason of new Set(dead.map(d => d.reason))) {
    const ids = dead.filter(d => d.reason === reason).map(d => d.id)
    await dbTimed('stop_tokens', () =>
      db.update(pushTokens)
        .set({ stoppedAt: new Date(), stoppedReason: reason })
        .where(and(eq(pushTokens.appSlug, appSlug), inArray(pushTokens.id, ids), lte(pushTokens.lastSeenAt, sentAt))), { rowIds: ids })
  }
}

// Scrape-only count of live tokens for the push_tokens gauge — deliberately NOT dbTimed-wrapped (it is
// scrape-driven, not request work, and would pollute query-duration percentiles). Uses
// drizzle count(): it emits count(*) and maps the value with Number, sidestepping two
// postgres-js footguns (int8 arrives as a string; RowList carries its own .count metadata).
export async function countTokens(db: Db): Promise<number> {
  const [row] = await db.select({ n: count() }).from(pushTokens).where(isNull(pushTokens.stoppedAt))
  return Number(row.n)
}
