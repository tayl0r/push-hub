// A failed query's error is logged as it is, so a private value on it is a leak.
import { inspect } from 'node:util'
import { randomBytes, randomUUID } from 'node:crypto'
import { describe, it, expect, vi } from 'vitest'
import { registerToken, removeToken, tokensForUsers, stopByIds } from '../src/store.js'
import { TenantRegistry } from '../src/registry.js'
import { deadDb } from './helpers/db.js'

const db = deadDb()
const registry = new TenantRegistry({ db, credKey: randomBytes(32), buildEngine: () => ({ send: vi.fn(), close: vi.fn(async () => {}) }) })
const deviceToken = `device-${randomBytes(8).toString('hex')}`
const rowId = randomUUID()

describe('a failed query', () => {
  it.each<[string, () => Promise<unknown>, object]>([
    ['registering a token', () => registerToken(db, 'my-app', 'u1', deviceToken, 'ios'), { userId: 'u1', platform: 'ios' }],
    ['looking up tokens', () => tokensForUsers(db, 'my-app', ['u1', 'u2']), { userIds: ['u1', 'u2'] }],
    ['stopping dead tokens', () => stopByIds(db, 'my-app', [{ id: rowId, reason: 'Unregistered' }], new Date()), { rowIds: [rowId] }],
    ['removing a token', () => removeToken(db, 'my-app', deviceToken), {}],
    ['registering a tenant', () => registry.register({ slug: 'my-app', fcm: { projectId: 'p', clientEmail: 'e', privateKey: 'k' } }), { slug: 'my-app' }],
  ])('%s: the error holds the SQL, the cause and only the values safe to log', async (_name, query, logged) => {
    const err: any = await query().catch((e) => e)
    expect({ ...err }).toEqual(logged)
    expect(err.message).toMatch(/^Failed query: (insert|select|update|delete) [^\n]*$/)
    expect(err.cause.code).toBe('ECONNREFUSED')
    expect(inspect(err, { depth: null })).not.toContain(deviceToken)
  })
})
