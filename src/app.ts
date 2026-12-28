import Fastify, { type FastifyError, type FastifyInstance } from 'fastify'
import { TenantRegistry } from './registry.js'
import { tokenRoutes } from './routes/tokens.js'
import { sendRoutes } from './routes/send.js'
import { tenantRoutes } from './routes/tenants.js'
import { registerHttpMetrics } from './metrics.js'

export function buildApp(deps: { db: any; registry: TenantRegistry; enrollKey: string }): FastifyInstance {
  const app = Fastify({ logger: true })
  // A 5xx answers fixed text: an error's own message is for the log, never the caller.
  app.setErrorHandler((err: FastifyError, req, reply) => {
    const status = err.statusCode ?? 500
    if (status >= 400 && status < 500) return reply.send(err) // Fastify's own answer
    reply.code(500)
    req.log.error({ req, res: reply, err, tenant: req.tenant?.slug }, 'request failed')
    return reply.send({ error: 'internal error' })
  })
  registerHttpMetrics(app)
  app.get('/health', async () => ({ ok: true }))
  tokenRoutes(app, deps)
  sendRoutes(app, deps)
  tenantRoutes(app, deps)
  return app
}
