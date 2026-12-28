import { describe, it, expect } from 'vitest'
import { classifyApns, classifyFcm } from '../../src/engine/classify.js'

describe('classifyApns', () => {
  it('maps dead-token reasons (both 410) to invalid', () => {
    for (const r of ['Unregistered', 'ExpiredToken']) {
      expect(classifyApns(410, r).kind).toBe('invalid')
    }
  })
  it('maps reasons that can be the token\'s fault or the credentials\' to mismatch', () => {
    for (const r of ['BadDeviceToken', 'DeviceTokenNotForTopic']) {
      expect(classifyApns(400, r).kind).toBe('mismatch')
    }
  })
  it('maps transient reasons to transient', () => {
    for (const [status, r] of [[429, 'TooManyRequests'], [500, 'InternalServerError'], [503, 'ServiceUnavailable'], [503, 'Shutdown']] as const) {
      expect(classifyApns(status, r).kind).toBe('transient')
    }
  })
  it('maps topic reasons, and every 403 (a wrong key), to config', () => {
    for (const r of ['BadTopic', 'TopicDisallowed', 'MissingTopic']) expect(classifyApns(400, r).kind).toBe('config')
    for (const r of ['InvalidProviderToken', 'BadEnvironmentKeyIdInToken', 'SomethingBrandNew']) {
      expect(classifyApns(403, r).kind).toBe('config')
    }
  })
  it('defaults unknown/payload reasons to failed (never invalid)', () => {
    for (const r of ['PayloadTooLarge', 'PayloadEmpty', 'BadMessageId', 'SomethingBrandNew', '']) {
      expect(classifyApns(400, r).kind).toBe('failed')
    }
  })
})

describe('classifyFcm', () => {
  it('maps UNREGISTERED to invalid and SENDER_ID_MISMATCH to mismatch (from details errorCode)', () => {
    expect(classifyFcm(404, 'UNREGISTERED').kind).toBe('invalid')
    expect(classifyFcm(403, 'SENDER_ID_MISMATCH').kind).toBe('mismatch')
  })
  it('maps INVALID_ARGUMENT to failed, NEVER invalid', () => {
    expect(classifyFcm(400, 'INVALID_ARGUMENT').kind).toBe('failed')
  })
  it('maps auth 401/403 (no invalid errorCode) to config', () => {
    expect(classifyFcm(401, 'UNAUTHENTICATED').kind).toBe('config')
    expect(classifyFcm(403, 'PERMISSION_DENIED').kind).toBe('config')
  })
  it('maps 429/500/503 to transient', () => {
    for (const s of [429, 500, 503]) expect(classifyFcm(s, 'UNAVAILABLE').kind).toBe('transient')
  })
  it('defaults unknown to failed', () => {
    expect(classifyFcm(418, undefined).kind).toBe('failed')
  })
  it('404 with only a canonical status (or no code) → failed, never invalid', () => {
    // NOT_FOUND here is the gRPC canonical status, not the FcmError UNREGISTERED code.
    expect(classifyFcm(404, 'NOT_FOUND').kind).toBe('failed')
    expect(classifyFcm(404, undefined).kind).toBe('failed')
  })
})
