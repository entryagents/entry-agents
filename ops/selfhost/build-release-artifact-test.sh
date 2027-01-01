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
  clone)
    mkdir -p "${@: -1}/apps/web"
    printf '%s\n' 'PUBLIC_PLACEHOLDER=' > "${@: -1}/apps/web/.env.example"
    printf '%s\n' 'retain me' > "${@: -1}/apps/web/env.example.md"
    ;;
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
    [[ -f apps/web/.env.example ]]
    if [[ $NEXT_PUBLIC_GITHUB_APP_SLUG == fixture-private-env ]]; then
      printf '%s\n' 'SYNTHETIC_PRIVATE_VALUE=not-a-real-secret' > apps/web/.env.local
    fi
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
tar -tzf "$work/good/entry-release-$sha.tar.gz" > "$work/members.txt"
if grep -Fx './apps/web/.env.example' "$work/members.txt"; then
  echo "Public setup template leaked into release archive" >&2; exit 1
fi
grep -Fx './apps/web/env.example.md' "$work/members.txt"
# Match the deployed restore filter's private-name check on every component
# of this known fixture archive, without weakening or invoking that filter.
python3 - "$work/good/entry-release-$sha.tar.gz" <<'PYTEST'
import pathlib, sys, tarfile
with tarfile.open(sys.argv[1], "r:gz") as archive:
    assert all(not any(p == ".git" or p == ".npmrc" or p.startswith(".env")
                       for p in pathlib.PurePosixPath(member.name).parts)
               for member in archive)
PYTEST
sed 's/"NEXT_PUBLIC_GITHUB_APP_SLUG":""/"NEXT_PUBLIC_GITHUB_APP_SLUG":"fixture-private-env"/' \
  "$work/config.json" > "$work/private-env.json"
if bash "$here/build-release-artifact.sh" "$sha" "$work/private-env.json" "$work/private-env"; then
  echo "Unexpected private env success" >&2; exit 1
fi
[[ ! -e "$work/private-env/receipt.json" && ! -e "$work/private-env/entry-release-$sha.tar.gz" ]]
if bash "$here/build-release-artifact.sh" bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb "$work/config.json" "$work/mismatch"; then
  echo "Unexpected mismatched source success" >&2; exit 1
fi
[[ ! -e "$work/mismatch/receipt.json" ]]
sed 's/"NEXT_PUBLIC_GITHUB_APP_SLUG"/"PRIVATE_TOKEN"/' "$work/config.json" > "$work/bad.json"
if bash "$here/build-release-artifact.sh" "$sha" "$work/bad.json" "$work/invalid"; then
  echo "Unexpected non-allowlisted config success" >&2; exit 1
fi
[[ ! -e "$work/invalid/receipt.json" ]]
echo "PASS: synthetic build, exact public-template omission, private-env rejection, source mismatch, forbidden environment field"
