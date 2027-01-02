// test/setup.ts — per-file setup (vitest setupFiles): runs in each test file's worker and
// shares its module registry, so this `register` IS the instance the file under test uses.
// Every test starts with zeroed metric values; test files never add their own reset.
import dns from 'node:dns'
import net from 'node:net'
import { beforeEach } from 'vitest'
import { register } from '../src/metrics.js'

beforeEach(() => { register.resetMetrics() })

// A request that misses its stub fails here instead of reaching Apple or Google.
// Not vi.spyOn: a test file's vi.restoreAllMocks() would undo it.
const { lookup } = dns
Object.assign(dns, {
  lookup(host: string, ...rest: [any, any]) {
    if (net.isIP(host)) return lookup(host, ...rest)
    // Not a throw: some clients (postgres.js) never see one, and hang.
    process.nextTick(rest.at(-1), new Error(`a test looked up ${host}: stub the request, or dial 127.0.0.1`))
  },
})
