import type { PushTarget, SendResult, SendStatus } from './types.js'

// mismatch: the provider says this token doesn't belong to these credentials, which can be either one's fault.
// Only runTransport (index.ts) can tell which, so it turns each into `invalid` or `config`.
export type Classification = { kind: 'invalid' | 'mismatch' | 'transient' | 'failed' | 'config' }

/** What a transport returns to runTransport: a SendResult that may still be a mismatch. */
export type TransportResult = Omit<SendResult, 'status'> & { status: SendStatus | 'mismatch' }

/** The result for a target whose send threw. */
export function undelivered({ ref, token, provider }: PushTarget, { kind }: Classification, error: string): TransportResult {
  const result = { ref, token, provider, error }
  if (kind === 'transient' || kind === 'failed') return { ...result, status: 'failed', retryable: kind === 'transient' }
  return { ...result, status: kind }
}

const APNS_INVALID = new Set(['Unregistered', 'ExpiredToken']) // both 410: Apple says stop until it's registered again
const APNS_MISMATCH = new Set(['BadDeviceToken', 'DeviceTokenNotForTopic']) // or the tenant's production or bundleId is wrong
const APNS_TRANSIENT = new Set(['TooManyRequests', 'InternalServerError', 'ServiceUnavailable', 'Shutdown'])
const APNS_CONFIG = new Set(['BadTopic', 'TopicDisallowed', 'MissingTopic'])

export function classifyApns(httpStatus: number, reason: string): Classification {
  if (APNS_INVALID.has(reason)) return { kind: 'invalid' }
  if (APNS_MISMATCH.has(reason)) return { kind: 'mismatch' }
  if (APNS_TRANSIENT.has(reason)) return { kind: 'transient' }
  if (httpStatus === 403 || APNS_CONFIG.has(reason)) return { kind: 'config' } // Apple's every 403 is about the key or its JWT
  return { kind: 'failed' } // default-safe: unknown/payload never stops a token
}

const FCM_TRANSIENT = new Set([429, 500, 503])

export function classifyFcm(httpStatus: number, fcmCode?: string): Classification {
  // fcmCode is the FCM-specific code from error.details[].errorCode — NOT error.status
  // (error.status carries the canonical gRPC status: NOT_FOUND, PERMISSION_DENIED, …).
  if (fcmCode === 'UNREGISTERED') return { kind: 'invalid' }
  if (fcmCode === 'SENDER_ID_MISMATCH') return { kind: 'mismatch' } // or the tenant's service account is another project's
  if (fcmCode === 'INVALID_ARGUMENT') return { kind: 'failed' } // never invalid — also fires on payload bugs
  if (httpStatus === 401 || httpStatus === 403) return { kind: 'config' } // UNAUTHENTICATED / PERMISSION_DENIED
  if (FCM_TRANSIENT.has(httpStatus)) return { kind: 'transient' } // 429/500/503
  return { kind: 'failed' } // default-safe, never invalid
}
