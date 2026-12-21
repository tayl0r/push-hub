// Reference test from vps DEPLOY.md § The checkout helper. Copy as is, changing only the import path.
import { afterEach, expect, it, vi } from 'vitest'
import { checkDatabasePorts } from '../src/checkout-settings.js'

const file = '/checkout/.env'
const url = (port?: number) => `postgresql://app:app@127.0.0.1${port === undefined ? '' : `:${port}`}/app`
const agree = "Make them agree on this checkout's claimed port (vps port-map.md)"

function refusal(fileKeys: Record<string, string>): string | undefined {
  try {
    checkDatabasePorts(fileKeys, file)
    return undefined
  } catch (error) {
    return (error as Error).message
  }
}

afterEach(() => {
  vi.unstubAllEnvs()
})

it("passes when the file's database address names its port", () => {
  expect(refusal({ APP_DB_PORT: '5447', DATABASE_URL: url(5447), TEST_DATABASE_URL: url(5447) })).toBeUndefined()
})

it('refuses a URL on another port, naming keys and ports, never a URL', () => {
  expect(refusal({ APP_DB_PORT: '5447', DATABASE_URL: url(5446), TEST_DATABASE_URL: url(5446) })).toBe(
    `${file}: APP_DB_PORT is 5447, but DATABASE_URL names 5446 and TEST_DATABASE_URL names 5446. ${agree}`,
  )
})

it('reads a URL with no port as 5432', () => {
  expect(refusal({ APP_DB_PORT: '5432', DATABASE_URL: url() })).toBeUndefined()
  expect(refusal({ APP_DB_PORT: '5447', DATABASE_URL: url() })).toBe(
    `${file}: APP_DB_PORT is 5447, but DATABASE_URL names 5432. ${agree}`,
  )
})

it("refuses a URL it can't read, without printing it", () => {
  expect(refusal({ APP_DB_PORT: '5447', DATABASE_URL: 'postgresql://app:a#b@127.0.0.1:5447/app' })).toBe(
    `${file}: APP_DB_PORT is 5447, but DATABASE_URL can't be read as a URL. ${agree}`,
  )
})

it("refuses a *_DB_PORT that isn't a number, without printing it", () => {
  expect(refusal({ APP_DB_PORT: url(5447), DATABASE_URL: url(5447) })).toBe(
    `${file}: APP_DB_PORT is NaN, but DATABASE_URL names 5447. ${agree}`,
  )
})

it('checks only the URLs the file sets, and nothing when it sets no *_DB_PORT (a bare DB_PORT is none)', () => {
  expect(refusal({ APP_DB_PORT: '5447', TEST_DATABASE_URL: url(5447) })).toBeUndefined()
  expect(refusal({ APP_DB_PORT: '', DATABASE_URL: url(5446) })).toBeUndefined()
  expect(refusal({ DATABASE_URL: url(5446), TEST_DATABASE_URL: url(5447) })).toBeUndefined()
  expect(refusal({ DB_PORT: '5447', DATABASE_URL: url(5446) })).toBeUndefined()
})

it('checks every *_DB_PORT the file sets, so two with different ports refuse, naming the one that disagrees', () => {
  expect(refusal({ APP_DB_PORT: '5447', OTHER_DB_PORT: '5448', DATABASE_URL: url(5447) })).toBe(
    `${file}: OTHER_DB_PORT is 5448, but DATABASE_URL names 5447. ${agree}`,
  )
})

it("compares the file's own lines only, never a value set from outside", () => {
  vi.stubEnv('OTHER_APP_DB_PORT', '5999') // another app's leftover export
  vi.stubEnv('DATABASE_URL', url(5440)) // a launcher's value on the one command it starts
  expect(refusal({ APP_DB_PORT: '5447', DATABASE_URL: url(5447) })).toBeUndefined()
})
