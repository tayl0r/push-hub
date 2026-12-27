#!/usr/bin/env bash
# update-tenant-credentials.sh — change a registered tenant's provider credentials.
#
# Sends PATCH /v1/tenant/credentials with the tenant API key. A provider given here replaces the stored
# one whole, --drop-* takes one away, and push-hub keeps a provider this doesn't name. Prints which
# providers the tenant has afterwards. No key goes on a command line or to the terminal.
#
# Run it where push-hub is reachable, as register-tenant.sh: on the VPS with `--network <docker-net>`.
#
#   scripts/update-tenant-credentials.sh <slug> --env dev|prod --api-key-file <file> [provider opts]
#
# Provider changes (at least one is required; the same provider can't be given and dropped):
#   APNs (all five together): --p8 <AuthKey.p8> --key-id <id> --team-id <id> --bundle <bundleId>
#                             --production true|false   (register-tenant.sh --help says which)
#   FCM:                      --firebase <service-account.json>
#   Drop one:                 --drop-apns | --drop-fcm   (push-hub refuses to drop a tenant's last one)
# Options:
#   --env dev|prod         (required) picks the push-hub URL, and nothing else
#   --api-key-file <file>  (required unless --dry-run) holds the tenant API key, on a line of its own or as
#                          PUSH_HUB_API_KEY=phk_… with no quotes, so the app's own .env works. push-hub
#                          refuses a key that isn't <slug>'s
#   --url <url>            override the push-hub base URL (default per --env)
#   --network <name>       run curl inside `docker run --network <name>` (reach internal-only push-hub)
#   --dry-run              print the request instead of sending it, with the provider keys redacted;
#                          needs no --api-key-file
#
# Requires: tenant-lib.sh beside it, jq ≥ 1.6, curl (and docker if --network is used).
set -euo pipefail
. "$(dirname -- "${BASH_SOURCE[0]}")/tenant-lib.sh"

api_key_file=""; drop=""
while [ $# -gt 0 ]; do
  case "$1" in
    --api-key-file) need_val "$@"; api_key_file="$2"; shift 2 ;;
    --drop-apns|--drop-fcm)
      [ -z "$drop" ] || die "only one provider can be dropped: a tenant needs at least one"
      drop=${1#--drop-}; shift ;;
    *)              request_arg "$@"; shift "$used" ;;
  esac
done
check_request
[ -n "$p8$firebase$drop" ] || die "nothing to change: give the --p8 group, --firebase, --drop-apns or --drop-fcm"
[ "$drop" != apns ] || [ -z "$p8" ] || die "APNs is both given and dropped"
[ "$drop" != fcm ] || [ -z "$firebase" ] || die "FCM is both given and dropped"
body=$(request_body | jq -c --arg drop "$drop" 'if $drop == "" then . else .[$drop] = null end')

echo "→ update '$slug' on $env  ($url${p8:+, apns.production=$production}${drop:+, dropping $drop})" >&2
if [ -n "$dry_run" ]; then show_dry_run PATCH /v1/tenant/credentials; exit 0; fi

[ -n "$api_key_file" ] || die "--api-key-file <file> is required: the file holding '$slug's tenant API key"
[ -f "$api_key_file" ] || die "no such --api-key-file: $api_key_file"
# Takes only a line that is exactly a key, so no other secret in the file is read or shown.
api_key=$(LC_ALL=C sed -nE 's/^(PUSH_HUB_API_KEY=)?(phk_[0-9a-f]{48})$/\2/p' < "$api_key_file")
[[ "$api_key" =~ ^phk_[0-9a-f]{48}$ ]] \
  || die "$api_key_file needs exactly one line that is a tenant API key: phk_… or PUSH_HUB_API_KEY=phk_…, with no quotes or spaces"

send PATCH /v1/tenant/credentials "$api_key" \
  || die "request failed — is push-hub reachable at $url? On the VPS use --network <docker-net>. The update may or may not have been saved; it's safe to run again."
[ "$code" = 200 ] || refused "credentials update"
now=$(printf '%s' "$out" | jq -re --arg env "$env" '"\(.slug) on \($env) now has: \(.providers | join(", "))"') \
  || die "HTTP 200 without the tenant's providers in the response"
echo "✓ $now" >&2
