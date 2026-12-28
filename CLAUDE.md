# push-hub

## Local checks

**Local checks: `pnpm verify`.** It type-checks all the TypeScript, tests included, then runs the build and the vitest suite. Run it before calling a PR ready: no workflow runs on pull requests. The deploy runs the same command before it builds, so a red check stops the deploy. Needs a test Postgres at `TEST_DATABASE_URL`, exported (the tests' database address never comes from `.env`), and the suite migrates it itself. The tenant scripts' test also needs bash, jq ≥ 1.6, curl and openssl on `PATH`. A throwaway Postgres on a random local port, which claims nothing in vps `port-map.md`:

```bash
pg=push-hub-test-pg-${PWD##*/}   # one per checkout, so parallel worktrees never share (and TRUNCATE) one DB
docker run -d --rm --name $pg -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=pushhub_test -p 127.0.0.1::5432 postgres:17
until docker exec $pg pg_isready -h 127.0.0.1 -U postgres -d pushhub_test >/dev/null; do sleep 1; done
TEST_DATABASE_URL=postgres://postgres:postgres@$(docker port $pg 5432/tcp)/pushhub_test pnpm verify
```

**Test servers bind the address they dial.** `listen(0, '127.0.0.1')` — never a wildcard, and both a bare `listen(0)` and an explicit `listen(0, '0.0.0.0')` are wildcards. A wildcard bind can be handed a port another process on the dev machine already holds on `127.0.0.1`, and that process answers instead — surfacing as an assertion failure, never a network error. `listen(0, host)` binds **asynchronously**, so `await once(server, 'listening')` before reading `.address()` or handing the server to supertest. Bind once per file, close it in `afterAll`. Full rationale: `vps/DEPLOY.md` § Test servers bind the address they dial.

## Local dev ports

Set up a checkout with README.md § Running it locally; the rules behind it are vps's `DEPLOY.md` (tayl0r/vps) § Setting up a checkout.

**Claim every host port this app binds in `vps/port-map.md` before using it.** That file is the authority; an unlisted port is unclaimed even if it happens to work. This covers **every** binding, not just compose `ports:` — a `PORT=3002` in `.env.example` and a `process.env.WEB_PORT || 5173` in `vite.config.ts` are exactly as collision-prone and harder to spot. Write the claimed number **literally in compose** (`ports: ["5438:5432"]`), since `.env`/`.envrc` aren't committed and a fresh clone otherwise lands on the shared `5432`/`3000`. Not `"${DB_PORT:-5438}:5432"` — compose resolves that from the shell, so an unrelated project exporting `DB_PORT` (setpiece does, via direnv) silently moves your container. A variable is only justified when one repo has two live checkouts, and then it needs a non-colliding name. Ports are **one pool**: if this app takes 5437 nothing else on the machine can bind it, whatever the service. A collision is usually silent — an unrelated project's database or API answers, and if the ends are compatible you read and write it with no error. Better still, bind nothing: an app whose database is only reached from inside its own compose project needs no `ports:` block and no claim. **`PORT` and `METRICS_PORT` are special** — deployed they must be 3000 and 9464 in every app (Traefik routing and Prometheus discovery), so a differing local value needs a `NODE_ENV=production` guard in the env schema that refuses to boot, or you have swapped a loud local collision for a silent production one. Full rationale: `vps/DEPLOY.md` § Local dev ports.

## Deploy & branch policy

**`prod` is fast-forward only.** Promote with `git fetch origin && git push origin origin/main:refs/heads/prod` (GitHub's `main`, not your local one). Push nothing else to `prod`: no direct commit, `git revert`, force push, merge commit or PR with base `prod`. If GitHub refuses a push to `prod`, or `guard` says the commit isn't on `main`, stop and tell Taylor: the fix is his call, though your gh login could do it (vps's `DEPLOY.md` (tayl0r/vps) § GitHub repo settings (every repo)). A gate exit 2 follows the deploy-gate rule.

**Deploys go only through the deploy gate.** The deploy job is `tayl0r/vps-deploy`'s workflow, and guard and the build run vps-deploy's commit check (`tayl0r/vps-deploy/commit-check`). Both are pinned by full commit SHA. The deploy job logs in with the `VPS_*` secrets and can only redeploy this app: the server picks the image from its own compose and the migration from the vps app manifest, so never pass either from the workflow. Pin both only at a release tag's commit on vps-deploy's `main`, and never add another way of SSHing to the server. A failed deploy says why in the job log's `VPS deploy` error, and on the gate's `deploy-gate:` line when the gate ran. Exit 2 (refused) also pages Taylor as a possible leaked deploy key, so find out why before re-running it.

## Data safety

**Backups keep deleted data for up to 6 months.** This app's database is backed up hourly, and its files in MinIO daily, to the owner's Google Drive, encrypted, and kept for up to 6 months (vps `DEPLOY.md` § Backups). Anything user-facing that promises deletion (a privacy page, a delete-account flow, an email) must say that deleted data also leaves the backups within 6 months, never that no copy is kept.
