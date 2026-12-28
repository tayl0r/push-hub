// push-hub#58, through the real app, registry and engine: only Google's servers are faked.
import { randomBytes } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { beforeEach, expect, it, vi } from 'vitest'
import { buildApp } from '../src/app.js'
import { TenantRegistry } from '../src/registry.js'
import { testDb } from './helpers/db.js'

vi.mock('google-auth-library', () => ({ JWT: class { getAccessToken = async () => ({ token: 'oauth' }) } }))

const db = testDb()
beforeEach(async () => { await db.execute(sql`TRUNCATE TABLE tenants, push_tokens`) })

// FCM: the app's build uses the Firebase project `right`, so any other project's service account is refused.
vi.stubGlobal('fetch', async (url: string) => url.includes('/projects/right/')
  ? { ok: true, status: 200 }
  : { ok: false, status: 403, json: async () => ({ error: { status: 'PERMISSION_DENIED', details: [
      { '@type': 'type.googleapis.com/google.firebase.fcm.v1.FcmError', errorCode: 'SENDER_ID_MISMATCH' }] } }) })

it('a credentials update to the wrong Firebase project keeps every phone, and the fix reaches them again', async () => {
  const app = buildApp({ db, registry: new TenantRegistry({ db, credKey: randomBytes(32) }), enrollKey: 'enroll' })
  const call = async (method: 'POST' | 'PATCH', url: string, key: string, payload: object) =>
    (await app.inject({ method, url, headers: { authorization: `Bearer ${key}` }, payload })).json()
  const fcm = (projectId: string) => ({ projectId, clientEmail: 'svc@example.com', privateKey: 'k' })

  const { apiKey } = await call('POST', '/v1/tenants', 'enroll', { slug: 'my-app', fcm: fcm('right') })
  await call('POST', '/v1/tokens', apiKey, { userId: 'u1', token: 'phone', platform: 'android' })
  const send = async () => (await call('POST', '/v1/send', apiKey, { to: 'u1', title: 'hi' })).data
  expect(await send()).toEqual([{ userId: 'u1', status: 'ok' }]) // these credentials are proven; the next ones aren't

  await call('PATCH', '/v1/tenant/credentials', apiKey, { slug: 'my-app', fcm: fcm('wrong') })
  const refused = [{ userId: 'u1', status: 'error', error: 'SENDER_ID_MISMATCH' }]
  expect(await send()).toEqual(refused)
  expect(await send()).toEqual(refused) // still sent to

  await call('PATCH', '/v1/tenant/credentials', apiKey, { slug: 'my-app', fcm: fcm('right') })
  expect(await send()).toEqual([{ userId: 'u1', status: 'ok' }])
})
