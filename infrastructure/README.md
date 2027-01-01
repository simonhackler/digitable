# Digitable production

One NixOS machine (`studio`, x86_64 Hetzner Cloud, UEFI). Use devenv 2.4 from
**this directory**. Its NixOS and Bun pins are independent of the development shell.

```sh
git submodule update --init --recursive  # from the repository root
cd infrastructure
devenv machines info
devenv build machines.studio             # local build, no SSH
devenv build outputs.test                # disposable NixOS VM (requires KVM)
```

The VM uses generated credentials and a local Restic repository. It checks
HTTPS, shared login, game matchmaking and WebSockets, and restores a backup
after four runs to verify retention and database recovery.

The build uses Git-tracked sources including both submodules. Stage new files
before building. If a lockfile or package manifest changes, update the two
fixed-output hashes in `package.nix` from Nix's `got:` output after verifying
the dependency changes. Bun must match the root `packageManager`.

## First install only

1. Verify the SSH target in `devenv.nix`, the root public key, UEFI boot and
   **the disk ID** in `machine.nix` against `ls -l /dev/disk/by-id/` on the target.
   Point `digitable.ink` and `www.digitable.ink` at it. Verify and pin the SSH
   host key in `known_hosts` before starting. The installer will also need a
   verified host key; this key is retained on the installed machine.
2. The installer copies the **untracked**, mode 0600 `studio.age` to
   `/var/lib/sops-nix/key`. Save it securely outside the checkout before
   deleting a worktree. If the file is unavailable, create it with
   `age-keygen -pq=false -o studio.age`, replace the studio recipient in
   `.sops.yaml` with its public key, and run `sops updatekeys secrets.yaml`
   using the desktop recovery identity. Keep the desktop identity and Restic
   password recoverable independently of this server.
3. Keep the existing private `digitable` bucket for playtests and feedback.
   Create a **separate private** `digitable-backups` bucket in `eu-central-003`
   (adjust `backups.nix` if the name is taken). Give Restic its own bucket-scoped
   application key with list/read/write/delete permissions. Set **only the backup
   bucket** to [keep only the last version of each file](https://restic.readthedocs.io/en/stable/030_preparing_a_new_repo.html#backblaze-b2).
   Otherwise hidden versions can keep costing money after pruning. Never expire
   current objects by age: old chunks can still belong to the latest snapshot.
4. Run `sops secrets.yaml`. Replace `backup-key-id` and `backup-application-key`
   with the new B2 credentials. Set `kit-form-id` for newsletter signups. Check
   the application bucket credentials and OAuth callbacks. Commit the encrypted
   changes. Verify the machine can decrypt without printing secrets:

   ```sh
   SOPS_AGE_KEY_FILE="$PWD/studio.age" sops decrypt secrets.yaml >/dev/null
   ```

**The install repartitions and formats the disk without a prompt.** Run it in
two steps so you can verify the installer SSH key in the Hetzner console and
update `known_hosts` before transferring the age identity:

```sh
devenv machines install studio --phases kexec
# Verify installer SSH key during the reconnect, then check boot mode and disk ID again.
devenv machines install studio --phases disko,install,reboot
```

It starts PostgreSQL and Automerge empty. Existing B2 objects are not
deleted; an empty PostgreSQL database has no matching user or room records.
Use `deploy` for all subsequent updates.

## Updates

```sh
devenv machines check studio
devenv machines deploy studio
devenv machines status studio
# If needed:
devenv machines rollback studio
```

Activation checks systemd, the database-backed sync listener and the HTTPS routes.
System rollback does not undo migrations. Run a backup before incompatible migrations.
Caddy serves Studio at `/`, App at `/app`, authenticated sync at `/app/sync` and
Colyseus at `/game`. Only SSH and HTTP(S) are public.

## Backups and recovery

At 03:00 Europe/Berlin, Restic saves a PostgreSQL dump, an online SQLite backup
and its signing key in one encrypted snapshot. It keeps **the last three**, prunes
unused data and checks repository metadata. The two databases are snapshotted
sequentially. Playtest files and feedback live in B2, outside this backup.
At $6.95/TB-month, 10 GB of billable storage is about $0.07/month. The first
10 GB are free across the whole B2 account. Check actual usage with
`restic-digitable stats --mode raw-data` and the B2 console.

Run on the host as root immediately after install and after changing credentials:

```sh
systemctl start restic-backups-digitable
restic-digitable snapshots
journalctl -u restic-backups-digitable -n 40
```

Failures appear in `systemctl --failed`, the journal and logged-in users' terminals.
For a restore, select a snapshot ID and use a private directory on a fresh machine:

```sh
set -eu
restore=$(mktemp -d)
restic-digitable restore SNAPSHOT_ID --target "$restore"
data="$restore/var/cache/digitable-snapshot"
pg_restore --list "$data/digitable.dump" >/dev/null
sqlite3 "$data/repo.sqlite" 'PRAGMA integrity_check;'  # expect ok
```

To replace the local data, stop writes and restore **both** databases from that
snapshot. The following assumes a freshly provisioned host with the NixOS roles
already created. The sync service's dynamic UID is assigned on startup.

```sh
systemctl stop restic-backups-digitable.timer expire-game-tickets.timer
systemctl stop studio app game-server sync-server db-migrate
runuser -u postgres -- dropdb digitable
runuser -u postgres -- createdb -O digitable digitable
runuser -u postgres -- pg_restore --exit-on-error -d digitable < "$data/digitable.dump"
sync=/var/lib/automerge-sync
rm -f "$sync/repo.sqlite-wal" "$sync/repo.sqlite-shm"
install -m 0600 "$data/repo.sqlite" "$sync/repo.sqlite"
install -m 0600 "$data/server.key" "$sync/server.key"
chown --reference="$sync/" "$sync/repo.sqlite" "$sync/server.key"
systemctl start studio app game-server sync-server
systemctl start restic-backups-digitable.timer expire-game-tickets.timer
```

Check login, open a synchronized project and verify a playtest before removing
the private restore directory.
