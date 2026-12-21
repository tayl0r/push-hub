import { defineConfig } from 'drizzle-kit'
import { loadCheckoutSettings } from './src/checkout-settings.js'

loadCheckoutSettings() // fills process.env from this checkout's .env

export default defineConfig({
  schema: './src/db/schema.ts',
  out: './migrations',
  dialect: 'postgresql',
  dbCredentials: { url: process.env.DATABASE_URL! },
})
