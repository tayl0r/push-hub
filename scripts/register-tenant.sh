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
# Requires: jq ≥ 1.6, curl (and docker if --network is used).
# No secret goes in argv (visible to `ps` / `docker inspect`): the enroll key reaches curl in a
# mode-600 config file and the body goes over stdin.
set -euo pipefail

die() { echo "error: $*" >&2; exit 1; }

slug=""; env=""; url=""; network=""; production=""
p8=""; key_id=""; team_id=""; bundle=""; firebase=""; dry_run=""; api_key_out=""

# Pinned by digest (vps's `<name>:<version>@sha256:<index digest>` form). Dependabot doesn't read
# scripts, so move it by hand: `docker buildx imagetools inspect curlimages/curl:<version>`, top Digest.
curl_image=curlimages/curl:8.23.0@sha256:3fb7e13e5d179a845c97d78204f3f1064d1907037f26a3ebf91710571151fd93

# each value flag requires a following argument — fail loudly if it's missing
need_val() { [ "$2" -ge 2 ] || die "missing value for $1"; }

while [ $# -gt 0 ]; do
  case "$1" in
    --env)         need_val "$1" $#; env="$2";         shift 2 ;;
    --api-key-out) need_val "$1" $#; api_key_out="$2"; shift 2 ;;
    --url)         need_val "$1" $#; url="$2";         shift 2 ;;
    --network)     need_val "$1" $#; network="$2";     shift 2 ;;
    --production)  need_val "$1" $#; production="$2";  shift 2 ;;
    --p8)          need_val "$1" $#; p8="$2";          shift 2 ;;
    --key-id)      need_val "$1" $#; key_id="$2";      shift 2 ;;
    --team-id)     need_val "$1" $#; team_id="$2";     shift 2 ;;
    --bundle)      need_val "$1" $#; bundle="$2";      shift 2 ;;
    --firebase)    need_val "$1" $#; firebase="$2";    shift 2 ;;
    --dry-run)     dry_run=1; shift ;;
    -h|--help)     awk 'NR>1 && /^#/ {sub(/^# ?/,""); print; next} NR>1 {exit}' "$0"; exit 0 ;;
    -*)            die "unknown option: $1" ;;
    *)             if [ -z "$slug" ]; then slug="$1"; shift; else die "unexpected arg: $1"; fi ;;
  esac
done

command -v jq >/dev/null || die "jq is required"
[ -n "$slug" ] || die "usage: register-tenant.sh <slug> --env dev|prod --api-key-out <new file> [provider opts]  (see --help)"
[[ "$slug" =~ ^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$ ]] \
  || die "slug '$slug' is not a valid DNS-1123 label (a-z, 0-9, hyphens; start/end alphanumeric; <=63 chars)"

# The push-hub URL follows the environment; the APNs server doesn't (it follows the app's build)
case "$env" in
  dev)  : "${url:=http://push-hub-dev:3000}" ;;
  prod) : "${url:=http://push-hub:3000}" ;;
  *)    die "--env must be dev or prod" ;;
esac
[ -z "$production" ] || [ "$production" = "true" ] || [ "$production" = "false" ] || die "--production must be true or false"

# APNs block (all fields required together, or none)
if [ -n "$p8$key_id$team_id$bundle" ]; then
  [ -n "$p8" ] && [ -n "$key_id" ] && [ -n "$team_id" ] && [ -n "$bundle" ] \
    || die "APNs needs all of --p8 --key-id --team-id --bundle"
  [ -n "$production" ] || die "APNs needs --production true|false: which APNs server the app's build uses (true: TestFlight or App Store; false: an Xcode debug build), the same in every environment"
  [ -f "$p8" ] || die "no such .p8 file: $p8"
  grep -q -- 'BEGIN PRIVATE KEY' "$p8" || die "$p8 doesn't look like a .p8 (no 'BEGIN PRIVATE KEY')"
fi

# FCM block: check the service-account JSON's fields (read via stdin so dash-prefixed paths are safe)
if [ -n "$firebase" ]; then
  [ -f "$firebase" ] || die "no such firebase json: $firebase"
  jq -e '.project_id'   < "$firebase" >/dev/null || die "firebase json: not JSON, or missing project_id"
  jq -e '.client_email' < "$firebase" >/dev/null || die "firebase json: missing client_email"
  jq -e '.private_key'  < "$firebase" >/dev/null || die "firebase json: missing private_key"
fi

[ -n "$p8$firebase" ] || die "at least one provider required: --p8 group and/or --firebase"
[ -n "$p8" ] || [ -z "$production" ] \
  || echo "note: --production is ignored with no APNs block (FCM-only registration)" >&2

# jq reads the provider files itself so no key lands in argv (an absent file reads as "" or []).
# signingKey is the .p8's base64, on one line. production is unset (null) only with no APNs block,
# which is its only reader.
body=$(jq -nc \
  --arg slug "$slug" \
  --arg keyId "$key_id" --arg teamId "$team_id" --arg bundle "$bundle" \
  --argjson production "${production:-null}" \
  --rawfile p8 "${p8:-/dev/null}" --slurpfile fb "${firebase:-/dev/null}" \
  '{slug:$slug}
   + (if $p8 != "" then {apns:{keyId:$keyId,teamId:$teamId,bundleId:$bundle,signingKey:($p8|@base64),production:$production}} else {} end)
   + (if $fb != [] then {fcm:{projectId:$fb[0].project_id,clientEmail:$fb[0].client_email,privateKey:$fb[0].private_key}} else {} end)')

echo "→ register '$slug' on $env  ($url${p8:+, apns.production=$production})" >&2

if [ -n "$dry_run" ]; then
  echo "DRY RUN — would POST $url/v1/tenants  (Authorization: Bearer <redacted>)" >&2
  printf '%s\n' "$body" | jq '((.apns|objects|.signingKey), (.fcm|objects|.privateKey)) |= "<redacted: \(length) chars>"'
  exit 0
fi

# The tenant API key is shown once, so where it goes is settled before the request: a new file,
# never an existing one (an app's .env passed by mistake stays untouched) and never the terminal.
[ -n "$api_key_out" ] || die "--api-key-out <file> is required: the tenant API key is written only there"
[ ! -e "$api_key_out" ] && [ ! -L "$api_key_out" ] \
  || die "--api-key-out $api_key_out already exists; name a new file"
[ -n "${PUSH_HUB_ENROLL_KEY:-}" ] || die "set PUSH_HUB_ENROLL_KEY to the $env enroll key (see vps's DEPLOY.md)"

# The trap removes the key file only once this run has made it, and not on success.
umask 077   # every file this script makes holds a secret
hdr_file=$(mktemp)
key_file_made=""
trap 'rm -f "$hdr_file"; [ -z "$key_file_made" ] || rm -f -- "$key_file_made"' EXIT
printf 'header = "Authorization: Bearer %s"\n' "$PUSH_HUB_ENROLL_KEY" > "$hdr_file"
# Opened once, here, and written through fd 3, so a path swapped for a symlink during the request
# can't redirect the key. noclobber also refuses a regular file that appeared since the check above.
set -o noclobber
{ exec 3> "$api_key_out"; } 2>/dev/null \
  || die "can't create --api-key-out $api_key_out (does its directory exist?)"
set +o noclobber
key_file_made=$api_key_out

# -q, which must come first, skips the user's .curlrc: its `verbose` would print the enroll key.
run_curl() {
  if [ -n "$network" ]; then
    # --user 0 so the container can read the root-owned mode-600 config
    docker run --rm -i --user 0 -v "$hdr_file":/tmp/curlrc:ro --network "$network" \
      "$curl_image" -q -K /tmp/curlrc "$@"
  else
    curl -q -K "$hdr_file" "$@"
  fi
}

resp=$(printf '%s' "$body" | run_curl -sS --connect-timeout 5 --max-time 60 -w $'\n%{http_code}' \
  -X POST "$url/v1/tenants" \
  -H 'Content-Type: application/json' \
  --data-binary @-) \
  || die "request failed — is push-hub reachable at $url? On the VPS use --network <docker-net>. If it failed mid-response, '$slug' may be registered: a retry then answers 409, and scripts/new-tenant-key.sh rotates the lost key."

code=$(printf '%s' "$resp" | tail -n1)
out=$(printf '%s' "$resp" | sed '$d')

if [ "$code" = "201" ]; then
  # From here the slug is taken and the key exists only in $out, so no message prints the response.
  lost="registered '$slug' on $env, but the tenant API key wasn't saved; rotate it with scripts/new-tenant-key.sh"
  api_key=$(printf '%s' "$out" | jq -re '.apiKey') || die "HTTP 201 with no apiKey in the response: $lost"
  printf '%s\n' "$api_key" >&3 || die "writing $api_key_out failed: $lost"
  key_file_made=""   # whatever is at the path now may not be ours, so the trap leaves it
  # fd 3 still writes if the path was deleted or swapped during the request, so check the path holds the key
  [ -f "$api_key_out" ] && [ "$(cat -- "$api_key_out" 2>/dev/null)" = "$api_key" ] || die "$api_key_out changed during the request: $lost"
  echo "✓ registered '$slug' on $env — tenant API key written to $api_key_out (put it in the app's .env, never commit it)" >&2
else
  echo "✗ registration failed (HTTP $code):" >&2
  printf '%s\n' "$out" | jq . >&2 2>/dev/null || printf '%s\n' "$out" >&2
  exit 1
fi
