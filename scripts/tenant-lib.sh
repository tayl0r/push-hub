# tenant-lib.sh: what the tenant scripts share. They source it from their own directory, so a copied script needs
# this file copied beside it. Every file they make holds a secret, hence the umask and the clean-up on exit.
#
# No secret goes in argv (visible to `ps` / `docker inspect`): jq reads the provider files itself, the bearer key
# reaches curl in a mode-600 config file, and the body goes over stdin.
umask 077

slug=""; env=""; url=""; network=""; production=""
p8=""; key_id=""; team_id=""; bundle=""; firebase=""; dry_run=""
hdr_file=""; key_file_made=""
trap '[ -z "$hdr_file" ] || rm -f -- "$hdr_file"; [ -z "$key_file_made" ] || rm -f -- "$key_file_made"' EXIT

# Pinned by digest (vps's `<name>:<version>@sha256:<index digest>` form). Dependabot doesn't read
# scripts, so move it by hand: `docker buildx imagetools inspect curlimages/curl:<version>`, top Digest.
curl_image=curlimages/curl:8.23.0@sha256:3fb7e13e5d179a845c97d78204f3f1064d1907037f26a3ebf91710571151fd93

die() { echo "error: $*" >&2; exit 1; }

# each value flag requires a following argument that isn't another flag, so a forgotten value can't
# swallow the next option (`--production --dry-run` would otherwise send for real), nor an empty one
# (an unset variable), which would read as the option not given
need_val() { [ $# -ge 2 ] && [[ -n $2 && $2 != --* && $2 != -h ]] || die "missing value for $1"; }

# prints the calling script's header comment
show_help() { awk 'NR>1 && /^#/ {sub(/^# ?/,""); print; next} NR>1 {exit}' "$0"; }

set_slug() {
  [ -z "$slug" ] || die "unexpected arg: $1"
  [[ "$1" =~ ^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$ ]] \
    || die "slug '$1' is not a valid DNS-1123 label (a-z, 0-9, hyphens; start/end alphanumeric; <=63 chars)"
  slug=$1
}

# Reads one argument that register-tenant.sh and update-tenant-credentials.sh both take, and sets
# $used to how many words it was, for the caller to shift.
request_arg() {
  used=2
  case "$1" in
    --env)         need_val "$@"; env="$2" ;;
    --url)         need_val "$@"; url="$2" ;;
    --network)     need_val "$@"; network="$2" ;;
    --production)  need_val "$@"; production="$2" ;;
    --p8)          need_val "$@"; p8="$2" ;;
    --key-id)      need_val "$@"; key_id="$2" ;;
    --team-id)     need_val "$@"; team_id="$2" ;;
    --bundle)      need_val "$@"; bundle="$2" ;;
    --firebase)    need_val "$@"; firebase="$2" ;;
    --dry-run)     dry_run=1; used=1 ;;
    -h|--help)     show_help; exit 0 ;;
    -*)            die "unknown option: $1" ;;
    *)             set_slug "$1"; used=1 ;;
  esac
}

# Checks what request_arg read, and picks the URL.
check_request() {
  command -v jq >/dev/null || die "jq is required"
  [ -n "$slug" ] || die "no slug given (see --help)"
  # --env picks only the URL; the APNs server comes from --production.
  case "$env" in
    dev)  : "${url:=http://push-hub-dev:3000}" ;;
    prod) : "${url:=http://push-hub:3000}" ;;
    *)    die "--env must be dev or prod" ;;
  esac

  if [ -n "$p8$key_id$team_id$bundle$production" ]; then
    [ -n "$p8" ] && [ -n "$key_id" ] && [ -n "$team_id" ] && [ -n "$bundle" ] \
      || die "APNs needs all of --p8 --key-id --team-id --bundle --production"
    [ "$production" = true ] || [ "$production" = false ] || die "APNs needs --production true|false: which APNs server the app's build uses (true: TestFlight or App Store; false: an Xcode debug build), the same in every environment"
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
}

# Prints the request body: the slug and each provider given (an absent file reads as "" or []). signingKey is
# the .p8's base64, on one line.
request_body() {
  jq -nc \
    --arg slug "$slug" \
    --arg keyId "$key_id" --arg teamId "$team_id" --arg bundle "$bundle" \
    --arg production "$production" \
    --rawfile p8 "${p8:-/dev/null}" --slurpfile fb "${firebase:-/dev/null}" \
    '{slug:$slug}
     + (if $p8 != "" then {apns:{keyId:$keyId,teamId:$teamId,bundleId:$bundle,signingKey:($p8|@base64),production:($production == "true")}} else {} end)
     + (if $fb != [] then {fcm:{projectId:$fb[0].project_id,clientEmail:$fb[0].client_email,privateKey:$fb[0].private_key}} else {} end)'
}

# show_dry_run METHOD PATH: prints $body with the provider keys redacted
show_dry_run() {
  echo "DRY RUN — would $1 $url$2  (Authorization: Bearer <redacted>)" >&2
  printf '%s\n' "$body" | jq '((.apns|objects|.signingKey), (.fcm|objects|.privateKey)) |= "<redacted: \(length) chars>"'
}

# open_key_file FILE: makes the --api-key-out file, never an existing one (an app's .env passed by mistake stays
# untouched) and never the terminal. Opened once, here, and written through fd 3, so a path swapped for a symlink
# meanwhile can't redirect the key. noclobber also refuses a regular file that appeared since the check above it.
# The exit trap removes the file unless save_key wrote it.
open_key_file() {
  [ -n "$1" ] || die "--api-key-out <file> is required: the tenant API key is written only there"
  [ ! -e "$1" ] && [ ! -L "$1" ] || die "--api-key-out $1 already exists; name a new file"
  set -o noclobber
  { exec 3> "$1"; } 2>/dev/null || die "can't create --api-key-out $1 (does its directory exist?)"
  set +o noclobber
  key_file_made=$1
}

# save_key KEY LOST: writes KEY and a newline to the open key file. LOST says what to do if that fails.
save_key() {
  local file=$key_file_made
  printf '%s\n' "$1" >&3 || die "writing $file failed: $2"
  key_file_made=""   # whatever is at the path now may not be ours, so the trap leaves it
  # fd 3 still writes if the path was deleted or swapped since it was opened, so check the path holds the key
  [ -f "$file" ] && [ "$(cat -- "$file" 2>/dev/null)" = "$1" ] || die "$file changed during the run: $2"
}

# -q, which must come first, skips the user's .curlrc: its `verbose` would print the bearer key.
run_curl() {
  if [ -n "$network" ]; then
    # --user 0 so the container can read the root-owned mode-600 config
    docker run --rm -i --user 0 -v "$hdr_file":/tmp/curlrc:ro --network "$network" \
      "$curl_image" -q -K /tmp/curlrc "$@"
  else
    curl -q -K "$hdr_file" "$@"
  fi
}

# send METHOD PATH KEY LOST: sends $body with KEY as the bearer key, and sets $code and $out to the answer.
# LOST says what to do if there was none.
send() {
  local resp
  hdr_file=$(mktemp) || die "can't make a temporary file"
  printf 'header = "Authorization: Bearer %s"\n' "$3" > "$hdr_file"
  resp=$(printf '%s' "$body" | run_curl -sS --connect-timeout 5 --max-time 60 -w $'\n%{http_code}' \
    -X "$1" "$url$2" \
    -H 'Content-Type: application/json' \
    --data-binary @-) || die "request failed — is push-hub reachable at $url? On the VPS use --network <docker-net>. $4"
  code=${resp##*$'\n'}
  out=${resp%$'\n'*}
}

# refused WHAT: prints push-hub's error answer and stops
refused() {
  echo "✗ $1 failed (HTTP $code):" >&2
  printf '%s\n' "$out" | jq . >&2 2>/dev/null || printf '%s\n' "$out" >&2
  exit 1
}
