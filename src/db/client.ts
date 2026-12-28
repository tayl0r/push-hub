import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import { env } from '../env.js'
import * as schema from './schema.js'

const client = postgres(env.DATABASE_URL)
// Every query call-site must be wrapped in dbTimed(operation, …): it times the query, and keeps the query's values out of a
// failure's error. See src/metrics.ts (no driver-level hook exists for either).
export const db = drizzle(client, { schema })
export { schema }
