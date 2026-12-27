// Runs the tenant scripts for real, the two that send a request against a local listener. Guards their secret
// handling: no key in jq or curl argv or on the terminal, a new tenant API key only in a new mode-600 file, and
// every refusal before the request.
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { spawn, execFileSync } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { once } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { hashKey } from '../src/auth.js'

const enrollKey = 'enroll-test-key'
const apiKey = `phk_${'0123456789abcdef'.repeat(3)}`

const p8 = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }) as string
const fcmKey = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }) as string
const signingKey = Buffer.from(p8).toString('base64')
const apns = { keyId: 'KEYID12345', teamId: 'TEAMID1234', bundleId: 'com.example.test', signingKey, production: false }
const fcm = { projectId: 'test-proj', clientEmail: 'svc@test-proj.iam.gserviceaccount.com', privateKey: fcmKey }

let dir: string, url: string, server: http.Server
let status = 201
let reply: object = {}
let requests: { method?: string; path?: string; auth?: string; body: string }[] = []
let onRequest = () => {}

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'register-tenant-'))
  // Dash-led names, passed as relative paths: no tool may read them as options.
  fs.writeFileSync(path.join(dir, '-AuthKey_TEST.p8'), p8)
  fs.writeFileSync(path.join(dir, '-sa.json'), JSON.stringify({ type: 'service_account', project_id: fcm.projectId, client_email: fcm.clientEmail, private_key: fcmKey }))
  // A jq and a curl ahead of the real ones on PATH that log each call's arguments, NUL-separated.
  fs.mkdirSync(path.join(dir, 'bin'))
  for (const tool of ['jq', 'curl']) {
    const real = execFileSync('/bin/sh', ['-c', `command -v ${tool}`], { encoding: 'utf8' }).trim()
    fs.writeFileSync(path.join(dir, 'bin', tool), `#!/bin/sh\nprintf '%s\\0' "$@" >> "$ARGV_LOG"\nexec "${real}" "$@"\n`, { mode: 0o755 })
  }
  // A user's .curlrc the script must ignore: `verbose` would print the enroll key, `include` would hide the tenant API key.
  fs.mkdirSync(path.join(dir, 'curlhome'))
  fs.writeFileSync(path.join(dir, 'curlhome', '.curlrc'), 'verbose\ninclude\n')

  server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      requests.push({ method: req.method, path: req.url, auth: req.headers.authorization, body })
      onRequest()
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(reply))
    })
  })
  server.listen(0, '127.0.0.1') // bind the address the script dials
  await once(server, 'listening')
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

afterAll(async () => {
  server.close()
  fs.rmSync(dir, { recursive: true, force: true })
})

beforeEach(() => {
  status = 201
  reply = { slug: 'x', apiKey }
  requests = []
  onRequest = () => {}
  fs.writeFileSync(path.join(dir, 'app.env'), 'KEEP=1\n') // an existing file the script must never write
  fs.writeFileSync(path.join(dir, 'argv.log'), '')
})

// Async, not spawnSync: the listener answers from this same process.
async function run(script: string, ...args: string[]) {
  const child = spawn('bash', [fileURLToPath(new URL(`../scripts/${script}`, import.meta.url)), ...args], {
    cwd: dir,
    env: { ...process.env, PATH: `${path.join(dir, 'bin')}:${process.env.PATH}`, ARGV_LOG: path.join(dir, 'argv.log'), CURL_HOME: path.join(dir, 'curlhome'), PUSH_HUB_ENROLL_KEY: enrollKey },
  })
  let stdout = '', stderr = ''
  child.stdout.on('data', (c) => (stdout += c))
  child.stderr.on('data', (c) => (stderr += c))
  const [code] = (await once(child, 'close')) as [number]
  return { code, stdout, stderr }
}

const apnsBlock = ['--p8', '-AuthKey_TEST.p8', '--key-id', apns.keyId, '--team-id', apns.teamId, '--bundle', apns.bundleId]
const apnsArgs = [...apnsBlock, '--production', 'false']
const fcmArgs = ['--firebase', '-sa.json']
const redactedApns = { ...apns, signingKey: `<redacted: ${signingKey.length} chars>` }
const redactedFcm = { ...fcm, privateKey: `<redacted: ${fcmKey.length} chars>` }
const pemLine = (pem: string) => pem.split('\n')[1]
const argvLog = () => fs.readFileSync(path.join(dir, 'argv.log'), 'utf8')
const fresh = (name: string) => { const p = path.join(dir, name); fs.rmSync(p, { force: true }); return p }

describe('register-tenant.sh', () => {
  it('sends both provider blocks, and writes the tenant API key only to a new mode-600 file', async () => {
    const out = fresh('both.key')
    const r = await run('register-tenant.sh', 'my-app', '--env', 'dev', '--url', url, ...apnsArgs, ...fcmArgs, '--api-key-out', out)
    expect(r.code, r.stderr).toBe(0)
    expect(requests).toHaveLength(1)
    expect(requests[0].auth).toBe(`Bearer ${enrollKey}`)
    expect(JSON.parse(requests[0].body)).toEqual({ slug: 'my-app', apns, fcm })
    expect(fs.readFileSync(out, 'utf8')).toBe(`${apiKey}\n`)
    expect(fs.statSync(out).mode & 0o777).toBe(0o600)
    expect(r.stdout).toBe('')
    expect(r.stderr).not.toContain(apiKey)
    expect(r.stderr).not.toContain(enrollKey)
    const argv = argvLog()
    expect(argv).toContain('-AuthKey_TEST.p8') // the shims did log this run's calls
    for (const secret of [pemLine(p8), signingKey, pemLine(fcmKey), enrollKey, apiKey]) expect(argv).not.toContain(secret)
  })

  it.each([
    ['APNs only', apnsArgs, { slug: 'my-app', apns }, { slug: 'my-app', apns: redactedApns }],
    ['FCM only', fcmArgs, { slug: 'my-app', fcm }, { slug: 'my-app', fcm: redactedFcm }],
  ])('%s: neither sends nor dry-run prints an empty block for the other provider', async (_name, args, sent, printed) => {
    const r = await run('register-tenant.sh', 'my-app', '--env', 'dev', '--url', url, ...args, '--api-key-out', fresh('one.key'))
    expect(r.code, r.stderr).toBe(0)
    expect(JSON.parse(requests[0].body)).toEqual(sent)
    const dry = await run('register-tenant.sh', 'my-app', '--env', 'dev', '--url', url, ...args, '--dry-run')
    expect(dry.code, dry.stderr).toBe(0)
    expect(JSON.parse(dry.stdout)).toEqual(printed)
  })

  it.each([
    ['no --api-key-out', () => []],
    ['an existing file', () => ['--api-key-out', 'app.env']],
    ['a dangling symlink', () => { fresh('dangling'); fs.symlinkSync('nowhere', path.join(dir, 'dangling')); return ['--api-key-out', 'dangling'] }],
    ['/dev/stdout', () => ['--api-key-out', '/dev/stdout']],
    ['a missing directory', () => ['--api-key-out', 'no-such-dir/key']],
  ])('refuses %s before the request', async (_name, outArgs) => {
    const r = await run('register-tenant.sh', 'my-app', '--env', 'dev', '--url', url, ...fcmArgs, ...outArgs())
    expect(r.code).not.toBe(0)
    expect(requests).toHaveLength(0)
    expect(r.stdout).toBe('')
    expect(fs.readFileSync(path.join(dir, 'app.env'), 'utf8')).toBe('KEEP=1\n')
    expect(fs.existsSync(path.join(dir, 'nowhere'))).toBe(false)
  })

  // A value other than true or false is refused too: jq would send it as false, the sandbox.
  it.each([
    ['dev', ['--dry-run']],
    ['prod', []],
    ['prod', ['--production', 'True']],
  ])('refuses APNs without --production true|false on %s %j, before the request or any file', async (env, extra) => {
    const out = fresh('noflag.key')
    const r = await run('register-tenant.sh', 'my-app', '--env', env, '--url', url, ...apnsBlock, '--api-key-out', out, ...extra)
    expect(r.code).not.toBe(0)
    expect(r.stderr).toContain('--production true|false')
    expect(requests).toHaveLength(0)
    expect(r.stdout).toBe('')
    expect(fs.existsSync(out)).toBe(false)
  })

  it.each([
    ['--production', ['--api-key-out', 'swallow.key', '--production', '--dry-run']],
    ['--api-key-out', ['--api-key-out', '--dry-run']],
    ['--api-key-out', ['--api-key-out', '-h']],
  ])('refuses %s followed by another flag instead of taking it as the value: %j', async (flag, args) => {
    const files = ['swallow.key', '--dry-run', '-h']
    files.forEach(fresh)
    const r = await run('register-tenant.sh', 'my-app', '--env', 'dev', '--url', url, ...fcmArgs, ...args)
    expect(r.code).not.toBe(0)
    expect(r.stderr).toContain(`missing value for ${flag}`)
    expect(requests).toHaveLength(0)
    for (const f of files) expect(fs.existsSync(path.join(dir, f))).toBe(false)
  })

  // Crossed pairs: --production is independent of --env.
  it.each([
    ['dev', true],
    ['prod', false],
  ])('sends --production as given on %s (%s)', async (env, production) => {
    const r = await run('register-tenant.sh', 'my-app', '--env', env, '--url', url, ...apnsBlock, '--production', String(production), '--api-key-out', fresh('given.key'))
    expect(r.code, r.stderr).toBe(0)
    expect(JSON.parse(requests[0].body).apns.production).toBe(production)
  })

  it('a 201 without a readable apiKey fails, prints nothing of the response and leaves no key file', async () => {
    reply = { slug: 'x', key: apiKey } // the key under a field the script doesn't know
    const out = fresh('renamed.key')
    const r = await run('register-tenant.sh', 'my-app', '--env', 'dev', '--url', url, ...fcmArgs, '--api-key-out', out)
    expect(r.code).toBe(1)
    expect(r.stdout).toBe('')
    expect(r.stderr).not.toContain(apiKey)
    expect(r.stderr).toContain('new-tenant-key.sh')
    expect(fs.existsSync(out)).toBe(false)
  })

  it.each([
    ['deleted', (out: string) => fs.rmSync(out)],
    ['swapped for a symlink', (out: string) => { fs.rmSync(out); fs.symlinkSync('app.env', out) }],
    ['swapped for a FIFO', (out: string) => { fs.rmSync(out); execFileSync('mkfifo', [out]) }],
  ])('fails, and never writes through the path, when the key file is %s during the request', async (_name, change) => {
    const out = fresh('changed.key')
    onRequest = () => change(out)
    const r = await run('register-tenant.sh', 'my-app', '--env', 'dev', '--url', url, ...fcmArgs, '--api-key-out', out)
    expect(requests).toHaveLength(1)
    expect(r.code).toBe(1)
    expect(r.stdout).toBe('')
    expect(r.stderr).not.toContain(apiKey)
    expect(r.stderr).toContain('new-tenant-key.sh')
    expect(fs.readFileSync(path.join(dir, 'app.env'), 'utf8')).toBe('KEEP=1\n')
  })

  it('removes the key file when the registration fails', async () => {
    status = 409
    reply = { error: 'slug already registered' }
    const out = fresh('failed.key')
    const r = await run('register-tenant.sh', 'my-app', '--env', 'dev', '--url', url, ...fcmArgs, '--api-key-out', out)
    expect(r.code).toBe(1)
    expect(requests).toHaveLength(1)
    expect(fs.existsSync(out)).toBe(false)
  })

  it('--dry-run redacts the provider keys, sends nothing and creates no file', async () => {
    const out = fresh('dry.key')
    const r = await run('register-tenant.sh', 'my-app', '--env', 'dev', '--url', url, ...apnsArgs, ...fcmArgs, '--api-key-out', out, '--dry-run')
    expect(r.code, r.stderr).toBe(0)
    expect(requests).toHaveLength(0)
    expect(fs.existsSync(out)).toBe(false)
    expect(JSON.parse(r.stdout)).toEqual({ slug: 'my-app', apns: redactedApns, fcm: redactedFcm })
  })
})

describe('update-tenant-credentials.sh', () => {
  const has = (...providers: string[]) => { status = 200; reply = { slug: 'my-app', providers } }
  const envFile = (text: string) => { fs.writeFileSync(path.join(dir, 'app.env'), text); return ['--api-key-file', 'app.env'] }
  const bareKey = () => envFile(`${apiKey}\n`)
  const update = (...args: string[]) => run('update-tenant-credentials.sh', 'my-app', '--env', 'dev', '--url', url, ...args)

  it("sends only the provider given, with the key from the app's .env, and says what the tenant now has", async () => {
    has('apns', 'fcm')
    const r = await update(...fcmArgs, ...envFile(`SESSION_SECRET=other-secret\nPUSH_HUB_API_KEY=${apiKey}\nPORT=3000\n`))
    expect(r.code, r.stderr).toBe(0)
    expect(requests).toEqual([{ method: 'PATCH', path: '/v1/tenant/credentials', auth: `Bearer ${apiKey}`, body: JSON.stringify({ slug: 'my-app', fcm }) }])
    expect(r.stderr).toContain('my-app on dev now has: apns, fcm')
    const seen = argvLog() + r.stdout + r.stderr
    expect(seen).toContain('/v1/tenant/credentials') // curl's shim did log this run's call
    for (const secret of [pemLine(fcmKey), apiKey, 'other-secret']) expect(seen).not.toContain(secret)
  })

  it.each([
    ['--drop-apns alone', ['--drop-apns'], { slug: 'my-app', apns: null }],
    ['a new APNs block and --drop-fcm', [...apnsArgs, '--drop-fcm'], { slug: 'my-app', apns, fcm: null }],
  ])('sends the dropped provider as null: %s', async (_name, args, sent) => {
    has('fcm')
    const r = await update(...args, ...bareKey())
    expect(r.code, r.stderr).toBe(0)
    expect(JSON.parse(requests[0].body)).toEqual(sent)
  })

  it.each([
    ['no provider change', () => bareKey(), 'nothing to change'],
    ['APNs given and dropped', () => [...apnsArgs, '--drop-apns', ...bareKey()], 'both given and dropped'],
    ['FCM given and dropped', () => [...fcmArgs, '--drop-fcm', ...bareKey()], 'both given and dropped'],
    ['both dropped', () => ['--drop-apns', '--drop-fcm', ...bareKey()], 'only one provider'],
    ['--production without the rest of the APNs block', () => [...fcmArgs, '--production', 'true', ...bareKey()], 'APNs needs all of'],
    ['an empty option value', () => ['--firebase', '', '--drop-apns', ...bareKey()], 'missing value for --firebase'],
    ['no --api-key-file', () => fcmArgs, '--api-key-file <file> is required'],
    ['a file with no tenant API key line', () => [...fcmArgs, ...envFile(`OTHER_KEY=${apiKey}\n`)], 'app.env needs exactly one line'],
    ['a quoted key', () => [...fcmArgs, ...envFile(`PUSH_HUB_API_KEY="${apiKey}"\n`)], 'app.env needs exactly one line'],
    ['two keys', () => [...fcmArgs, ...envFile(`${apiKey}\nPUSH_HUB_API_KEY=${apiKey}\n`)], 'app.env needs exactly one line'],
  ])('refuses %s before the request, printing no key', async (_name, args, message) => {
    const r = await update(...args())
    expect(r.code).toBe(1)
    expect(r.stderr).toContain(message)
    expect(requests).toHaveLength(0)
    expect(r.stdout + r.stderr).not.toContain(apiKey)
  })

  it("fails and shows push-hub's answer when it refuses the update", async () => {
    status = 400
    reply = { error: "this key belongs to 'other', not the slug sent" }
    const r = await update(...fcmArgs, ...bareKey())
    expect(r.code).toBe(1)
    expect(r.stderr).toContain("this key belongs to 'other'")
  })

  it('--dry-run shows the drop, redacts the provider key, sends nothing and needs no key file', async () => {
    const r = await update(...fcmArgs, '--drop-apns', '--dry-run')
    expect(r.code, r.stderr).toBe(0)
    expect(requests).toHaveLength(0)
    expect(JSON.parse(r.stdout)).toEqual({ slug: 'my-app', fcm: redactedFcm, apns: null })
  })
})

describe('new-tenant-key.sh', () => {
  it('writes the new key only to a new mode-600 file, and prints its hash and the SQL', async () => {
    const out = fresh('rotated.key')
    const r = await run('new-tenant-key.sh', 'my-app', '--api-key-out', out)
    expect(r.code, r.stderr).toBe(0)
    const text = fs.readFileSync(out, 'utf8')
    expect(text).toMatch(/^phk_[0-9a-f]{48}\n$/)
    expect(fs.statSync(out).mode & 0o777).toBe(0o600)
    const key = text.trim(), hash = hashKey(key)
    expect(r.stdout).toBe(`apiKeyHash: ${hash}\n\nUPDATE tenants SET api_key_hash = '${hash}', updated_at = now() WHERE slug = 'my-app';\n`)
    expect(r.stderr).not.toContain(key)
  })

  it.each([
    ['no --api-key-out', ['my-app']],
    ['an existing file', ['my-app', '--api-key-out', 'app.env']],
    ["a slug that isn't one", ["x' OR 'a'='a", '--api-key-out', 'never.key']],
  ])('refuses %s, printing no SQL', async (_name, args) => {
    const r = await run('new-tenant-key.sh', ...args)
    expect(r.code).toBe(1)
    expect(r.stdout).toBe('')
    expect(fs.readFileSync(path.join(dir, 'app.env'), 'utf8')).toBe('KEEP=1\n')
  })
})
