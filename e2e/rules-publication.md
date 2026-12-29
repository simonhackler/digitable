# Hosted rules in full VM CI

Use the full Studio VM in `infrastructure/nix/tests/rules.nix` with
`services.digitable-rules.enable = true`. The boundary-only VM uses dummy
services. Wait for `rules-broker` to report `isolation ready` and for the
app, sync server, game server, migrated database and private storage to be
available. The NixOS module sets the service flags, credentials, socket groups
and runner digests.

Point `PLAYWRIGHT_BASE_URL` at the VM's browser-accessible origin (without
`/app`), including its HTTP and WebSocket proxy routes. From the repository
root, with Chromium available to Playwright, run:

```sh
RULES_ENABLED=1 bun run playwright test e2e/play.test.ts e2e/rules-publication.test.ts e2e/rules-submissions.test.ts
```

The runner flag must match the services. Check that the Western shootout,
Western draft, and Crazy Eights publication tests ran rather than skipped.
For ordinary CI without a broker, omit `RULES_ENABLED` and run the same specs.
Local play, freeform invitations, mode visibility and denial of legacy rules
uploads still run.
