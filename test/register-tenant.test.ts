// Runs scripts/register-tenant.sh for real against a local listener. Guards its secret handling:
// no key in jq argv, the tenant API key only in a new mode-600 file, and every refusal before the request.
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

const script = fileURLToPath(new URL('../scripts/register-tenant.sh', import.meta.url))
const enrollKey = 'enroll-test-key'
const apiKey = 'phk_test_0123456789abcdef'

const p8 = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }) as string
const fcmKey = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }) as string
const signingKey = Buffer.from(p8).toString('base64')
const apns = { keyId: 'KEYID12345', teamId: 'TEAMID1234', bundleId: 'com.example.test', signingKey, production: false }
const fcm = { projectId: 'test-proj', clientEmail: 'svc@test-proj.iam.gserviceaccount.com', privateKey: fcmKey }

let dir: string, url: string, server: http.Server
let status = 201
let reply201: object = {}
let requests: { auth?: string; body: string }[] = []
let onRequest = () => {}

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'register-tenant-'))
  // Dash-led names, passed as relative paths: no tool may read them as options.
  fs.writeFileSync(path.join(dir, '-AuthKey_TEST.p8'), p8)
  fs.writeFileSync(path.join(dir, '-sa.json'), JSON.stringify({ type: 'service_account', project_id: fcm.projectId, client_email: fcm.clientEmail, private_key: fcmKey }))
  // A jq ahead of the real one on PATH that logs each call's arguments, NUL-separated.
  fs.mkdirSync(path.join(dir, 'bin'))
  const realJq = execFileSync('/bin/sh', ['-c', 'command -v jq'], { encoding: 'utf8' }).trim()
  fs.writeFileSync(path.join(dir, 'bin', 'jq'), `#!/bin/sh\nprintf '%s\\0' "$@" >> "$JQ_ARGV_LOG"\nexec "${realJq}" "$@"\n`, { mode: 0o755 })
  // A user's .curlrc the script must ignore: `verbose` would print the enroll key, `include` would hide the tenant API key.
  fs.mkdirSync(path.join(dir, 'curlhome'))
  fs.writeFileSync(path.join(dir, 'curlhome', '.curlrc'), 'verbose\ninclude\n')

  server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      requests.push({ auth: req.headers.authorization, body })
      onRequest()
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(status === 201 ? reply201 : { error: 'Conflict' }))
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
  reply201 = { slug: 'x', apiKey }
  requests = []
  onRequest = () => {}
  fs.writeFileSync(path.join(dir, 'app.env'), 'KEEP=1\n') // an existing file the script must never write
  fs.writeFileSync(path.join(dir, 'jq-argv.log'), '')
})

// Async, not spawnSync: the listener answers from this same process.
async function run(...args: string[]) {
  const child = spawn('bash', [script, ...args], {
    cwd: dir,
    env: { ...process.env, PATH: `${path.join(dir, 'bin')}:${process.env.PATH}`, JQ_ARGV_LOG: path.join(dir, 'jq-argv.log'), CURL_HOME: path.join(dir, 'curlhome'), PUSH_HUB_ENROLL_KEY: enrollKey },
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
const fresh = (name: string) => { const p = path.join(dir, name); fs.rmSync(p, { force: true }); return p }

describe('register-tenant.sh', () => {
  it('sends both provider blocks, and writes the tenant API key only to a new mode-600 file', async () => {
    const out = fresh('both.key')
    const r = await run('my-app', '--env', 'dev', '--url', url, ...apnsArgs, ...fcmArgs, '--api-key-out', out)
    expect(r.code, r.stderr).toBe(0)
    expect(requests).toHaveLength(1)
    expect(requests[0].auth).toBe(`Bearer ${enrollKey}`)
    expect(JSON.parse(requests[0].body)).toEqual({ slug: 'my-app', apns, fcm })
    expect(fs.readFileSync(out, 'utf8')).toBe(`${apiKey}\n`)
    expect(fs.statSync(out).mode & 0o777).toBe(0o600)
    expect(r.stdout).toBe('')
    expect(r.stderr).not.toContain(apiKey)
    expect(r.stderr).not.toContain(enrollKey)
    const argv = fs.readFileSync(path.join(dir, 'jq-argv.log'), 'utf8')
    expect(argv).toContain('-AuthKey_TEST.p8') // the shim did log this run's jq calls
    for (const secret of [pemLine(p8), signingKey, pemLine(fcmKey), enrollKey, apiKey]) expect(argv).not.toContain(secret)
  })

  it.each([
    ['APNs only', apnsArgs, { slug: 'my-app', apns }, { slug: 'my-app', apns: redactedApns }],
    ['FCM only', fcmArgs, { slug: 'my-app', fcm }, { slug: 'my-app', fcm: redactedFcm }],
  ])('%s: neither sends nor dry-run prints an empty block for the other provider', async (_name, args, sent, printed) => {
    const r = await run('my-app', '--env', 'dev', '--url', url, ...args, '--api-key-out', fresh('one.key'))
    expect(r.code, r.stderr).toBe(0)
    expect(JSON.parse(requests[0].body)).toEqual(sent)
    const dry = await run('my-app', '--env', 'dev', '--url', url, ...args, '--dry-run')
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
    const r = await run('my-app', '--env', 'dev', '--url', url, ...fcmArgs, ...outArgs())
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
    const r = await run('my-app', '--env', env, '--url', url, ...apnsBlock, '--api-key-out', out, ...extra)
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
    const r = await run('my-app', '--env', 'dev', '--url', url, ...fcmArgs, ...args)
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
    const r = await run('my-app', '--env', env, '--url', url, ...apnsBlock, '--production', String(production), '--api-key-out', fresh('given.key'))
    expect(r.code, r.stderr).toBe(0)
    expect(JSON.parse(requests[0].body).apns.production).toBe(production)
  })

  it('a 201 without a readable apiKey fails, prints nothing of the response and leaves no key file', async () => {
    reply201 = { slug: 'x', key: apiKey } // the key under a field the script doesn't know
    const out = fresh('renamed.key')
    const r = await run('my-app', '--env', 'dev', '--url', url, ...fcmArgs, '--api-key-out', out)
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
    const r = await run('my-app', '--env', 'dev', '--url', url, ...fcmArgs, '--api-key-out', out)
    expect(requests).toHaveLength(1)
    expect(r.code).toBe(1)
    expect(r.stdout).toBe('')
    expect(r.stderr).not.toContain(apiKey)
    expect(r.stderr).toContain('new-tenant-key.sh')
    expect(fs.readFileSync(path.join(dir, 'app.env'), 'utf8')).toBe('KEEP=1\n')
  })

  it('removes the key file when the registration fails', async () => {
    status = 409
    const out = fresh('failed.key')
    const r = await run('my-app', '--env', 'dev', '--url', url, ...fcmArgs, '--api-key-out', out)
    expect(r.code).toBe(1)
    expect(requests).toHaveLength(1)
    expect(fs.existsSync(out)).toBe(false)
  })

  it('--dry-run redacts the provider keys, sends nothing and creates no file', async () => {
    const out = fresh('dry.key')
    const r = await run('my-app', '--env', 'dev', '--url', url, ...apnsArgs, ...fcmArgs, '--api-key-out', out, '--dry-run')
    expect(r.code, r.stderr).toBe(0)
    expect(requests).toHaveLength(0)
    expect(fs.existsSync(out)).toBe(false)
    expect(JSON.parse(r.stdout)).toEqual({ slug: 'my-app', apns: redactedApns, fcm: redactedFcm })
  })
})
