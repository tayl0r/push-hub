import { afterAll } from 'vitest'
import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import * as schema from '../../src/db/schema.js'
import { testClient } from './test-client.js'

// Call it at a test file's top level: the client ends in that file's afterAll.
export function testDb() {
  const db = drizzle(testClient(), { schema })
  afterAll(() => db.$client.end())
  return db
}

// A database nothing listens on, so every query through it fails. Call it at a test file's top level, like testDb.
export function deadDb() {
  const db = drizzle(postgres('postgres://x:x@127.0.0.1:1/x', { max: 1, connect_timeout: 2, backoff: () => 0 }))
  afterAll(() => db.$client.end())
  return db
}
