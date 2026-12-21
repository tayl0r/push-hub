import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { inspect, parseEnv } from 'node:util'
import { describe, it, expect } from 'vitest'

// env.ts eager-parses process.env on import; satisfy the required vars first, then import it.
process.env.DATABASE_URL ??= 'postgres://u:p@localhost:5432/db'
process.env.PUSH_HUB_ENROLL_KEY ??= 'enroll-secret'
process.env.PUSH_HUB_CRED_KEY ??= 'a'.repeat(64)

const { schema } = await import('../src/env.js')

const base = {
  DATABASE_URL: 'postgres://u:p@localhost:5432/db',
  PUSH_HUB_ENROLL_KEY: 'enroll-secret',
  PUSH_HUB_CRED_KEY: 'a'.repeat(64),
}

describe('env schema', () => {
  it('parses a valid config and decodes the cred key to a 32-byte Buffer', () => {
    const parsed = schema.parse(base)
    expect(Buffer.isBuffer(parsed.PUSH_HUB_CRED_KEY)).toBe(true)
    expect(parsed.PUSH_HUB_CRED_KEY.length).toBe(32)
  })

  it('rejects a cred key that is not 64 hex chars (not 32 bytes)', () => {
    expect(() => schema.parse({ ...base, PUSH_HUB_CRED_KEY: 'abc' })).toThrow()
  })

  it('rejects a DATABASE_URL that is not a URL', () => {
    expect(() => schema.parse({ ...base, DATABASE_URL: 'not a url' })).toThrow()
  })

  it('rejects a missing/blank enroll key', () => {
    expect(() => schema.parse({ ...base, PUSH_HUB_ENROLL_KEY: '' })).toThrow()
  })

  it('defaults GIT_COMMIT to "unknown"', () => {
    expect(schema.parse(base).GIT_COMMIT).toBe('unknown')
  })

  it('coerces METRICS_PORT from a string', () => {
    const parsed = schema.parse({ ...base, METRICS_PORT: '9500' })
    expect(parsed.METRICS_PORT).toBe(9500)
  })

  it('reads GIT_COMMIT', () => {
    expect(schema.parse({ ...base, NODE_ENV: 'production', GIT_COMMIT: 'abc123' }).GIT_COMMIT).toBe('abc123')
  })
})

describe('ports and listen address', () => {
  const local = { host: '127.0.0.1', PORT: 3006, METRICS_PORT: 9466 }
  const deployed = { host: '0.0.0.0', PORT: 3000, METRICS_PORT: 9464 }

  it.each([
    ['unset', {}, local],
    ['test', { NODE_ENV: 'test' }, local],
    ['production', { NODE_ENV: 'production' }, deployed],
    ['production, both ports set to the deployed ones', { NODE_ENV: 'production', PORT: '3000', METRICS_PORT: '9464' }, deployed],
  ])('NODE_ENV %s', (_name, vars, expected) => {
    expect(schema.parse({ ...base, ...vars })).toMatchObject(expected)
  })

  it.each([
    ['PORT', '3006', 'PORT must be 3000 when deployed, not 3006'],
    ['METRICS_PORT', '9466', 'METRICS_PORT must be 9464 when deployed, not 9466'],
  ])('refuses to start deployed with %s=%s, naming it', (key, value, message) => {
    const { error } = schema.safeParse({ ...base, NODE_ENV: 'production', [key]: value })
    expect(error?.issues).toEqual([expect.objectContaining({ path: [key], message: expect.stringContaining(message) })])
  })

  it.each([
    ['NODE_ENV', ''], // blank in a server's .env overrides the image's production
    ['NODE_ENV', 'Production'],
    ['PORT', ''], // would be port 0, a random one
    ['METRICS_PORT', ''],
    ['PORT', '70000'], // no listener can open these two
    ['METRICS_PORT', '9466.5'],
  ])('refuses %s=%j', (key, value) => {
    expect(schema.safeParse({ ...base, [key]: value }).error?.issues).toEqual([expect.objectContaining({ path: [key] })])
  })

  it.each(['development', 'test'])('refuses NODE_ENV=%s in the image, where it would listen on loopback', (NODE_ENV) => {
    const { error } = schema.safeParse({ ...base, NODE_ENV, GIT_COMMIT: 'abc123' })
    expect(error?.issues).toEqual([expect.objectContaining({ path: ['NODE_ENV'] })])
  })

  it('has no setting that opens a dev machine to the network', () => {
    expect(schema.parse({ ...base, HOST: '0.0.0.0', host: '0.0.0.0' }).host).toBe('127.0.0.1')
  })
})

it('a setting push-hub would refuse to start on stops the migration, and so the deploy', () => {
  // Nothing listens on port 1, so a migration that skips the check fails on the connection instead.
  const env = { ...process.env, ...base, DATABASE_URL: 'postgres://u:p@127.0.0.1:1/db', NODE_ENV: '' }
  const child = spawnSync(process.execPath, ['--import', 'tsx', 'src/migrate.ts'], { encoding: 'utf8', timeout: 10_000, env })
  expect(child.stderr).toMatch(/ZodError[\s\S]*"NODE_ENV"/)
})

it('never prints a refused value, since the deploy log is public', () => {
  const pasted = 'pasted-secret-1f4b'
  const { error } = schema.safeParse({ ...base, DATABASE_URL: pasted, PUSH_HUB_CRED_KEY: pasted, PORT: pasted, NODE_ENV: pasted })
  expect(error?.issues.map((i) => i.path[0])).toEqual(expect.arrayContaining(['DATABASE_URL', 'PUSH_HUB_CRED_KEY', 'PORT', 'NODE_ENV']))
  expect(inspect(error, { depth: null })).not.toContain(pasted)
})

describe('.env.example', () => {
  const template = parseEnv(readFileSync(new URL('../.env.example', import.meta.url), 'utf8'))

  it('works as it is', () => {
    expect(schema.parse(template)).toMatchObject({ host: '127.0.0.1', PORT: 3006, METRICS_PORT: 9466 })
  })

  it('is refused on a server, for its public keys as well as its ports', () => {
    const { error } = schema.safeParse({ ...template, NODE_ENV: 'production' })
    expect(error?.issues.map((i) => i.path[0]).sort()).toEqual(['METRICS_PORT', 'PORT', 'PUSH_HUB_CRED_KEY', 'PUSH_HUB_ENROLL_KEY'])
  })
})
