import { describe, it, expect, beforeEach, vi } from 'vitest'
import { sql } from 'drizzle-orm'
import { hashKey } from '../src/auth.js'
import { buildApp } from '../src/app.js'
import { deadDb, testDb } from './helpers/db.js'
import { readSeries } from './helpers/metrics.js'
import type { TenantRegistry } from '../src/registry.js'

const db = testDb()
const dead = deadDb()
const engine = { send: vi.fn(), close: vi.fn() }
const tenant = { slug: 'team-comm', apiKeyHash: hashKey('key'), engine } as any
// the tenant stub only needs byKeyHash for these data-plane tests; buildApp demands a
// TenantRegistry for tenantRoutes, which these tests never exercise — so cast it.
const registry = { byKeyHash: (h: string) => (h === tenant.apiKeyHash ? tenant : undefined) } as unknown as TenantRegistry

beforeEach(async () => { await db.execute(sql`TRUNCATE TABLE push_tokens`); engine.send.mockReset() })

describe('buildApp', () => {
  it('GET /health returns 200 { ok: true }', async () => {
    const app = buildApp({ db, registry, enrollKey: 'test-enroll' })
    const res = await app.inject({ method: 'GET', url: '/health' })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ ok: true })
  })

  it('registers a device then sends it a push end-to-end', async () => {
    const app = buildApp({ db, registry, enrollKey: 'test-enroll' })

    const register = await app.inject({
      method: 'POST',
      url: '/v1/tokens',
      headers: { authorization: 'Bearer key' },
      payload: { userId: 'u1', token: 'ios-tok', platform: 'ios' },
    })
    expect(register.statusCode).toBe(200)

    engine.send.mockResolvedValueOnce([{ ref: 'whatever', token: 'ios-tok', provider: 'apns', status: 'delivered' }])

    const send = await app.inject({
      method: 'POST',
      url: '/v1/send',
      headers: { authorization: 'Bearer key' },
      payload: { to: 'u1', title: 'Hi', body: 'there' },
    })
    expect(send.statusCode).toBe(200)
    const { data } = send.json()
    expect(data[0].status).toBe('ok')
  })

  // new test — proves buildApp registered the enrollment route (regression guard for Step 1):
  it('wires the enrollment route (POST /v1/tenants is registered)', async () => {
    const app = buildApp({ db, registry, enrollKey: 'test-enroll' })
    const res = await app.inject({ method: 'POST', url: '/v1/tenants', payload: { slug: 's' } })
    expect(res.statusCode).toBe(401) // enroll-key preHandler rejects; a 404 would mean the route is missing
  })

  it('records an http_requests_total series for a served route', async () => {
    const app = buildApp({ db, registry, enrollKey: 'test-enroll' })
    await app.inject({ method: 'GET', url: '/health' })
    expect(await readSeries('http_requests_total', { method: 'GET', route: '/health', status: '200' })).toBe(1)
    expect(await readSeries('http_requests_in_flight')).toBe(0)
  })

  it('answers a failed query with fixed text, and logs it once with its tenant', async () => {
    const app = buildApp({ db: dead, registry, enrollKey: 'test-enroll' })
    let logged: any
    app.addHook('onRequest', async (req) => { logged = vi.spyOn(req.log, 'error') })
    const res = await app.inject({
      method: 'POST', url: '/v1/tokens', headers: { authorization: 'Bearer key' }, payload: { userId: 'u1', token: 'ios-tok', platform: 'ios' },
    })
    expect(res.statusCode).toBe(500)
    expect(res.json()).toEqual({ error: 'internal error' })
    expect(logged).toHaveBeenCalledTimes(1)
    expect(logged.mock.calls[0][0]).toMatchObject({ err: { userId: 'u1' } })
    expect(logged.mock.contexts[0].bindings()).toMatchObject({ tenant: 'team-comm' })
  })

  it("leaves a malformed body's 400 to Fastify", async () => {
    const app = buildApp({ db, registry, enrollKey: 'test-enroll' })
    const res = await app.inject({
      method: 'POST', url: '/v1/tokens', headers: { authorization: 'Bearer key', 'content-type': 'application/json' }, payload: '{',
    })
    expect(res.statusCode).toBe(400)
    expect(res.json().code).toBe('FST_ERR_CTP_INVALID_JSON_BODY')
  })

  it('labels an unmatched route __unmatched__, never the raw path', async () => {
    const app = buildApp({ db, registry, enrollKey: 'test-enroll' })
    await app.inject({ method: 'GET', url: '/nope' })
    expect(await readSeries('http_requests_total', { method: 'GET', route: '__unmatched__', status: '404' })).toBe(1)
    expect(await readSeries('http_requests_total', { route: '/nope' })).toBeUndefined()
  })
})
