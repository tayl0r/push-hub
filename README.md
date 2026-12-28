# push-hub

A self-hosted, multi-tenant push-notification service. It owns the `user → device
tokens` mapping and sends **by user id**, using its built-in APNs/FCM engine
(`src/engine/`).

Instead of every app storing its own device tokens, holding APNs/FCM credentials, and
re-implementing dead-token handling, push-hub centralizes that behind two endpoints:

- **Register** a device — an app tells push-hub `userId → token` (+ platform).
- **Send** to a user — an app calls push-hub with a `userId` (or list); push-hub
  resolves every device that user has registered, sends through the engine, and stops
  sending to any token a provider reports dead. The app never sees a token lifecycle.

Each app is a **tenant**, isolated by its own API key, credentials, and token
namespace — one app can never see or push another app's users.

## API

All endpoints are under `/v1`, require `Authorization: Bearer <app key>`, and are
scoped to the tenant that key resolves to.

### `POST /v1/tokens` — register a device

```jsonc
// request
{ "userId": "u_123", "token": "<native-device-token>", "platform": "ios" } // or "android"
// response 200
{ "ok": true }
```

Upserts on `(tenant, token)`. If that device is already registered for this tenant
(e.g. it's re-registering under a new signed-in user), its `userId` is reassigned —
so within a tenant a device only ever maps to one current user. Registering a token push-hub had
stopped sending to (below) makes it live again.

`userId` is your own id for the user. Send an opaque id, never an email or a name, because push-hub logs it when a
query fails.

### `DELETE /v1/tokens` — unregister a device (e.g. on sign-out)

```jsonc
// request
{ "token": "<native-device-token>" }
// response 200
{ "ok": true, "deleted": 1 }
```

### `POST /v1/send` — send to one or more users

```jsonc
// request — Expo-flavored message fields, but `to` is user id(s), not a device token
{
  "to": "u_123",                                      // or ["u_123", "u_456"]
  "title": "New message",
  "body": "Alice: see you at 3pm",
  "data": { "type": "dm", "conversationId": "c1" },   // Record<string, string>
  "badge": 3,                                          // optional — iOS app-icon badge
  "sound": "default",                                  // optional — iOS + Android
  "priority": "high"                                   // optional — "high" (default) | "normal"
}
// response 200 — one ticket per device the message was attempted on
{
  "data": [
    { "userId": "u_123", "status": "ok" },
    { "userId": "u_123", "status": "error", "error": "Unregistered" },
    { "userId": "u_456", "status": "ok" }
  ]
}
```

`to` expands to every live device token of those users in this tenant. A multi-device
user yields one ticket per device (all carrying the same `userId`). A token a provider
reports dead is **stopped**: push-hub sends nothing more to it, and gives it no ticket, until the
app registers it again. Callers never have to track dead tokens, but push-hub keeps a stopped one,
with its user id, until `DELETE /v1/tokens`. So delete a token there before your app forgets it,
even if it gets no tickets.

**Read the tickets, not the status code.** `/v1/send` returns `200` whenever push-hub produced
a per-target outcome for the request — including when some targets failed. A provider
configuration fault (expired `.p8`, revoked service account, bad topic) and a provider this
tenant has not configured yet both come back as `200` with `error` tickets carrying the reason
(`"ExpiredProviderToken"`, `"provider not configured"`), **not** a `500`; a fault on one provider
never discards the other provider's delivered results, and dead tokens in the same batch are
still stopped. Fix a configuration fault with a credentials update
([Fixing bad credentials](#fixing-bad-credentials)). A `5xx` from `/v1/send`
means push-hub itself failed, and carries no tickets at all. `internal error` means it failed
before sending (database unavailable, say), so nothing went out. After `send failed` (an
unexpected engine defect), push-hub can't say what went out.

## Running it locally

Needs Docker, pnpm and Node 22 or later. The copied settings work as they are:

```bash
pnpm install
cp .env.example .env
docker compose up -d --wait   # push-hub's own Postgres
pnpm db:migrate
pnpm dev
```

On a dev machine push-hub answers that machine only: the API at `http://127.0.0.1:3006` and `/metrics` at
`http://127.0.0.1:9466`.

## Configuration

push-hub stores tenants in Postgres (provider credentials encrypted at rest), not in
env config. A running deployment needs two secrets beyond its database URL:

| Env var | Plane | Purpose |
|---|---|---|
| `PUSH_HUB_ENROLL_KEY` | deploy/agent | Registration-only. Authorizes `POST /v1/tenants` to claim a **new, unclaimed** slug — nothing else. Generate with `openssl rand -hex 24`. Keep it in the deploy/agent plane, not in each app's runtime env. |
| `PUSH_HUB_CRED_KEY` | server | 32-byte (64 hex char) AES-256-GCM key encrypting tenant creds at rest. Generate with `openssl rand -hex 32`. **Must be stable per environment forever** — changing it makes existing encrypted creds unrecoverable (the service fails to boot, by design). dev and prod get their own keys. |

See `deploy/.env.example` for the full set. There is no `PUSH_HUB_TENANTS` — tenants self-register.

Each deployment's compose lives on the server at `/opt/apps/<dir>/docker-compose.yml` and is
authoritative (vps `docs/adr/0002`). It sets `DEPLOY_ENV` (`development` on dev, `production` on prod)
and `NODE_ENV` (`production` on both), so no `.env` line can change either (vps `DEPLOY.md` § Environments).

### Registering a tenant (self-service)

An agent provisioning an app registers it once with the enroll key, through `scripts/register-tenant.sh`, run
where push-hub is reachable. It keeps every key off command lines and writes the tenant API key, shown once, only
to a new mode-600 file (`--help` lists every option). Export the env's enroll key as `PUSH_HUB_ENROLL_KEY`, read
from where it's kept rather than typed on the command line, where shell history would keep it:

```bash
scripts/register-tenant.sh my-app --env prod --network <docker-net> \
  --p8 AuthKey_XXXX.p8 --key-id <id> --team-id <id> --bundle com.example.myapp --production true \
  --firebase service-account.json --api-key-out my-app.key
```

The request it sends, for anyone calling the API another way, who must keep the keys out of argv just the same:

```
POST /v1/tenants        Authorization: Bearer <enroll key>
{ "slug": "my-app",
  "apns": { "keyId": "...", "teamId": "...", "bundleId": "com.example.myapp",
            "signingKey": "<base64 of the .p8>", "production": true },
  "fcm":  { "projectId": "...", "clientEmail": "...", "privateKey": "..." } }
→ 201 { "slug": "my-app", "apiKey": "phk_…" }   (shown once)
```

`apns` and `fcm` are each optional (an iOS-only or Android-only app needs just one), but
**at least one is required**. The `slug` is the app's **permanent** identifier — a
lowercase DNS-1123 label (`a-z`, `0-9`, and hyphens; must start and end alphanumeric;
≤63 chars) that can't be changed later, so choose it deliberately. The first registrant
of a slug owns it; a second registration of the same slug returns `409`. Registration validates credential *shape*,
not correctness — a well-formed-but-wrong `.p8`/Firebase key registers successfully and
only fails at first send.

`production` is required with `apns`, a JSON boolean (`--production true|false` in the script). It picks the
**APNs server** the tenant sends to, production or sandbox, and the iOS app's build decides it, never push-hub's
environment: TestFlight and App Store builds → `true`, an Xcode debug build → `false`. So a TestFlight build
registered on dev is `true` too. Without it the script refuses and push-hub answers `400`. A wrong value fails
every iOS send with `BadDeviceToken` ([Fixing bad credentials](#fixing-bad-credentials)). One tenant can't serve both
kinds of build, so a debug build that needs push gets its own tenant with `false`.

### Fixing bad credentials

Because registration only checks shape, wrong credentials show up at the first send. Fix them, or add or drop a
provider, with `scripts/update-tenant-credentials.sh`, run where push-hub is reachable. It keeps every key off
command lines and out of the terminal, takes the provider files as `register-tenant.sh` does, and reads the tenant
API key from a file, which can be the app's own `.env` (`--help` lists every option):

```bash
# Adds Firebase to an app registered with APNs only.
scripts/update-tenant-credentials.sh my-app --env prod --network <docker-net> \
  --api-key-file <the app's .env> --firebase service-account.json
# ✓ my-app on prod now has: apns, fcm
```

A provider the update doesn't name is kept. One it names is replaced whole, so fixing a wrong `production` takes all
five APNs options again, the `.p8` included. `--drop-apns` or `--drop-fcm` takes a provider away, but never the last one.

Check a new block against the app's build before sending it, since the script's `✓` doesn't. Credentials that don't match
the build deliver nothing, but they cost no device token: until a provider's credentials have delivered a push, push-hub
takes a mismatch as their fault and keeps sending to the token. Each ticket carries the reason, and push-hub's alerts
channel gets a `ProviderConfigError` naming it, once a day (UTC) per app and fault until an update fixes it:

| Reason | What's wrong |
|---|---|
| `DeviceTokenNotForTopic`, `BadTopic`, `TopicDisallowed` | `bundleId` (`--bundle`) isn't the app's, or the APNs key can't send to it |
| `BadDeviceToken` | `production` doesn't match the app's build |
| `BadEnvironmentKeyIdInToken` | the APNs key is for Apple's other server, so the key or `production` is wrong |
| `SENDER_ID_MISMATCH` | the service account is from another Firebase project than the app's build |

Once they have delivered one, the credentials are proven, and a mismatch means a dead token, which push-hub stops. A
credentials update or a restart starts the proof again. So just after either, one stray token can raise the alert with good
credentials: if that provider's other sends deliver, change nothing. If the app has no other live token there, nothing
can prove them, and the alert returns each day a send hits the stray. Check the credentials against the app's build, and
if they match, delete the stray with `DELETE /v1/tokens`.

If tokens were stopped by mistake, an operator can make them live again on push-hub's database (vps `DEPLOY.md` § Run a
command or a query on a deployment), with the app's slug and when it began. Do it once the credentials are right, or the
next send stops them again. An app that moves to another Firebase project, or from debug builds to TestFlight, may need it
too, after its credentials update: phones already on the new build can have been stopped under the old credentials.

```sql
update push_tokens set stopped_at = null, stopped_reason = null
where app_slug = 'my-app' and stopped_at >= '2026-12-27T09:00Z';
```

It can't bring back a token the app has since deleted with `DELETE /v1/tokens`: that one returns when the app registers it
again.

The request `update-tenant-credentials.sh` sends, for anyone calling the API another way, who must keep the keys out of
argv just the same:

```
PATCH /v1/tenant/credentials        Authorization: Bearer <tenant API key>
{ "slug": "my-app",     (required; refused if the key belongs to another tenant)
  "apns": null,         (null drops a provider, leaving it out keeps it)
  "fcm":  { … } }       (the same fields as at registration)
→ 200 { "slug": "my-app", "providers": ["fcm"] }   (what the tenant has now)
```

A `409` means nothing was saved: another update got there first, or the key was rotated. The error says which to do,
run it again or restart push-hub.

A tenant's API key manages **only its own** tenant. Key rotation / deregistration are operator actions. To rotate,
`scripts/new-tenant-key.sh my-app --api-key-out my-app.key` writes the new key only to that new mode-600 file and
prints its hash and the SQL to apply, and then the container needs a restart.

## Adopting push-hub in an app

Apps on the server's `apps_internal` Docker network reach push-hub by DNS at
`http://push-hub:3000` (or `http://push-hub-dev:3000` for dev), and no separate service
registry is needed. push-hub isn't exposed to the public internet by default: `/v1/send`
can push to any of a tenant's users, so only apps already on that network can reach it.
If an app off the server needs to call push-hub directly, that takes a reverse-proxy
route and a public domain in the deployment's server compose
(`/opt/apps/push-hub{,-dev}/docker-compose.yml`), not a change here, and it puts every
endpoint on the public internet.

1. **Register the tenant** with the enroll key (see Configuration above) and put the
   tenant API key from its `--api-key-out` file in the app's own `.env` / secret store.
2. The client sends its native device token to the app's own backend at every launch and
   whenever it changes. Every launch matters: it's what brings back a token push-hub
   stopped. The backend registers it via `POST /v1/tokens`, and on sign-out calls
   `DELETE /v1/tokens`. The `phk_…` key stays on the backend: never ship it in a client.
3. The backend calls `POST /v1/send` with the target `userId`(s) — push-hub fans out
   across each user's devices and stops sending to dead tokens.

See the built-in engine's [integration guide](docs/engine-integration.md) for how native
tokens and provider credentials work; push-hub moves the storage, fan-out, and dead-token
handling server-side, shared across apps.

## License

MIT
