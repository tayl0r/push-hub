import { ApnsTransport } from './apns.js'
import { FcmTransport } from './fcm.js'
import type { Provider, PushNotification, PushService, PushServiceConfig, PushTarget, SendRequest, SendResult } from './types.js'

export * from './types.js'

export function createPushService(config: PushServiceConfig): PushService {
  const transports = {
    apns: config.apns ? new ApnsTransport(config.apns) : null,
    fcm: config.fcm ? new FcmTransport(config.fcm) : null,
  }

  const synthesized = (targets: PushTarget[], status: 'unconfigured' | 'error', error: string): SendResult[] =>
    targets.map(t => ({ ref: t.ref, token: t.token, provider: t.provider, status, error }))

  // A provider's credentials are proven once they've delivered a push. From then on a mismatch is the token's fault,
  // before then the credentials'. It resets with the engine, which each credentials update and boot builds anew.
  const proven = new Set<Provider>()

  const runTransport = async (
    provider: Provider,
    tokens: PushTarget[],
    n: PushNotification,
  ): Promise<SendResult[]> => {
    const transport = transports[provider]
    const targets = tokens.filter(t => t.provider === provider)
    if (!transport) return synthesized(targets, 'unconfigured', 'provider not configured')
    try {
      const results = await transport.send(targets, n)
      if (results.some(r => r.status === 'delivered')) proven.add(provider)
      const mismatch = proven.has(provider) ? 'invalid' : 'config'
      return results.map(r => ({ ...r, status: r.status === 'mismatch' ? mismatch : r.status }))
    } catch (err) {
      // Backstop: after #11 a transport rejects only on a defect outside the per-target map
      // (or from onError itself). Convert to per-target results rather than reject the join —
      // a sibling transport's batch must never be collateral.
      return synthesized(targets, 'error', `transport error: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  return {
    // Resolves exactly one SendResult per input target, always. Promise.all is safe here
    // precisely because runTransport absorbs rejections — it keeps the typed tuple destructure.
    async send({ tokens, notification }: SendRequest): Promise<SendResult[]> {
      const [a, f] = await Promise.all([
        runTransport('apns', tokens, notification),
        runTransport('fcm', tokens, notification),
      ])
      return [...a, ...f]
    },
    async close(): Promise<void> {
      await Promise.all([transports.apns?.close(), transports.fcm?.close()])
    },
  }
}
