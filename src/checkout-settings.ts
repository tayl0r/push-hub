// The checkout helper (vps DEPLOY.md § The checkout helper): every local entry point loads its checkout settings
// here. A deployed container isn't a git checkout, so it loads nothing there.
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseEnv } from 'node:util'

// This file's folder, not the cwd: a tool may start anywhere. (drizzle-kit leaves import.meta.dirname undefined.)
const here = path.dirname(fileURLToPath(import.meta.url))

/** git's answer, or undefined outside a git checkout (an image build has no .git). */
function git(...args: string[]): string | undefined {
  try {
    return execFileSync('git', args, { cwd: here, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  } catch {
    return undefined
  }
}

/** The checkout's folder: a worktree resolves to the checkout it was made from. */
function checkoutDir(): string | undefined {
  const common = git('rev-parse', '--path-format=absolute', '--git-common-dir')
  return common === undefined ? undefined : path.dirname(common)
}

/** The checkout settings file: a worktree's own root .env if it has one, else its checkout's. No production check:
 *  vite marks build and preview as production, and vite never runs in a deployed container. */
export function checkoutSettingsFile(): string | undefined {
  return [git('rev-parse', '--show-toplevel'), checkoutDir()]
    .filter((dir): dir is string => dir !== undefined)
    .map((dir) => path.join(dir, '.env'))
    .find((file) => existsSync(file))
}

/** Throws when DATABASE_URL or TEST_DATABASE_URL names a port other than <APP>_DB_PORT (a copy of .env.example with a
 *  line missed would silently reach the primary checkout's databases). Reads only the file's own lines, never
 *  process.env. The error names keys and ports, never a URL, which may hold a password. */
export function checkDatabasePorts(fileKeys: Record<string, string | undefined>, file: string): void {
  for (const [portKey, port] of Object.entries(fileKeys)) {
    if (!portKey.endsWith('_DB_PORT') || !port) continue
    const expected = Number(port) // a number, so a URL pasted into this line can't reach the error message
    const wrong = ['DATABASE_URL', 'TEST_DATABASE_URL'].flatMap((urlKey) => {
      const url = fileKeys[urlKey]
      if (!url) return []
      const parsed = URL.parse(url)
      if (parsed === null) return [`${urlKey} can't be read as a URL`]
      const named = parsed.port || '5432'
      return Number(named) === expected ? [] : [`${urlKey} names ${named}`]
    })
    if (wrong.length > 0) {
      throw new Error(
        `${file}: ${portKey} is ${expected}, but ${wrong.join(' and ')}. ` +
          "Make them agree on this checkout's claimed port (vps port-map.md)",
      )
    }
  }
}

/** Loads the checkout settings. A value already in the environment wins. Outside a git checkout it does nothing. */
export function loadCheckoutSettings(): void {
  if (checkoutDir() === undefined) return
  const file = checkoutSettingsFile()
  if (file) {
    process.loadEnvFile(file)
    checkDatabasePorts(parseEnv(readFileSync(file, 'utf8')), file)
  }
  // After loading, so it catches NODE_ENV from the file, an export or a justfile's dotenv-load alike, with or without
  // a file: production would bind the app servers to every interface.
  if (process.env.NODE_ENV === 'production') {
    throw new Error(
      'NODE_ENV=production in a checkout: unset it, and leave it out of its .env (vps DEPLOY.md § Checkout settings)',
    )
  }
}
