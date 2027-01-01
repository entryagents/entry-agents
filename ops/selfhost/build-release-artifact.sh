#!/usr/bin/env bash
# Run inside a disposable Linux build machine, never on the serving host.
set -Eeuo pipefail
umask 077

if [[ $# != 3 ]]; then
  echo "Usage: $0 EXPECTED_MAIN_SHA ABSOLUTE_PUBLIC_CONFIG_JSON OUTPUT_DIRECTORY" >&2
  exit 2
fi
sha=$1
config=$2
out=$3
[[ $sha =~ ^[0-9a-f]{40}$ && $sha != 0000000000000000000000000000000000000000 ]]
[[ $config = /* && $out = /* ]]
[[ ! -e "$out" ]]
[[ $(node --version) == v24.24.0 ]]
[[ $(corepack --version) == 0.37.0 ]]
script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
mkdir "$out"
mkdir "$work/home"

# Do not pass production env vars, user git credentials or package registry
# tokens to builds. Only the explicit public build-time allowlist is loaded.
clean=(env -i PATH="$PATH" HOME="$work/home" LC_ALL=C.UTF-8 CI=1)
"${clean[@]}" git clone --depth 1 --branch main https://github.com/entryagents/entry-agents.git "$work/source"
cd "$work/source"
[[ $("${clean[@]}" git rev-parse HEAD) == "$sha" ]]
"${clean[@]}" node --input-type=module - "$config" "$work/public.env" <<'JS'
import fs from "node:fs";
const config = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const keys = [
  "NEXT_PUBLIC_APP_URL", "NEXT_PUBLIC_SITE_URL",
  "NEXT_PUBLIC_ENTRY_BOT_PROTECTION", "NEXT_PUBLIC_GITHUB_APP_SLUG",
  "NEXT_PUBLIC_GITHUB_CLIENT_ID", "NEXT_PUBLIC_GITHUB_OAUTH_CLIENT_ID",
  "NEXT_PUBLIC_VERCEL_APP_CLIENT_ID", "NEXT_PUBLIC_VERCEL_PROJECT_PRODUCTION_URL"
];
if (!config || Object.keys(config).length !== keys.length ||
    !keys.every(key => Object.hasOwn(config, key) &&
    typeof config[key] === "string" && !/[\x00\r\n]/.test(config[key]))) {
  throw new Error("Invalid public build config");
}
for (const key of ["NEXT_PUBLIC_APP_URL", "NEXT_PUBLIC_SITE_URL"]) {
  const value = config[key];
  const url = new URL(value);
  if (url.protocol !== "https:" || url.origin !== value) throw new Error("Expected canonical HTTPS origin");
}
if (config.NEXT_PUBLIC_APP_URL !== config.NEXT_PUBLIC_SITE_URL ||
    config.NEXT_PUBLIC_ENTRY_BOT_PROTECTION !== "selfhost-rate") {
  throw new Error("Public origin or ingress mode mismatch");
}
fs.writeFileSync(process.argv[3], keys.map(k => k+"="+config[k]).join("\0")+"\0", {mode: 0o600});
JS
mapfile -d '' -t public < "$work/public.env"
"${clean[@]}" timeout --signal=TERM --kill-after=20s 5m corepack pnpm install --frozen-lockfile
"${clean[@]}" "${public[@]}" ENTRY_BOT_PROTECTION=selfhost-rate NEXT_TELEMETRY_DISABLED=1 \
  ENTRY_SELF_HOST_RELEASE_SHA="$sha" NEXT_DEPLOYMENT_ID="entry-$sha" \
  NODE_OPTIONS=--max-old-space-size=8192 NEXT_WEBPACK_PARALLELISM=2 CIRCLE_NODE_TOTAL=2 \
  timeout --signal=TERM --kill-after=30s 20m corepack pnpm --dir apps/web exec next build --webpack

# No database migrations during the build; the package's generic build task
# invokes migrations and is intentionally not used here.
rm -rf apps/web/.next/cache
printf '%s\n' "$sha" > RELEASE_SHA
artifact="$out/entry-release-$sha.tar.gz"
# The self-host restore filter rejects every .env-prefixed path component,
# including the tracked public setup template. Keep that file in the source
# checkout, but omit this exact non-runtime path from every sealed archive.
# Do not broaden this to a wildcard: unexpected runtime env files must fail
# the unchanged artifact verifier rather than be hidden.
tar --exclude='./.git' --exclude='*/.next/cache' --exclude='*/.turbo' \
  --anchored --exclude='./apps/web/.env.example' -czf "$artifact.partial" .
digest=$(sha256sum "$artifact.partial" | cut -d ' ' -f1)
python3 "$script_dir/verify-release-artifact.py" "$artifact.partial" --sha "$sha" --digest "$digest" > "$out/receipt.json.partial"
mv -- "$artifact.partial" "$artifact"
mv -- "$out/receipt.json.partial" "$out/receipt.json"
printf 'ARTIFACT_READY %s %s\n' "$sha" "$digest"
