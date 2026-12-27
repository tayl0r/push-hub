#!/usr/bin/env bash
# new-tenant-key.sh — rotate a push-hub tenant's API key (operator leak-recovery path).
#
# Self-service registration issues keys automatically (POST /v1/tenants) — you do NOT
# need this for normal onboarding. Use it only to rotate a leaked key out of band: it
# writes a fresh key to the new file --api-key-out names, never the terminal, and prints the
# key's SHA-256 hash and the SQL to point an existing tenant row at it. Apply the UPDATE, then
# RESTART the container — the running process serves tenants from an in-memory map that is
# rebuilt only at boot.
#
#   scripts/new-tenant-key.sh <slug> --api-key-out <new file>
#
#   --api-key-out <file>  (required) where the new tenant API key goes: the key and a newline,
#                         nothing else. The path must not exist yet (a symlink or a device like
#                         /dev/stdout counts as existing); the file is created mode 600
#
# Requires: tenant-lib.sh beside it, openssl, and sha256sum or shasum.
set -euo pipefail
. "$(dirname -- "${BASH_SOURCE[0]}")/tenant-lib.sh"

api_key_out=""
while [ $# -gt 0 ]; do
  case "$1" in
    --api-key-out) need_val "$@"; api_key_out="$2"; shift 2 ;;
    -h|--help)     show_help; exit 0 ;;
    -*)            die "unknown option: $1" ;;
    *)             set_slug "$1"; shift ;;
  esac
done
[ -n "$slug" ] || die "no slug given (see --help)"
open_key_file "$api_key_out"

key="phk_$(openssl rand -hex 24)"
# printf '%s' (not echo) so no trailing newline is hashed — must match Node's
# createHash('sha256').update(key).digest('hex') over the exact key string.
# Prefer sha256sum (Linux/VPS); fall back to shasum -a 256 (macOS).
if command -v sha256sum >/dev/null 2>&1; then
  hash="$(printf '%s' "$key" | sha256sum | cut -d' ' -f1)"
else
  hash="$(printf '%s' "$key" | shasum -a 256 | cut -d' ' -f1)"
fi

# Before the SQL is printed, so nobody points a tenant at a key that wasn't saved.
save_key "$key" "the new key wasn't saved, and nothing has changed; run it again"
cat <<SQL
apiKeyHash: $hash

UPDATE tenants SET api_key_hash = '$hash', updated_at = now() WHERE slug = '$slug';
SQL
echo "✓ new tenant API key for '$slug' written to $api_key_out. Apply the UPDATE on the push-hub database, restart the container, then put the key in the app's .env (never commit it)" >&2
