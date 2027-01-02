import { execFileSync } from 'node:child_process'
import { generateKeyPairSync, verify } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import http2 from 'node:http2'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { text } from 'node:stream/consumers'
import tls from 'node:tls'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApnsTransport } from '../../src/engine/apns.js'

// Runs the real apns2, with its signer (fast-jwt) and its HTTP/2 client (undici), against a fake APNs server, so an
// update to any of them that breaks signing, requests or Apple's errors fails here, not on a real send.
const HOST = 'api.push.apple.com'
const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
const key = privateKey.export({ type: 'pkcs8', format: 'pem' }) as string
const cert = selfSigned()

// openssl reads the key from a file: /dev/stdin fails on Linux, where Node's pipes are sockets.
function selfSigned() {
  const dir = mkdtempSync(path.join(tmpdir(), 'apns-http2-'))
  try {
    const keyFile = path.join(dir, 'key.pem')
    writeFileSync(keyFile, key)
    return execFileSync('openssl', ['req', '-x509', '-new', '-key', keyFile, '-days', '1', '-subj', `/CN=${HOST}`, '-addext', `subjectAltName=DNS:${HOST}`],
      { encoding: 'utf8', stdio: 'pipe' })
  } finally {
    rmSync(dir, { recursive: true })
  }
}

let answer: { status: number; body: string }
let requests: { headers: http2.IncomingHttpHeaders; body: string }[]
const apple = http2.createSecureServer({ key, cert }, async (req, res) => {
  requests.push({ headers: req.headers, body: await text(req) })
  res.writeHead(answer.status).end(answer.body)
})

beforeAll(async () => {
  apple.listen(0, '127.0.0.1')
  await once(apple, 'listening')
  const { port } = apple.address() as AddressInfo
  // apns2 fixes the host and port 443. Only the address changes: the certificate is still checked against Apple's host.
  const connect = tls.connect as (options: tls.ConnectionOptions) => tls.TLSSocket
  vi.spyOn(tls, 'connect').mockImplementation(((options: tls.ConnectionOptions) =>
    connect({ ...options, host: '127.0.0.1', port, ca: cert })) as typeof tls.connect)
})
beforeEach(() => { requests = [] })
afterAll(() => new Promise(done => { apple.close(done) }))

const config = { keyId: 'KEY', teamId: 'TEAM', bundleId: 'com.x.y', signingKey: Buffer.from(key).toString('base64'), production: true }
const note = { title: 'T', body: 'B' }

function claimsOf(authorization: string | undefined) {
  expect(authorization).toMatch(/^bearer /i)
  const [header, claims, signature] = authorization!.slice('bearer '.length).split('.') as [string, string, string]
  const decode = (part: string) => JSON.parse(Buffer.from(part, 'base64url').toString())
  expect(decode(header)).toMatchObject({ alg: 'ES256', kid: 'KEY' })
  expect(verify('sha256', Buffer.from(`${header}.${claims}`), { key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64url'))).toBe(true)
  return decode(claims)
}

describe('ApnsTransport with the real apns2', () => {
  it('signs a provider token, sends with it, and signs a new one before Apple would refuse it', async () => {
    answer = { status: 200, body: '' }
    vi.useFakeTimers({ toFake: ['Date'], now: 1_800_000_000_000 })
    try {
      const t = new ApnsTransport(config)
      const results = [
        ...await t.send([{ token: 'a', provider: 'apns' }], { ...note, badge: 3, sound: 'default', data: { k: 'v' } }),
        ...await t.send([{ token: 'b', provider: 'apns' }], { ...note, priority: 'normal' }),
      ]
      vi.setSystemTime(1_800_003_600_000) // Apple refuses a token over an hour old
      results.push(...await t.send([{ token: 'c', provider: 'apns' }], note))
      await t.close()

      expect(results.map(r => r.error ?? r.status)).toEqual(['delivered', 'delivered', 'delivered'])
      const [first, second, third] = requests
      expect(first!.headers).toMatchObject({ ':method': 'POST', ':path': '/3/device/a', 'apns-topic': 'com.x.y', 'apns-push-type': 'alert' })
      expect(first!.headers['apns-priority'] ?? '10').toBe('10') // Apple reads none as 10
      expect(second!.headers['apns-priority']).toBe('5')
      expect(JSON.parse(first!.body)).toEqual({ aps: { alert: { title: 'T', body: 'B' }, badge: 3, sound: 'default' }, k: 'v' })

      expect(claimsOf(first!.headers.authorization)).toMatchObject({ iss: 'TEAM', iat: 1_800_000_000 })
      expect(second!.headers.authorization).toBe(first!.headers.authorization) // Apple refuses a token changed too often
      expect(claimsOf(third!.headers.authorization)).toMatchObject({ iss: 'TEAM', iat: 1_800_003_600 })
    } finally {
      vi.useRealTimers()
    }
  })

  it("reports Apple's error", async () => {
    answer = { status: 410, body: JSON.stringify({ reason: 'Unregistered', timestamp: 0 }) }
    const t = new ApnsTransport(config)
    const results = await t.send([{ token: 'a', provider: 'apns' }], note)
    await t.close()
    expect(results).toEqual([{ token: 'a', provider: 'apns', status: 'invalid', error: 'Unregistered' }])
  })
})
