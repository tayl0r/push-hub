# push-hub

## Local checks

**Local checks: `pnpm verify`.** It runs the TypeScript build (`tsc`) and the vitest suite. Run it before calling a PR ready: no workflow runs on pull requests. The deploy runs the same command before it builds, so a red check stops the deploy. Needs a test Postgres at `TEST_DATABASE_URL`, exported (vitest doesn't read `.env`), and the suite migrates it itself. The `register-tenant.sh` test also needs bash, jq ≥ 1.6 and curl on `PATH`. A throwaway Postgres on a random local port, which claims nothing in vps `port-map.md`:

```bash
pg=push-hub-test-pg-${PWD##*/}   # one per checkout, so parallel worktrees never share (and TRUNCATE) one DB
docker run -d --rm --name $pg -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=pushhub_test -p 127.0.0.1::5432 postgres:17
until docker exec $pg pg_isready -h 127.0.0.1 -U postgres -d pushhub_test >/dev/null; do sleep 1; done
TEST_DATABASE_URL=postgres://postgres:postgres@$(docker port $pg 5432/tcp)/pushhub_test pnpm verify
```

### Test servers bind the address they dial

Bind test listeners to the same address the client calls. A wildcard listener can share an ephemeral port with a more specific listener on macOS/BSD, where a request to loopback then reaches the wrong process. For loopback tests, bind to `127.0.0.1`, wait for `listening`, and read the assigned port. For the deliberate bind-failure test, the blocker and metrics listener must instead use the same wildcard address.

## Deploy & branch policy

**`prod` is fast-forward only.** Promote with `git fetch origin && git push origin origin/main:refs/heads/prod` (GitHub's `main`, not your local one). Push nothing else to `prod`: no direct commit, `git revert`, force push, merge commit or PR with base `prod`. If GitHub refuses a push to `prod`, or `guard` says the commit isn't on `main`, stop and tell Taylor: the fix is his call, though your gh login could do it (vps's `DEPLOY.md` (tayl0r/vps) § GitHub repo settings (every repo)). A gate exit 2 follows the deploy-gate rule.

**Deploys go only through the deploy gate.** The deploy job is `tayl0r/vps-deploy`'s workflow, and guard and the build run vps-deploy's commit check (`tayl0r/vps-deploy/commit-check`). Both are pinned by full commit SHA. The deploy job logs in with the `VPS_*` secrets and can only redeploy this app: the server picks the image from its own compose and the migration from the vps app manifest, so never pass either from the workflow. Pin both only at a release tag's commit on vps-deploy's `main`, and never add another way of SSHing to the server. A failed deploy says why in the job log's `VPS deploy` error, and on the gate's `deploy-gate:` line when the gate ran. Exit 2 (refused) also pages Taylor as a possible leaked deploy key, so find out why before re-running it.

## Data safety

**Backups keep deleted data for up to 6 months.** This app's database is backed up hourly, and its files in MinIO daily, to the owner's Google Drive, encrypted, and kept for up to 6 months (vps `DEPLOY.md` § Backups). Anything user-facing that promises deletion (a privacy page, a delete-account flow, an email) must say that deleted data also leaves the backups within 6 months, never that no copy is kept.
