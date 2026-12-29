#!/usr/bin/env bash
set -euo pipefail

test -r /dev/kvm && test -w /dev/kvm || { echo 'KVM is required' >&2; exit 1; }
vm=$(nix build --no-link --print-out-paths -L \
  "git+file://$PWD?dir=infrastructure/nix&submodules=1#rules-browser")
work=$(mktemp -d)
export PLAYWRIGHT_BASE_URL=http://localhost:18081 RULES_ENABLED=1
unset RULES_TEST_BROKER_OFFLINE
TMPDIR="$work" USE_TMPDIR=1 "$vm"/bin/run-*-vm >"$work/console" 2>&1 &
pid=$!
cleanup() {
  kill "$pid" 2>/dev/null || true
  wait "$pid" 2>/dev/null || true
  rm -rf "$work"
}
trap cleanup EXIT
trap 'tail -100 "$work/console" >&2' ERR
for url in "$PLAYWRIGHT_BASE_URL/app/api/auth/get-session" http://localhost:12567/hello_world; do
  curl -fs --retry 180 --retry-all-errors --retry-delay 1 --max-time 5 "$url" >/dev/null
  kill -0 "$pid"
done
bun run playwright test e2e/rules-{publication,submissions}.test.ts e2e/play.test.ts \
  -g 'rules-publication.test.ts|rules-submissions.test.ts|Western shootout resolves|Western Cards rules draft|draft rooms reject' \
  --reporter=list "$@"
