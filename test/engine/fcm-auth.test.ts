import { describe, it, expect, vi } from 'vitest'
import { createVerify, generateKeyPairSync } from 'node:crypto'

// The real google-auth-library signs the assertion and fetches the access token. Only its HTTP is
// stubbed, through the JWT client's own transporterOptions, so a library update that breaks how
// FCM's token is signed, fetched or cached fails here rather than on the first real send. The
// token URL and the assertion's audience are the library's own, so they aren't pinned here.
const tokenFetch = vi.fn(async (_url: string | URL, _init?: RequestInit) =>
  new Response(JSON.stringify({ access_token: 'ya29.test', expires_in: 3600, token_type: 'Bearer' }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  }))
vi.mock('google-auth-library', async (importOriginal) => {
  const real = await importOriginal<typeof import('google-auth-library')>()
  class JWT extends real.JWT {
    constructor(opts: ConstructorParameters<typeof real.JWT>[0]) {
      super({ ...opts, transporterOptions: { fetchImplementation: tokenFetch } })
    }
  }
  return { ...real, JWT }
})

import { FcmTransport } from '../../src/engine/fcm.js'

describe('FcmTransport with the real google-auth-library', () => {
  it('signs a service-account assertion, fetches one token and sends with it', async () => {
    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }) as string
    const fcm = vi.fn(async () => new Response(JSON.stringify({ name: 'projects/proj/messages/1' }), { status: 200 }))
    vi.stubGlobal('fetch', fcm)

    // escaped newlines, as a tenant's JSON carries the key
    const t = new FcmTransport({ projectId: 'proj', clientEmail: 'svc@proj.iam.gserviceaccount.com', privateKey: pem.replace(/\n/g, '\\n') })
    const note = { title: 'T', body: 'B' }
    const results = [
      ...await t.send([{ token: 'a', provider: 'fcm' }, { token: 'b', provider: 'fcm' }], note),
      ...await t.send([{ token: 'c', provider: 'fcm' }], note),
    ]

    expect(results.map(r => r.status)).toEqual(['delivered', 'delivered', 'delivered'])
    expect(tokenFetch).toHaveBeenCalledTimes(1) // cached across sends
    const form = new URLSearchParams(String(tokenFetch.mock.calls[0][1]?.body))
    expect(form.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer')
    const [header, claims, signature] = form.get('assertion')!.split('.')
    expect(JSON.parse(Buffer.from(claims, 'base64url').toString())).toMatchObject({
      iss: 'svc@proj.iam.gserviceaccount.com',
      scope: 'https://www.googleapis.com/auth/firebase.messaging',
    })
    const verify = createVerify('RSA-SHA256')
    verify.update(`${header}.${claims}`)
    expect(verify.verify(publicKey, Buffer.from(signature, 'base64url'))).toBe(true)
    expect(fcm).toHaveBeenCalledTimes(3)
    for (const [, init] of fcm.mock.calls as unknown as [string, RequestInit][]) {
      expect(new Headers(init.headers).get('authorization')).toBe('Bearer ya29.test')
    }
  })
})
