import { drizzle } from 'drizzle-orm/postgres-js'
import { migrate } from 'drizzle-orm/postgres-js/migrator'
import postgres from 'postgres'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { env } from './env.js' // the whole schema: what push-hub would refuse to start on stops the deploy here
const __dirname = path.dirname(fileURLToPath(import.meta.url))
const client = postgres(env.DATABASE_URL)
await migrate(drizzle(client), { migrationsFolder: path.resolve(__dirname, '../migrations') })
console.log('Migrations applied')
await client.end()
