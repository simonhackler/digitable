# Nix Infrastructure

Targets:

- `studio-install`: install with `nixos-anywhere`
- `studio-vm`: local VM
- `studio-prod`: deployed system used by `deploy-rs`

The flake builds both SvelteKit apps from source with Bun. It resolves the repo root relative to
`infrastructure/nix/flake.nix`, so no repo-root environment variable is required.

Secrets are read through `sops-nix` from `infrastructure/nix/secrets/secrets.yaml`. The host expects an age
identity derived from the server's SSH host key and currently declares:

- `replicate-api-token`, rendered into `app.env` as `REPLICATE_API_TOKEN`
- `s3-access-key-id`, rendered into `app.env` as `S3_ACCESS_KEY_ID`
- `s3-secret-access-key`, rendered into `app.env` as `S3_SECRET_ACCESS_KEY`
- `kit-api-key`, rendered into `studio.env` as `KIT_API_KEY`

Make sure that encrypted key exists in `infrastructure/nix/secrets/secrets.yaml` before deploying.

The production app stores playtest project files in the private Backblaze B2 bucket `digitable`. Non-secret S3
settings are hardcoded in `hosts/studio.nix`:

- endpoint: `https://s3.eu-central-003.backblazeb2.com`
- region: `eu-central-003`
- bucket: `digitable`
- path-style requests: enabled

Use a bucket-scoped Backblaze Application Key for `s3-access-key-id` and `s3-secret-access-key`; do not use the
Backblaze master application key. Set `s3-access-key-id` to Backblaze's generated `keyID` value, not the key name
shown in the Backblaze UI. Set `s3-secret-access-key` to the generated `applicationKey` value.

To add a new secret:

1. Edit `infrastructure/nix/secrets/secrets.yaml` with `sops`, for example:

   ```bash
   sops infrastructure/nix/secrets/secrets.yaml
   ```

   Then add a new top-level key such as:

   ```yaml
   replicate-api-token: your-secret-value
   ```

   and save the file so `sops` re-encrypts it.

2. Declare it in `infrastructure/nix/hosts/studio.nix` as `sops.secrets.<name> = {};`.
3. If a service needs it as an environment variable, add it to a `sops.templates.*.content` block and wire that
   template into `systemd.services.<name>.serviceConfig.EnvironmentFile`.

The encrypted secrets file is tracked in Git and decrypted on the target through `sops-nix`.

## Install

Check the target disk in [disko/hetzner.nix](./disko/hetzner.nix), then run:

```bash
cd infrastructure/nix
STUDIO_DOMAIN=your-domain.example \
  nix run github:nix-community/nixos-anywhere -- \
  --flake "path:$(realpath ../..)?dir=infrastructure/nix#studio-install" \
  --target-host root@YOUR_SERVER_IP
```

For IP-only testing, use the server IP as `STUDIO_DOMAIN`.
For a real domain install, set `STUDIO_DOMAIN` to that domain.

## VM

```bash
cd infrastructure/nix
nixos-rebuild build-vm --flake "path:$(realpath ../..)?dir=infrastructure/nix#studio-vm"
./result/bin/run-studio-vm
```

VM ports:

- `http://localhost:18080`
- `https://localhost:8443`
- `ssh demo@localhost -p 2222`
- `localhost:15432`

## Hosted rules

Hosted rules are off by default, including on `studio-prod`. Before enabling
`services.digitable-rules.enable`, run the required integration test from the
repository root on an x86-64 Linux builder with KVM and initialized submodules:

```bash
nix build -L --no-link "git+file://$PWD?dir=infrastructure/nix&submodules=1#rules-sandbox"
```

`#rules-boundary` exercises the launch slots with test service identities,
without building the web apps. `#rules-sandbox` also builds the deployed
services, checks PostgreSQL peer mappings and private endpoints, and runs
the seeded game and projection scenarios. The ordinary 2 GiB development
VM is too small. The integration VM uses four CPUs and 6 GiB; size the host
from measured baseline service load and repeat the probes and latency checks
before enabling publication. Missing or failing checks block rollout.
Run `devenv shell -- bash e2e/rules-browser.sh` separately for the
[two-browser invitation and republish checks](../../e2e/rules-publication.md).

### Migrating Western invitations

1. Rehearse on an isolated copy of PostgreSQL and the private bucket with
   the release build and broker. Apply migration `0007_rules_publications`
   and start the app with `RULES_BACKFILL=rehearse`. This runs the actual
   image, build and preflight jobs, writing temporary objects but leaving
   invitations untouched. A failed startup blocks cutover.
2. After verification, drain active in-memory rooms, stop public traffic
   and back up the database, bucket and private token. Start one app with
   the rules module enabled and `RULES_BACKFILL=apply`. Each invitation
   keeps its existing code, membership and password. A committed conversion
   clears the legacy rules field; restarting skips those rows.
3. Check `SELECT count(*) FROM private_room WHERE invite_code IS NOT NULL
   AND rules IS NOT NULL;` returns zero. Remove `RULES_BACKFILL`, restart
   the services and verify both Western invitation types before reopening
   traffic. Disabling hosted rules blocks these invitations until re-enabled.

### Operation

The app and game server get separate sockets under `/run/digitable-rules`.
The broker verifies the current systemd user, then reserves a publication
slot or one of two play slots. The `rules` slice is capped at two CPUs and
1792 MiB including the broker, launchers and tmpfs. The supervisor uses
delegated cgroup v2 controllers; `runsc --ignore-cgroups` keeps ownership
of these limits and teardown in the supervisor. There is no alternate runtime.
Check readiness and resource counters with `journalctl -u 'rules-*'`.

The private HTTP credential is generated once at
`/var/lib/digitable-private/token` and delivered with `LoadCredential` only
to app, sync and game. Preserve this root-only file with database backups:
it also keys the publication idempotency fingerprints. The runner and
builder IDs are lowercase SHA-256 digests of the respective Nix output
path strings. Changing either pin requires verifying existing publications.

To stop hosted execution immediately, stop the listeners and all active
jobs, then redeploy with the module disabled:

```bash
systemctl stop rules-{publish,play,publish0,play0,play1}.socket
systemctl stop rules-broker.service rules-{publish0,play0,play1}.service
```

For local database administration use `sudo -u postgres psql app`. Only
the named studio services and the migration unit can connect as `app`.

## Deploy

`studio-prod` is fixed to `digitable.ink`. Nix builds the engine from the pinned
submodule on the build machine.
From the repository root, build and deploy with:

```bash
git submodule update --init
cd infrastructure/nix
nix build "git+file://$(realpath ../..)?dir=infrastructure/nix&submodules=1#studio"
nix -L run github:serokell/deploy-rs -- \
  "git+file://$(realpath ../..)?dir=infrastructure/nix&submodules=1#studio"
```
