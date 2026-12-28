import * as Sentry from '@sentry/node'
import { resolveDeployment } from './deployment.js'

// The only request headers an event keeps. Sentry records Authorization as is, and it carries the enroll key or
// a tenant API key, so everything else is dropped: an allowlist, which a new header or SDK version can't widen.
const KEPT_HEADERS = new Set(['user-agent', 'content-type', 'content-length', 'accept'])
const noQuery = (url: string) => url.split(/[?#]/)[0]

/** Starts error tracking. Without a DSN it's a no-op that returns false, so local runs and tests never report. */
export function initSentry(dsn: string): boolean {
  if (!dsn) return false
  Sentry.init({
    dsn,
    environment: resolveDeployment(process.env),
    sendDefaultPii: false,
    // Tenant-route bodies are provider credentials: a body never read can't leak.
    integrations: [Sentry.httpIntegration({ maxIncomingRequestBodySize: 'none' })],
    // Sentry sends an event unscrubbed if beforeSend throws, so a failed scrub drops it instead.
    beforeSend: (event) => { try { return scrubEvent(event) } catch { return null } },
    beforeBreadcrumb: scrubBreadcrumb,
    beforeSendTransaction: () => null, // no performance data: a transaction's url.full skips beforeSend
  })
  return true
}

/**
 * An event's request keeps its method, its URL without query or fragment, and KEPT_HEADERS. dbTimed keeps a failed
 * query's parameters out of its error, and this is the net for a query outside dbTimed: its message ends with them
 * (device tokens, user ids, encrypted credentials), so they're cut, and so is its stack, which repeats the message
 * (Sentry parses any line holding "at " as a frame). The SQL still names the query.
 */
export function scrubEvent(event: Sentry.ErrorEvent): Sentry.ErrorEvent {
  const r = event.request
  if (r) {
    event.request = {
      method: r.method,
      url: r.url && noQuery(r.url),
      headers: Object.fromEntries(Object.entries(r.headers ?? {}).filter(([name]) => KEPT_HEADERS.has(name.toLowerCase()))),
    }
  }
  for (const ex of event.exception?.values ?? []) {
    if (!ex.value?.includes('\nparams: ')) continue
    ex.value = ex.value.replace(/\nparams: [\s\S]*$/, '\nparams: [redacted]')
    delete ex.stacktrace
  }
  return event
}

/** An outgoing request's breadcrumb keeps only the URL's origin: APNs puts the device token in the path. */
export function scrubBreadcrumb(b: Sentry.Breadcrumb): Sentry.Breadcrumb {
  const url = b.data?.url
  if (typeof url === 'string') {
    b.data = { ...b.data, url: URL.canParse(url) ? new URL(url).origin : '', 'http.query': undefined, 'http.fragment': undefined }
  }
  return b
}
