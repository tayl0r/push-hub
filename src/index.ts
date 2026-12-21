import { createRequire } from 'node:module'
import * as Sentry from '@sentry/node'
import { env } from './env.js'
import { initSentry } from './sentry.js'
import { db } from './db/client.js'
import { TenantRegistry } from './registry.js'
import { buildApp } from './app.js'
import { setBuildInfo, registerSampledGauges, startMetricsServer } from './metrics.js'
import { countTokens } from './store.js'

const reporting = initSentry(env.GLITCHTIP_DSN)

const registry = new TenantRegistry({ db, credKey: env.PUSH_HUB_CRED_KEY })
await registry.load() // decrypts + builds every tenant; throws → deploy fails loud on a wrong cred key
const app = buildApp({ db, registry, enrollKey: env.PUSH_HUB_ENROLL_KEY })
if (reporting) Sentry.setupFastifyErrorHandler(app)

const require = createRequire(import.meta.url)
const { version } = require('../package.json') as { version: string }
setBuildInfo({ version, commit: env.GIT_COMMIT })
registerSampledGauges({ tenantsCount: () => registry.size, tokensCount: () => countTokens(db) })
startMetricsServer(env.METRICS_PORT, env.host)

await app.listen({ port: env.PORT, host: env.host })
console.log(`push-hub listening on ${env.PORT} (metrics on ${env.METRICS_PORT}) with ${registry.size} tenant(s)`)
