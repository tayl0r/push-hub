// The events Sentry really sends from push-hub's app, through Node's HTTP server, to a local GlitchTip. No mocks of
// @sentry/node, unlike send.route.test.ts. Sentry records a request's Authorization header (the enroll key or a
// tenant API key) as is, so the scrub in src/sentry.ts is the only thing that keeps it out.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { randomBytes } from 'node:crypto'
import { gunzipSync } from 'node:zlib'
import { sql } from 'drizzle-orm'
import * as Sentry from '@sentry/node'
import Fastify, { type FastifyInstance } from 'fastify'
import { initSentry } from '../src/sentry.js'
import { buildApp } from '../src/app.js'
import { TenantRegistry } from '../src/registry.js'
import type { SendResult } from '../src/engine/types.js'
import { pushTokens } from '../src/db/schema.js'
import { dbTimed } from '../src/metrics.js'
import { stopByIds } from '../src/store.js'
import { deadDb, testDb } from './helpers/db.js'

const db = testDb()
const dead = deadDb()
const enrollKey = `enroll-${randomBytes(8).toString('hex')}` // built at runtime: Sentry's context lines quote source lines

async function listen(server: http.Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

// GlitchTip: keeps every envelope it's sent.
let envelopes: string[] = []
const glitchtip = http.createServer((req, res) => {
  const chunks: Buffer[] = []
  req.on('data', (c) => chunks.push(c)).on('end', () => {
    const body = Buffer.concat(chunks)
    envelopes.push((req.headers['content-encoding'] === 'gzip' ? gunzipSync(body) : body).toString())
    res.end('{}')
  })
})
// APNs: the device token is in the request's path.
const apns = http.createServer((_req, res) => res.end())

let apnsUrl: string
let app: FastifyInstance, deadApp: FastifyInstance
let base: string, deadBase: string
const recorded: Sentry.Event[] = []
// Each tenant's engine calls APNs with each token, then reports the tenant's credentials as broken.
const buildEngine = () => ({
  send: vi.fn(async ({ tokens }: { tokens: { token: string; provider: 'apns' | 'fcm'; ref?: string }[] }) => {
    for (const t of tokens) await fetch(`${apnsUrl}/3/device/${t.token}`)
    return tokens.map((t): SendResult => ({ ...t, status: 'config', error: 'ExpiredProviderToken' }))
  }),
  close: vi.fn(async () => {}),
})

beforeAll(async () => {
  apnsUrl = await listen(apns)
  vi.stubEnv('DEPLOY_ENV', 'development') // not 'production', which is also Sentry's default
  expect(initSentry(`http://public@${(await listen(glitchtip)).slice(7)}/1`)).toBe(true)
  // Event processors run before beforeSend, so this sees what Sentry recorded before the scrub.
  Sentry.addEventProcessor((event) => { recorded.push(structuredClone(event)); return event })
  await db.execute(sql`TRUNCATE TABLE tenants, push_tokens`) // other files' tenants are under other cred keys
  const registry = new TenantRegistry({ db, credKey: randomBytes(32), buildEngine })
  await registry.load()
  app = buildApp({ db, registry, enrollKey })
  Sentry.setupFastifyErrorHandler(app)
  base = await app.listen({ port: 0, host: '127.0.0.1' })
  // The same tenants, with every data-plane query failing.
  deadApp = buildApp({ db: dead, registry, enrollKey })
  Sentry.setupFastifyErrorHandler(deadApp)
  deadBase = await deadApp.listen({ port: 0, host: '127.0.0.1' })
})

afterAll(async () => {
  await Sentry.close()
  await app.close()
  await deadApp.close()
  glitchtip.close()
  apns.close()
})

beforeEach(async () => {
  await db.execute(sql`TRUNCATE TABLE tenants, push_tokens`)
  envelopes = []
  recorded.length = 0
})

const secret = (name: string) => `${name}-${randomBytes(8).toString('hex')}`

async function registerTenant(): Promise<string> {
  const res = await fetch(`${base}/v1/tenants`, {
    method: 'POST', headers: { authorization: `Bearer ${enrollKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({ slug: 'my-app', fcm: { projectId: 'p', clientEmail: 'e', privateKey: 'k' } }),
  })
  return (await res.json() as { apiKey: string }).apiKey
}

describe('the events GlitchTip receives', () => {
  it('a failed registration: the error, method and path, but no enroll key, cookie, query string or provider key', async () => {
    const cookie = secret('sid'), query = secret('q'), signingKey = secret('p8')
    vi.spyOn(TenantRegistry.prototype, 'register').mockRejectedValueOnce(new Error('tenant insert failed'))
    const res = await fetch(`${base}/v1/tenants?ref=${query}#frag`, {
      method: 'POST',
      headers: { authorization: `Bearer ${enrollKey}`, cookie: `sid=${cookie}`, 'content-type': 'application/json', 'user-agent': 'test-agent' },
      body: JSON.stringify({ slug: 'my-app', apns: { keyId: 'K', teamId: 'T', bundleId: 'com.x.y', signingKey, production: false } }),
    })
    expect(res.status).toBe(500)
    expect(await Sentry.flush(5000)).toBe(true)

    expect(recorded[0]?.request?.headers?.authorization).toBe(`Bearer ${enrollKey}`) // recorded, so the scrub is what drops it
    expect(recorded[0]?.request?.url).toContain(query)

    const sent = envelopes.join('\n')
    expect(sent).toContain('tenant insert failed')
    expect(sent).toContain('"method":"POST"')
    expect(sent).toContain('/v1/tenants')
    expect(sent).toContain('test-agent') // an allowed header still arrives
    expect(sent).toContain('"environment":"development"') // the deployment, which picks the alerts channel
    for (const s of [enrollKey, cookie, query, signingKey]) expect(sent).not.toContain(s)
    expect(sent).not.toContain('"type":"transaction"')
  })

  it("a provider fault during a send: the fault, but no tenant API key, cookie, query string or device token", async () => {
    const apiKey = await registerTenant()
    const deviceToken = secret('device')
    const tenantAuth = { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' }
    expect((await fetch(`${base}/v1/tokens`, { method: 'POST', headers: tenantAuth, body: JSON.stringify({ userId: 'u1', token: deviceToken, platform: 'ios' }) })).status).toBe(200)
    await Sentry.flush(5000)
    envelopes = []
    recorded.length = 0

    const cookie = secret('sid'), query = secret('q')
    const res = await fetch(`${base}/v1/send?trace=${query}`, {
      method: 'POST', headers: { ...tenantAuth, cookie: `sid=${cookie}` }, body: JSON.stringify({ to: 'u1', title: 'hi' }),
    })
    expect(res.status).toBe(200)
    expect(await Sentry.flush(5000)).toBe(true)

    const event = recorded.find((e) => e.exception?.values?.[0]?.type === 'ProviderConfigError')
    expect(event?.request?.headers?.authorization).toBe(`Bearer ${apiKey}`) // recorded, so the scrub is what drops it

    const sent = envelopes.join('\n')
    expect(sent).toContain('config fault')
    expect(sent).toContain(apnsUrl) // APNs' breadcrumb arrives, cut to its origin: the token was in its path
    for (const s of [apiKey, cookie, query, deviceToken]) expect(sent).not.toContain(s)
  })

  it('a failed query: once, with its SQL and stack, but no device token or user id', async () => {
    const apiKey = await registerTenant()
    await Sentry.flush(5000)
    envelopes = []

    const deviceToken = secret('device'), userId = secret('user')
    const res = await fetch(`${deadBase}/v1/tokens`, {
      method: 'POST', headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ userId, token: deviceToken, platform: 'ios' }),
    })
    expect(res.status).toBe(500)
    expect(await Sentry.flush(5000)).toBe(true)

    expect(recorded).toHaveLength(1)
    const sent = envelopes.join('\n')
    expect(sent).toContain('Failed query: insert into \\"push_tokens\\"')
    expect(sent).toContain('"function":"registerToken"') // the scrub leaves this error's stack
    for (const s of [apiKey, deviceToken, userId]) expect(sent).not.toContain(s)
  })

  it("a query outside dbTimed: the SQL, but not its parameters, nor the stack that repeats them", async () => {
    // A user id holding "at ": Sentry parses that line of the error's stack as a frame, so the stack must go too.
    const deviceToken = secret('device'), userId = secret('user at home')
    const err = await dead.insert(pushTokens).values({ appSlug: 'my-app', userId, token: deviceToken, platform: 'ios' }).catch((e) => e)
    Sentry.captureException(err)
    expect(await Sentry.flush(5000)).toBe(true)

    expect(JSON.stringify(recorded[0]?.exception)).toContain(deviceToken) // recorded, so the scrub is what cuts it
    const sent = envelopes.join('\n')
    expect(sent).toContain('Failed query: insert into \\"push_tokens\\"')
    for (const s of [deviceToken, userId]) expect(sent).not.toContain(s)
  })

  it('drops an event whose scrub throws, rather than sending it unscrubbed', () => {
    const beforeSend = Sentry.getClient()!.getOptions().beforeSend!
    const event: Sentry.ErrorEvent = { type: undefined, request: { get headers(): never { throw new Error('unreadable') } } }
    expect(beforeSend(event, {})).toBeNull()
  })
})

describe('a value Postgres repeats in its own error', () => {
  let line = '' // the last log line
  const { log } = Fastify({ logger: { stream: { write: (l: string) => { line = l } } } })
  const start = secret('start'), middle = secret('middle'), end = secret('end')

  it.each<[string, () => Promise<unknown>]>([
    ['several lines, one shaped like a stack frame', () => stopByIds(db, 'my-app', [{ id: `${start}\nthen at ${middle}\n${end}`, reason: 'Unregistered' }], new Date())],
    ['an item of a list', () => dbTimed('stop_tokens', () => db.execute(sql`select ${sql.param([start, end])}::uuid[]`))],
    ['a whole list', () => dbTimed('stop_tokens', () => db.execute(sql`select ${sql.param([start, end])}::uuid`))],
    ['a value that holds another in quotes', () => dbTimed('stop_tokens', () => db.execute(sql`select ${middle}::text, ${`${start} "${middle}" ${end}`}::uuid`))],
  ])('%s: neither the event nor the log has it', async (_name, query) => {
    const err = await query().catch((e) => e)
    Sentry.captureException(err)
    log.error({ err }, 'request failed')
    expect(await Sentry.flush(5000)).toBe(true)

    const sent = envelopes.join('\n')
    const { message, stack } = JSON.parse(line).err // not the whole line: stopByIds lists its row ids there on purpose
    expect(sent).toContain('invalid input syntax for type uuid: \\"[redacted]\\"')
    expect(message).toMatch(/^Failed query: .*: invalid input syntax for type uuid: "\[redacted\]"$/)
    expect(stack).toContain('invalid input syntax for type uuid: "[redacted]"')
    for (const s of [start, middle, end]) for (const text of [sent, message, stack]) expect(text).not.toContain(s)
  })

  it("the error's other fields, logged when a transaction catches the failure and Postgres's error comes out by itself", async () => {
    const value = `x${randomBytes(8).toString('hex')}` // one word: Postgres repeats a bad JSON value only up to a `-`
    const err = await db.transaction(async (tx) => {
      await dbTimed('stop_tokens', () => tx.execute(sql`select ${value}::json`)).catch(() => {})
    }).catch((e) => e)
    log.error({ err }, 'request failed')
    expect(JSON.parse(line).err).toMatchObject({ type: 'PostgresError', code: '22P02' })
    expect(line).not.toContain(value)
  })
})
