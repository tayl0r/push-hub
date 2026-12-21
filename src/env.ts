import { z } from 'zod'
import { loadCheckoutSettings } from './checkout-settings.js'

// The deployed ports are fixed outside this repo; the local ones are push-hub's claims in vps's port-map.md.
const PORTS = {
  PORT: { deployed: 3000, local: 3006, why: 'apps dial push-hub on 3000' },
  METRICS_PORT: { deployed: 9464, local: 9466, why: 'Prometheus scrapes 9464' },
}

const TEMPLATE_KEY = "is .env.example's, which is public. Generate the server's own: deploy/.env.example says how."

// min(1): a blank PORT= coerces to 0, a random port.
const portSetting = z.coerce.number().int().min(1).max(65_535).optional()

export const schema = z.object({
  // production on both environments. A blank or misspelt value must not default: on a server that would mean loopback,
  // where no app reaches push-hub.
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  DATABASE_URL: z.url(),
  PORT: portSetting,
  METRICS_PORT: portSetting,
  PUSH_HUB_ENROLL_KEY: z.string().min(1),
  PUSH_HUB_CRED_KEY: z
    .string()
    .regex(/^[0-9a-f]{64}$/i, 'PUSH_HUB_CRED_KEY must be 64 hex chars (32 bytes)')
    .transform((s) => Buffer.from(s, 'hex')),
  GLITCHTIP_DSN: z.string().default(''),
  SENTRY_ENVIRONMENT: z.string().default('development'),
  GIT_COMMIT: z.string().default('unknown'),
}).transform((val, ctx) => {
  const deployed = val.NODE_ENV === 'production'
  const refuse = (key: string, message: string) => ctx.addIssue({ code: 'custom', path: [key], message: `${key} ${message}` })
  // Only the image's build sets GIT_COMMIT, so this push-hub is deployed.
  if (!deployed && val.GIT_COMMIT !== 'unknown') {
    refuse('NODE_ENV', `must be production when deployed, dev included, not ${val.NODE_ENV}. Take it out of the server's .env.`)
  }
  if (deployed && val.PUSH_HUB_ENROLL_KEY === 'local-enroll-key-not-a-secret') refuse('PUSH_HUB_ENROLL_KEY', TEMPLATE_KEY)
  if (deployed && val.PUSH_HUB_CRED_KEY.every((byte) => byte === 0)) refuse('PUSH_HUB_CRED_KEY', TEMPLATE_KEY)
  const port = (key: keyof typeof PORTS) => {
    const fixed = PORTS[key]
    const value = val[key] ?? (deployed ? fixed.deployed : fixed.local)
    if (deployed && value !== fixed.deployed) {
      refuse(key, `must be ${fixed.deployed} when deployed, not ${value}: ${fixed.why}. Take it out of the server's .env.`)
    }
    return value
  }
  // host is deliberately not a setting: nothing may open a dev machine to the network.
  return { ...val, PORT: port('PORT'), METRICS_PORT: port('METRICS_PORT'), host: deployed ? '0.0.0.0' : '127.0.0.1' }
})

loadCheckoutSettings()
export const env = schema.parse(process.env)
