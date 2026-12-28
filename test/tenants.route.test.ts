import { describe, it, expect, beforeEach, vi } from 'vitest'
import Fastify from 'fastify'
import { sql, eq } from 'drizzle-orm'
import { randomBytes } from 'node:crypto'
import { tenants } from '../src/db/schema.js'
import { decrypt } from '../src/crypto.js'
import { TenantRegistry } from '../src/registry.js'
import { tenantRoutes } from '../src/routes/tenants.js'
import { tokenRoutes } from '../src/routes/tokens.js'
import { testDb } from './helpers/db.js'

const db = testDb()
const credKey = randomBytes(32)
const ENROLL = 'enroll-secret'
const buildEngine = vi.fn(() => ({ send: vi.fn(), close: vi.fn(async () => {}) }))

async function appWith() {
  const registry = new TenantRegistry({ db, credKey, buildEngine })
  await registry.load()
  const app = Fastify()
  tenantRoutes(app, { registry, enrollKey: ENROLL })
  tokenRoutes(app, { db, registry }) // to prove the issued key works on the data plane
  return app
}

const apns = { keyId: 'K', teamId: 'T', bundleId: 'com.x.y', signingKey: 'sk', production: true }
const fcm = { projectId: 'p', clientEmail: 'e', privateKey: 'k' }
const enroll = { authorization: `Bearer ${ENROLL}` }

beforeEach(async () => { await db.execute(sql`TRUNCATE TABLE tenants, push_tokens`); buildEngine.mockClear() })

describe('POST /v1/tenants', () => {
  it('registers with the enroll key; the returned key then authenticates on the data plane', async () => {
    const app = await appWith()
    const res = await app.inject({ method: 'POST', url: '/v1/tenants', headers: enroll, payload: { slug: 'team-comm', apns } })
    expect(res.statusCode).toBe(201)
    const { slug, apiKey } = res.json()
    expect(slug).toBe('team-comm')
    const reg = await app.inject({
      method: 'POST', url: '/v1/tokens',
      headers: { authorization: `Bearer ${apiKey}` },
      payload: { userId: 'u1', token: 'tok', platform: 'ios' },
    })
    expect(reg.statusCode).toBe(200) // hot-add: fresh key works immediately
  })

  it('401 with a missing or wrong enroll key', async () => {
    const app = await appWith()
    expect((await app.inject({ method: 'POST', url: '/v1/tenants', payload: { slug: 's', apns } })).statusCode).toBe(401)
    expect((await app.inject({ method: 'POST', url: '/v1/tenants', headers: { authorization: 'Bearer wrong' }, payload: { slug: 's', apns } })).statusCode).toBe(401)
  })

  it('401 when a valid tenant key is used to enroll (planes are separate)', async () => {
    const app = await appWith()
    const first = await app.inject({ method: 'POST', url: '/v1/tenants', headers: enroll, payload: { slug: 'team-comm', apns } })
    const { apiKey } = first.json()
    const res = await app.inject({ method: 'POST', url: '/v1/tenants', headers: { authorization: `Bearer ${apiKey}` }, payload: { slug: 'other', apns } })
    expect(res.statusCode).toBe(401)
  })

  it('409 on a taken slug', async () => {
    const app = await appWith()
    await app.inject({ method: 'POST', url: '/v1/tenants', headers: enroll, payload: { slug: 'dup', apns } })
    expect((await app.inject({ method: 'POST', url: '/v1/tenants', headers: enroll, payload: { slug: 'dup', apns } })).statusCode).toBe(409)
  })

  it('400 on a bad body, a misspelt provider or zero providers', async () => {
    const app = await appWith()
    expect((await app.inject({ method: 'POST', url: '/v1/tenants', headers: enroll, payload: { slug: '' } })).statusCode).toBe(400)
    expect((await app.inject({ method: 'POST', url: '/v1/tenants', headers: enroll, payload: { slug: 'typo', apns, fmc: fcm } })).statusCode).toBe(400)
    expect((await app.inject({ method: 'POST', url: '/v1/tenants', headers: enroll, payload: { slug: 'noprov' } })).statusCode).toBe(400)
  })
})

describe('POST /v1/tenants — slug validation (RFC 1123 / DNS-1123 label)', () => {
  it.each(['team-comm', 'a', 'app-123'])('accepts a valid DNS-1123 label slug: %j', async (slug) => {
    const app = await appWith()
    const res = await app.inject({ method: 'POST', url: '/v1/tenants', headers: enroll, payload: { slug, apns } })
    expect(res.statusCode).toBe(201)
    expect(res.json().slug).toBe(slug)
  })

  it.each([
    ['Team-Comm', 'uppercase'],
    ['a b', 'space'],
    ['a/../b', 'slash/traversal'],
    ['-lead', 'leading hyphen'],
    ['trail-', 'trailing hyphen'],
    ['a'.repeat(64), 'too long (64 chars)'],
    ['', 'empty'],
  ])('rejects %j (%s) with 400 and writes no tenant row', async (slug) => {
    const app = await appWith()
    const res = await app.inject({ method: 'POST', url: '/v1/tenants', headers: enroll, payload: { slug, apns } })
    expect(res.statusCode).toBe(400)
    expect(res.json()).toMatchObject({ error: 'invalid body', details: { fieldErrors: { slug: expect.any(Array) } } })
    const rows = await db.select().from(tenants)
    expect(rows.length).toBe(0) // the registry was never called — rejected by zod before it could write
  })
})

describe('PATCH /v1/tenant/credentials', () => {
  async function register(app: any, slug: string, payload: any) {
    const res = await app.inject({ method: 'POST', url: '/v1/tenants', headers: enroll, payload: { slug, ...payload } })
    return res.json().apiKey as string
  }
  const patch = (app: any, apiKey: string, payload: any) =>
    app.inject({ method: 'PATCH', url: '/v1/tenant/credentials', headers: { authorization: `Bearer ${apiKey}` }, payload })
  async function stored(slug: string) {
    const [row] = await db.select().from(tenants).where(eq(tenants.slug, slug))
    return JSON.parse(decrypt(credKey, row.credsEncrypted))
  }

  it('keeps a provider the update leaves out, and answers with what the tenant now has', async () => {
    const app = await appWith()
    const apiKey = await register(app, 'team-comm', { apns })
    const res = await patch(app, apiKey, { slug: 'team-comm', fcm })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ slug: 'team-comm', providers: ['apns', 'fcm'] })
    expect(await stored('team-comm')).toEqual({ apns, fcm })
  })

  it('replaces a provider block whole, never field by field', async () => {
    const app = await appWith()
    const apiKey = await register(app, 'team-comm', { apns, fcm })
    const partial = { projectId: 'p2', privateKey: 'k2' } // only the real engine refuses an incomplete block
    expect((await patch(app, apiKey, { slug: 'team-comm', fcm: partial })).statusCode).toBe(200)
    expect(await stored('team-comm')).toEqual({ apns, fcm: partial })
  })

  it('drops a provider sent as null', async () => {
    const app = await appWith()
    const apiKey = await register(app, 'team-comm', { apns, fcm })
    const res = await patch(app, apiKey, { slug: 'team-comm', apns: null })
    expect(res.json()).toEqual({ slug: 'team-comm', providers: ['fcm'] })
    expect(await stored('team-comm')).toEqual({ fcm })
  })

  it.each([
    ["another tenant's slug", { slug: 'other', fcm }, "this key belongs to 'team-comm'"],
    ['no slug', { fcm }, 'invalid body'],
    ['neither provider', { slug: 'team-comm' }, 'nothing to change'],
    ['a misspelt provider beside a real one', { slug: 'team-comm', fcm, apn: apns }, 'invalid body'],
    ['a provider that is not an object', { slug: 'team-comm', apns: 'x' }, 'invalid body'],
    ['the last provider dropped', { slug: 'team-comm', apns: null }, 'at least one'],
  ])('400s %s, and changes nothing', async (_name, payload, error) => {
    const app = await appWith()
    const apiKey = await register(app, 'team-comm', { apns })
    await register(app, 'other', { apns })
    const res = await patch(app, apiKey, payload)
    expect(res.statusCode).toBe(400)
    expect(res.json().error).toContain(error)
    expect(await stored('team-comm')).toEqual({ apns })
    expect(await stored('other')).toEqual({ apns })
  })

  it('a tenant key only ever updates its own tenant (cross-tenant isolation)', async () => {
    const app = await appWith()
    const keyA = await register(app, 'a', { apns })
    await register(app, 'b', { apns })
    expect((await patch(app, keyA, { slug: 'a', fcm })).statusCode).toBe(200)
    expect(await stored('b')).toEqual({ apns })
  })

  it('409, saying to restart, when the key was rotated and push-hub not restarted', async () => {
    const app = await appWith()
    const apiKey = await register(app, 'team-comm', { apns })
    await db.update(tenants).set({ apiKeyHash: 'rotated' })
    const res = await patch(app, apiKey, { slug: 'team-comm', fcm })
    expect(res.statusCode).toBe(409)
    expect(res.json().error).toContain('restart push-hub')
  })

  it('401 with a wrong or missing tenant key', async () => {
    const app = await appWith()
    const payload = { slug: 'team-comm', fcm }
    expect((await app.inject({ method: 'PATCH', url: '/v1/tenant/credentials', payload })).statusCode).toBe(401)
    expect((await patch(app, 'nope', payload)).statusCode).toBe(401)
  })
})
