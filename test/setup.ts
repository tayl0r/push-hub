// test/setup.ts — per-file setup (vitest setupFiles): runs in each test file's worker and
// shares its module registry, so this `register` IS the instance the file under test uses.
// Every test starts with zeroed metric values; test files never add their own reset.
import dns from 'node:dns'
import net from 'node:net'
import { beforeEach } from 'vitest'
import { register } from '../src/metrics.js'

beforeEach(() => { register.resetMetrics() })

// No test may leave the machine: a request that misses its stub fails here instead of reaching Apple or Google.
// Replaced outright, not with vi.spyOn, which a test file's vi.restoreAllMocks() would undo.
const { lookup } = dns
Object.assign(dns, {
  lookup(host: string, ...rest: [any, any]) {
    if (!net.isIP(host)) throw new Error(`a test looked up ${host}: stub the request, or dial 127.0.0.1`)
    return lookup(host, ...rest)
  },
})
