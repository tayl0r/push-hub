import './load-checkout-settings.js' // first: it fills process.env, which the last line parses
import { z } from 'zod'

// Each listener's port. The deployed ones are fixed outside this repo, so a deployed push-hub refuses to start on any
// other; the local ones are this app's claims in vps's port-map.md.
const PORTS = {
  PORT: { deployed: 3000, local: 3006, why: 'apps dial push-hub on 3000' },
  METRICS_PORT: { deployed: 9464, local: 9466, why: 'Prometheus scrapes 9464' },
}

const TEMPLATE_KEY = "is .env.example's, which is public. Generate the server's own: deploy/.env.example says how."

// min(1): a blank PORT= coerces to 0, a random port.
const portSetting = z.coerce.number().int().min(1).max(65_535).optional()

export const schema = z.object({
  // The image sets production, on both environments (SENTRY_ENVIRONMENT tells them apart). Only a missing value
  // defaults: a blank or misspelt one on a server would otherwise put push-hub on loopback, where no app reaches it.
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
  // Only the image's build sets GIT_COMMIT. Any other NODE_ENV there would leave push-hub up on loopback, unreachable.
  if (!deployed && val.GIT_COMMIT !== 'unknown') {
    refuse('NODE_ENV', `must be production when deployed, dev included, not ${val.NODE_ENV}. Take it out of the server's .env.`)
  }
  // .env.example's keys are public, so a server's .env copied from it must not start.
  if (deployed && val.PUSH_HUB_ENROLL_KEY === 'local-enroll-key-not-a-secret') refuse('PUSH_HUB_ENROLL_KEY', TEMPLATE_KEY)
  if (deployed && val.PUSH_HUB_CRED_KEY.every((byte) => byte === 0)) refuse('PUSH_HUB_CRED_KEY', TEMPLATE_KEY)
  const port = (key: keyof typeof PORTS) => {
    const fixed = PORTS[key]
    const value = val[key] ?? (deployed ? fixed.deployed : fixed.local)
    if (deployed && value !== fixed.deployed) {
      refuse(key, `must be ${fixed.deployed} when deployed, not ${value}: ${fixed.why}. ` +
        `Take ${key} out of the server's .env, or set it to ${fixed.deployed}.`)
    }
    return value
  }
  // host has no setting of its own, so nothing on a dev machine can open push-hub to the network.
  return { ...val, PORT: port('PORT'), METRICS_PORT: port('METRICS_PORT'), host: deployed ? '0.0.0.0' : '127.0.0.1' }
})

export const env = schema.parse(process.env)
