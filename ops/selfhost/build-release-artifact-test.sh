#!/usr/bin/env bash
# Synthetic adapter contract test. Does not contact GitHub or run webpack.
set -Eeuo pipefail
here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
mkdir "$work/bin"
sha=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
cat > "$work/bin/git" <<'EOF'
#!/usr/bin/env bash
set -eu
[[ -z ${PRODUCTION_SENTINEL:-} ]]
case "$1" in
  clone) mkdir -p "${@: -1}/apps/web";;
  rev-parse) echo aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa;;
  *) exit 99;;
esac
EOF
cat > "$work/bin/corepack" <<'EOF'
#!/usr/bin/env bash
set -eu
if [[ $1 == --version ]]; then echo 0.37.0; exit; fi
[[ -z ${PRODUCTION_SENTINEL:-} ]]
case "$*" in
  'pnpm install --frozen-lockfile') ;;
  'pnpm --dir apps/web exec next build --webpack')
    [[ $NEXT_PUBLIC_APP_URL == https://fixture.example ]]
    [[ $ENTRY_SELF_HOST_RELEASE_SHA == aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa ]]
    mkdir -p apps/web/.next
    printf '%s\n' "$NEXT_DEPLOYMENT_ID" > apps/web/.next/BUILD_ID
    printf '{"config":{"deploymentId":"%s"}}\n' "$NEXT_DEPLOYMENT_ID" > apps/web/.next/required-server-files.json
    ;;
  *) exit 99;;
esac
EOF
chmod +x "$work/bin/git" "$work/bin/corepack"
export PATH="$work/bin:$PATH" PRODUCTION_SENTINEL=never-propagate
cat > "$work/config.json" <<'EOF'
{
 "NEXT_PUBLIC_APP_URL":"https://fixture.example",
 "NEXT_PUBLIC_SITE_URL":"https://fixture.example",
 "NEXT_PUBLIC_ENTRY_BOT_PROTECTION":"selfhost-rate",
 "NEXT_PUBLIC_GITHUB_APP_SLUG":"",
 "NEXT_PUBLIC_GITHUB_CLIENT_ID":"",
 "NEXT_PUBLIC_GITHUB_OAUTH_CLIENT_ID":"",
 "NEXT_PUBLIC_VERCEL_APP_CLIENT_ID":"",
 "NEXT_PUBLIC_VERCEL_PROJECT_PRODUCTION_URL":""
}
EOF
bash "$here/build-release-artifact.sh" "$sha" "$work/config.json" "$work/good"
test -s "$work/good/receipt.json"
test -s "$work/good/entry-release-$sha.tar.gz"
if bash "$here/build-release-artifact.sh" bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb "$work/config.json" "$work/mismatch"; then
  echo "Unexpected mismatched source success" >&2; exit 1
fi
[[ ! -e "$work/mismatch/receipt.json" ]]
sed 's/"NEXT_PUBLIC_GITHUB_APP_SLUG"/"PRIVATE_TOKEN"/' "$work/config.json" > "$work/bad.json"
if bash "$here/build-release-artifact.sh" "$sha" "$work/bad.json" "$work/invalid"; then
  echo "Unexpected non-allowlisted config success" >&2; exit 1
fi
[[ ! -e "$work/invalid/receipt.json" ]]
echo "PASS: synthetic build, source mismatch, forbidden environment field"
