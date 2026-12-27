import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import type { ApnsConfig, FcmConfig } from '../engine/index.js'
import { requireEnrollKey, requireTenant } from '../auth.js'
import { invalidBody } from './invalid-body.js'
import { TenantRegistry, InvalidCreds, SlugTaken, StaleTenant, type CredentialsUpdate } from '../registry.js'

const provider = z.looseObject({}) // provider shape is validated by the engine at build time, not here

// RFC 1123 / DNS-1123 label (as Kubernetes enforces): lowercase alphanumeric + internal
// hyphens, must start and end alphanumeric, 1–63 chars. Slugs are permanent tenant identities,
// so reject non-conforming input rather than normalizing it.
const SLUG_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/

// Both bodies are strict, so a misspelt provider is refused rather than ignored. Neither has a ≥1-provider refine: the
// registry owns that rule and answers it for both routes, via InvalidCreds → 400.
const registerBody = z.strictObject({
  slug: z.string().regex(SLUG_RE, 'slug must be a lowercase DNS-1123 label (a-z, 0-9, hyphens; start/end alphanumeric; ≤63 chars)'),
  apns: provider.optional(),
  fcm: provider.optional(),
})
const credsBody = z.strictObject({
  slug: z.string(),
  apns: provider.nullable().optional(),
  fcm: provider.nullable().optional(),
})

export function tenantRoutes(app: FastifyInstance, deps: { registry: TenantRegistry; enrollKey: string }) {
  app.post('/v1/tenants', { preHandler: requireEnrollKey(deps.enrollKey) }, async (req, reply) => {
    const parsed = registerBody.safeParse(req.body)
    if (!parsed.success) return invalidBody(reply, parsed.error)
    try {
      const { slug, apiKey } = await deps.registry.register({
        slug: parsed.data.slug,
        apns: parsed.data.apns as ApnsConfig | undefined,
        fcm: parsed.data.fcm as FcmConfig | undefined,
      })
      return reply.code(201).send({ slug, apiKey })
    } catch (err) {
      if (err instanceof SlugTaken) return reply.code(409).send({ error: 'slug already registered' })
      if (err instanceof InvalidCreds) return reply.code(400).send({ error: err.message })
      throw err
    }
  })

  app.patch('/v1/tenant/credentials', { preHandler: requireTenant(deps.registry) }, async (req, reply) => {
    const parsed = credsBody.safeParse(req.body)
    if (!parsed.success) return invalidBody(reply, parsed.error)
    const { slug } = req.tenant
    // The key alone picks the tenant, so a caller holding the wrong app's key would overwrite that app's credentials.
    if (parsed.data.slug !== slug) return reply.code(400).send({ error: `this key belongs to '${slug}', not the slug sent` })
    try {
      const providers = await deps.registry.updateCredentials(req.tenant, parsed.data as CredentialsUpdate)
      return reply.send({ slug, providers })
    } catch (err) {
      if (err instanceof InvalidCreds) return reply.code(400).send({ error: err.message })
      if (err instanceof StaleTenant) return reply.code(409).send({ error: err.message })
      throw err
    }
  })
}
