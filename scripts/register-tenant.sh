#!/usr/bin/env bash
# register-tenant.sh — register an app as a push-hub tenant (self-service provisioning).
#
# Builds the POST /v1/tenants body (base64 + JSON escaping) from an APNs .p8 and/or a Firebase
# service-account JSON, and sends it with the enroll key. The once-shown tenant API key (phk_…)
# goes only to the new file --api-key-out names, never the terminal.
#
# push-hub is internal-network only, so run this where push-hub is reachable:
# on the VPS with `--network <docker-net>` (wraps curl in a throwaway container
# on that network), or from inside a container already on that network.
#
#   scripts/register-tenant.sh <slug> --env dev|prod --api-key-out <new file> [provider opts]
#
# Export the env's enroll key as PUSH_HUB_ENROLL_KEY first; never type it on the command line.
#
# Provider blocks (at least one is required):
#   APNs (all five together): --p8 <AuthKey.p8> --key-id <id> --team-id <id> --bundle <bundleId>
#                             --production true|false
#   FCM:                      --firebase <service-account.json>
# Options:
#   --env dev|prod        (required) picks the push-hub URL, and nothing else
#   --api-key-out <file>  (required unless --dry-run) where the tenant API key goes: the key and a
#                         newline, nothing else. The path must not exist yet (a symlink or a device
#                         like /dev/stdout counts as existing); the file is created mode 600 before
#                         the request, and removed if the run fails
#   --url <url>           override the push-hub base URL (default per --env)
#   --network <name>      run curl inside `docker run --network <name>` (reach internal-only push-hub)
#   --production <bool>   (required with APNs) which APNs server the app's tokens work on. How the iOS
#                         app is built decides it, never --env: true (production) for TestFlight and
#                         App Store builds, false (sandbox) for an Xcode debug build
#   --dry-run             print the request instead of sending it, with the enroll key and the
#                         provider keys redacted; needs no --api-key-out and creates no file
#
# Requires: tenant-lib.sh beside it, jq ≥ 1.6, curl (and docker if --network is used).
set -euo pipefail
. "$(dirname -- "${BASH_SOURCE[0]}")/tenant-lib.sh"

api_key_out=""
while [ $# -gt 0 ]; do
  case "$1" in
    --api-key-out) need_val "$@"; api_key_out="$2"; shift 2 ;;
    *)             request_arg "$@"; shift "$used" ;;
  esac
done
check_request
[ -n "$p8$firebase" ] || die "at least one provider required: --p8 group and/or --firebase"
body=$(request_body)

echo "→ register '$slug' on $env  ($url${p8:+, apns.production=$production})" >&2
if [ -n "$dry_run" ]; then show_dry_run POST /v1/tenants; exit 0; fi

[ -n "${PUSH_HUB_ENROLL_KEY:-}" ] || die "set PUSH_HUB_ENROLL_KEY to the $env enroll key (see vps's DEPLOY.md)"
open_key_file "$api_key_out"   # before the request: the key is shown once, so where it goes is settled first
send POST /v1/tenants "$PUSH_HUB_ENROLL_KEY" \
  || die "request failed — is push-hub reachable at $url? On the VPS use --network <docker-net>. If it failed mid-response, '$slug' may be registered: a retry then answers 409, and scripts/new-tenant-key.sh rotates the lost key."
[ "$code" = 201 ] || refused registration

# From here the slug is taken and the key exists only in $out, so no message prints the response.
lost="registered '$slug' on $env, but the tenant API key wasn't saved; rotate it with scripts/new-tenant-key.sh"
api_key=$(printf '%s' "$out" | jq -re '.apiKey') || die "HTTP 201 with no apiKey in the response: $lost"
save_key "$api_key" "$lost"
echo "✓ registered '$slug' on $env — tenant API key written to $api_key_out (put it in the app's .env, never commit it)" >&2
