# Hosted rules in development

On x86-64 Linux with KVM, start `devenv up app game-server`. The app, sync
server, game server, PostgreSQL and Garage run locally. Only the rules broker
and its launchers run in the `#rules-dev` VM.

In another terminal, run the publication, submission and multiplayer specs:

```sh
devenv shell -- bun run playwright test e2e/rules-publication.test.ts e2e/rules-submissions.test.ts e2e/play.test.ts
```

CI runs the full Playwright suite with hosted rules enabled, including the
Western shootout, Western draft and Crazy Eights republishing scenarios.
The [NixOS sandbox test](../infrastructure/nix/README.md#hosted-rules)
checks isolation and execution performance using the production packages.

To check freeform invitations and unavailable rules endpoints, stop the stack
with `devenv down` and set `DEV_RULES=false` for both services and tests:

```sh
DEV_RULES=false devenv up -d app
devenv processes wait --timeout 300
DEV_RULES=false devenv shell -- bun run playwright test e2e/rules-publication.test.ts e2e/rules-submissions.test.ts
```

On an isolated test stack with publishing enabled and both broker sockets
absent, set `RULES_ENABLED=1 RULES_TEST_BROKER_OFFLINE=1` and run the
`retry pins` test to verify that failed jobs never issue invitations.
