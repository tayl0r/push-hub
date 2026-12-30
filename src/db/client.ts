import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import { env } from '../env.js'
import * as schema from './schema.js'

const client = postgres(env.DATABASE_URL)
// Wrap every query call-site in dbTimed (drizzle has no public hook for this): it times the query and keeps its values out of errors.
export const db = drizzle(client, { schema })
export { schema }
