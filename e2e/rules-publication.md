# Hosted rules in development

On x86-64 Linux with KVM, start `devenv up app game-server`. Test the current
branch URL with its normal app, sync server, game server and sandbox:

```sh
devenv shell -- bun run playwright test e2e/rules-publication.test.ts e2e/rules-submissions.test.ts
```

`devenv` sets `RULES_ENABLED` for the services and test runner. Set `DEV_RULES=false`
on both commands to test the disabled path.

## Standalone Studio VM

On x86-64 Linux with KVM, initialize submodules and install the workspace
dependencies, then run from the repository root:

```sh
devenv shell -- bash e2e/rules-browser.sh
```

`#rules-browser` boots the Studio services, rules broker and private test
object storage with a fresh database. Keep loopback ports 18081 and 12567
free. The script runs the publication, submission and hosted multiplayer
specs, then stops the VM. The separate `#rules-sandbox` check exercises
isolation, seeded replay and service permissions inside the VM.

To use an existing test stack, point `PLAYWRIGHT_BASE_URL` at its origin (without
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

On an isolated test stack with publishing enabled and both broker sockets
absent, set `RULES_ENABLED=1 RULES_TEST_BROKER_OFFLINE=1` and run the
`retry pins` test to verify that failed jobs never issue invitations.
