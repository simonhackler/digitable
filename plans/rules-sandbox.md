# Hosted rules sandbox

**Proposal · based on `3317b83`** — Verify isolation before accepting project
source in the playtest API. The first milestone is a production-equivalent
NixOS test that builds and plays Crazy Eights through the sandbox, rejects
hostile fixtures and proves another match stays usable. Immutable publication,
invited multiplayer and durable recovery follow in that order.

The designer decides what the game does and intentionally reveals. A game can
say who holds an ace in a status message. Digitable cannot guarantee fairness
or secrecy against that author. It must prevent the same game from executing
code on a player's device, reading credentials or another match, changing seat
ownership, bypassing resource limits or corrupting the room.

## Trust boundary

```text
App (publication)   ── bounded source snapshot ──► isolated build
                    ◄── opaque bundle bytes ─────┘
Trusted storage     ◄── immutable publication: bundle + setup + art + versions
Game server         ── pinned bundle + one call ► isolated execution
                    ◄── untrusted JSON result ───┘
                    validate → prepare all seats → commit one revision
Player              ◄── filtered Colyseus StateView + approved artwork
                    ── { revision, id } ────────► authenticated room
```

Both job types go through a private broker. Neither the app nor the game
server imports, evaluates, type-checks or bundles uploaded code. Module
initialization, setup checks, `initialize`, `move`, enumeration, `playerView`
and `restore` all run inside isolation. The browser editor's local worker is
for the author's own work; invited players never load it to run a project.

Keep the [shared runtime](../packages/rules-runtime/src/index.ts) and native
`TableGame`. `checkpoint.state.G.table` is the only physical state. A worker
proposes a complete `Execution`; there is no adapter or second table to
reconcile. The host owns the accepted checkpoint, seed, publication, revision,
roster, offers, aliases, views and artwork. A rules worker gets seat numbers,
never user IDs, sessions, tickets, storage credentials or art bytes.

## Sandbox implementation

Steps 1–5 use fixtures. No public upload or room switch can enable custom
rules until the publication and multiplayer gates also pass.

### 1. Define the wire contract and trusted validator

Add `packages/rules-protocol` with versioned data schemas, limits and fixtures.
Use type-only runtime imports on the trusted side. Keep the synchronous runtime
inside the worker and put the asynchronous transport outside it. Neither
TypeScript types nor the runtime's JSON round trip validate hostile bytes.

- Host → broker: protocol version, fresh request ID, operation, opaque job
  scope, approved profile and input. For execution bind the request to the
  match generation, publication digest and expected base revision. Correlate
  replies with the outstanding call on the authenticated channel. Never use a
  worker-supplied ID to select a room, seat or artifact.
- Broker ↔ runner: one length-prefixed UTF-8 JSON frame each way on stdin/stdout.
  Supply the verified bundle as a fixed read-only file. Close stdin; require
  one complete frame, EOF and clean exit. Reject extra bytes, truncation,
  invalid UTF-8, duplicate keys and unknown envelope fields. Bound bytes before
  buffering, nesting and tokens during parsing, and work before traversal.
  Enforce limits independently on the game server. Cap and discard stderr.

| Call         | Runtime input                                                      | Accept only                                                       |
| ------------ | ------------------------------------------------------------------ | ----------------------------------------------------------------- |
| `initialize` | Compiled table, locked player count, fresh host seed               | `Execution` at revision 0                                         |
| `move`       | Last checkpoint and `{ revision, seat, action }` from a host offer | `null` for rejection or `Execution` at exactly `revision + 1`     |
| `restore`    | Last checkpoint                                                    | Equal checkpoint at the same revision and valid seat descriptions |

`restore` never advances state. Compare restored policies and actions with
the last accepted ones and reject divergence. A fresh process can execute
`move` directly from its input; it need not replay or initialize first. Use
the engine random plugin and require all game state in the checkpoint. Test
reproducibility, but do not assume arbitrary JavaScript is deterministic.

**Validate against host facts before projection:**

1. Check checkpoint version, game name, safe revision, player count, exact
   seat keys, turn/phase/stage and seat references, and the pinned engine's
   plugin and RNG shapes. Elimination may shorten `playOrder` but cannot remove
   a seat. Keep custom `G` data private and bounded. Reject non-finite numbers,
   unsafe record keys and out-of-range schema values.
2. Walk **all** `G.table` nodes iteratively. Check matching keys and IDs,
   root, bindings, children, capabilities, geometry, capacity, hand owners and
   approved card definitions. Reject cycles, missing references, duplicate
   parentage and nested private hands. Allow detached spent cards (Crazy
   Eights) and new instances of published definitions (Western Cards). Only
   project reachable nodes. Never accept worker artwork or a change of
   definition under a retained alias.
3. Validate every [seat policy](../packages/rules-runtime/src/contract.ts),
   including text and reveal/hide references. Accept only supported button,
   `select` and `play` shapes. Resolve references against that seat's projected
   cards and targets. Ensure the checkpoint plus the largest offered action
   fits the next request. Never pass arbitrary arguments to the client. Limit
   choices, strings, geometry, encoded bytes and asset expansion across all
   seats, including on initial join and reconnect.

**Exit:** Round-trip real seeded executions. Fuzz framing and schema limits;
include disconnected cycles, forged seat counts, oversized fan-out and a valid
first seat followed by an invalid last seat. Fail with bounded work and no
writes to live state.

### 2. Make projection transactional

Refactor [register and submit](../packages/game-server/src/sync/runtime.ts)
and [presentation](../packages/game-server/src/sync/presentation.ts) before
connecting the broker. Today `project()` mutates schema objects and alias maps
before all actions are checked. Returning `false` afterwards is too late.

1. Capture the committed revision, authenticated session, seat and room
   generation. Resolve exactly `{ revision, id }` in that seat's offer map.
   Allow one operation per match; reject concurrent requests as busy.
2. Await execution. Validate the candidate and prepare a detached projection
   with copied alias, pile and cover maps, artwork references, all seat
   memberships, animation hints and fresh opaque offers. Check encoding budgets
   before touching the live schema. Share this preparation with local play.
3. Recheck generation, revision, roster and session ownership after the await.
   Discard late results after cancellation, replacement or disposal. Apply the
   prepared diff synchronously to stable schema instances, install checkpoint,
   maps and views, then broadcast once. No game callbacks, validation, I/O or
   awaits during apply. If apply itself throws, suppress automatic patches,
   discard the damaged projection and rebuild from the last committed snapshot
   before resync; close the room if rebuild fails.

**Exit:** Inject rejection, malformed last-seat output, failure during apply
and session replacement during a move. Compare checkpoint, aliases, offers,
filtered bytes and the next valid patch to a control match with fixed test IDs.
No intermediate patch may escape via Colyseus's scheduled broadcast. Retain
the [timeline and browser privacy checks](rules-based-play-alpha.md#verification-notes).

### 3. Deploy the execution boundary

Proposed target: a **dedicated NixOS execution machine**, separate from
`studio-prod`. Add a VM test target and production module under
`infrastructure/nix` using the same pinned [gVisor `runsc` with
`systrap`](https://gvisor.dev/docs/architecture_guide/platforms/), rootfs,
broker and resource policy. Verify on the actual VM class before rollout.

- Expose a private mTLS broker endpoint. Authorize the app
  for builds and publication preflight, the game server for execution. No public
  listener or general shell/container API. Deny outbound access to production
  services, metadata and the internet. Push bounded inputs from trusted
  services; the machine needs no DB or bucket keys.
- Run the broker unprivileged. Give a narrow local launcher fixed job profiles
  and generated directories, never caller-provided commands, mount paths,
  environment, flags or OCI configuration. Keep broker credentials outside
  jobs. No shared writable caches or host sockets.
- Start a fresh gVisor sandbox for each build and each match operation. No
  worker reuse, even within a match: EOF is verifiable and module globals and
  background work die with the call. Measure cold latency before considering
  a warm per-match worker. Delete job inputs and outputs on teardown.
- Non-root job, no capabilities, no new privileges, no external network,
  minimal read-only filesystem, bounded private scratch only where required.
  Set `runsc` networking to `none`; enforce egress denial on the host too.
  Keep gVisor's host syscall filtering enabled. Run pinned Deno with no
  prompts, project config, remote resolution or permission grants for files,
  environment, networking, subprocesses, FFI or system access. Load only the
  staged self-contained module. Treat the entire process, including its
  protocol writer, as hostile even with these settings.
- Enforce cgroup v2 limits **outside** the sandbox, including `runsc` helpers.
  A supervisor owns the wall clock, drains bounded pipes, kills the entire
  job on timeout, overflow, cancellation or disconnect and reaps leftovers on
  startup. Fail readiness on missing isolation, accounting or failed cleanup.
  Never fall back to direct Deno, Bun, a JS worker or another container runtime.

Initial **test budgets**, to calibrate on the target machine before release:

| Scope      | Hard ceilings                                                                                                                   |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Execution  | 256 MiB, 0.25 CPU, 64 tasks, no swap; 5 s initialize/restore, 1 s move including startup                                        |
| Build      | 1 GiB, 1 CPU, 128 tasks, 30 s, 64 MiB scratch; 128 files, 2 MiB source, 4 MiB bundle                                            |
| Protocol   | 2 MiB per execution frame, 8 KiB stderr per job, depth 64, 100,000 JSON tokens                                                  |
| Projection | 20 seats, 4,096 nodes, 256 offers per seat, 1,024 bytes per displayed string, 8 MiB encoded per seat, 32 MiB total per revision |

Reserve capacity for the OS, broker and execution before admitting builds.
Compute finite job slots from measured peak memory, CPU and task budgets.
Limit concurrent jobs, request rate and queued bytes per publisher and
globally; reject excess work before spawning. Charge failed attempts too.
Cap file descriptors, scratch inodes and artifact retention. Stop admission
on resource pressure. Record counts, latency, peak usage and failure codes,
never raw worker logs, source, checkpoints, action arguments or private views.

**Exit:** On the NixOS VM run denial probes inside real jobs, including a
fixture independent of Deno permissions. Verify no access to host canaries,
peer files, broker socket, external services or credentials. Force CPU, memory,
task, disk and output exhaustion, kill the broker and disable `runsc`. Prove
cleanup, bounded rejection and successful progress for a second match under
load. An unavailable boundary must produce an unavailable service.

### 4. Build immutable artifacts in isolation

Accept an authenticated, size-limited map of regular source files rooted at
`game.ts`. Count actual decoded bytes. Reject absolute paths, traversal,
ambiguous normalization, duplicates, links and archives. Generate setup
bindings from the same frozen inputs as the table. Use a fixed offline
toolchain in a separate build job, with no user config, plugins, installs,
lifecycle scripts or native add-ons.

Resolve the complete import graph against the snapshot and pinned dependencies
only. Start with relative modules, `boardgame.io/core`, `@svg-table/table`,
`@svg-table/table/setup` and the type declarations used by the two games.
Reject unresolved, dynamic, URL, arbitrary package and builtin imports.
Bundle a fixed entry calling `createRuntime(game)` with the engine and game
into one module. Import restrictions are build policy; isolation must hold
even for arbitrary emitted bytes.

The trusted caller hashes the returned bytes and records a versioned manifest
binding source, setup/data, art, bundle, toolchain, engine, runtime, runner,
protocol and checkpoint versions. Use content digests for artifacts and a
canonical manifest digest for publication identity. `checkpoint.game` is only
a name. Verify identity before every run; reject missing, revoked or mismatched
profiles rather than silently upgrading. Never give jobs storage write access.

**Exit:** Build both reference games offline. Reject a disallowed transitive
import and an over-budget build. Detect changed bytes, a different bundle
with the same game name and a mismatched runner before execution.

### 5. Prove the complete sandbox

Extend [the restart scenario](../e2e/rules-runtime.ts) through the real broker,
isolated builder, runner, validator and staged projection. Compare every
checkpoint, policy and action with the seeded reference, including restore
at revision 50 and the reshuffle. Compare per-seat decoded snapshots and
patches, accounting for host-generated opaque IDs. Exercise Western Cards
private inspection, copies, hand transfer and elimination too.

Run hostile fixtures at import, setup, enumeration, `playerView`, move and
restore. Include hangs, crashes, malformed/trailing output, forged revisions,
cross-match replies and cancellation. Verify zero committed changes on failure,
then verify the original offer still works after a transient fault. Record
cold p50/p95/p99, peak resource use and saturation behavior. Require the VM
suite in CI on a capable runner and repeat the isolation checks on the target
host. A skipped suite or exceeded budget blocks release.

## From verified sandbox to hosted play

### 6. Publish an immutable revision

- Replace the [registry-bound publication](../packages/app/src/lib/playtests/rules-publication.ts)
  and [rules-only `game.json` upload](../packages/app/src/routes/api/playtests/+server.ts)
  with a private snapshot upload. Bound the request before `request.json()`.
  Validate project readiness, player limits, table, spreadsheet and generated
  bindings together. Run setup preflight in isolation for each supported player
  count. Never call project validators in the app.
- The current WebP prefix check is insufficient. In a separate bounded job,
  fully decode static images to dimension-checked pixels. Cap total decoded
  pixels and re-encode from those pixels with a fixed encoder, stripping
  metadata. Only host-generated assets enter the art manifest. Reject malformed,
  animated or oversized input. Keep source, bundles, private faces and raw
  uploads out of invitation downloads and public caches.
- Write and verify immutable objects first. Atomically bind the ready manifest,
  invitation and player limits in storage; garbage-collect abandoned uploads.
  Pin matches and feedback to that publication. Republish creates a new
  invitation; never resolve an existing one through “latest”.

**Exit:** Two revisions with identical game names resolve to different pinned
bundles. A failed build, image conversion or storage write creates no usable
invitation. An invited player cannot fetch source, the bundle or private art.

### 7. Cut over multiplayer

Replace the [room's synchronous start and submit](../packages/game-server/src/rooms/private-command-room.ts)
with the serialized host from step 2. Use pinned limits, lock the ready roster
and keep the lobby unstarted until initialization and all views succeed.
Install views before any playing snapshot. Reconnect from committed state;
never expose an unfiltered view while waiting. Return bounded rejection or
unavailable codes, never a worker exception. Rate-limit retries and quarantine
repeatedly failing artifacts. Provide an operator kill switch that stops jobs
and leaves committed revisions intact.

Backfill Western Draft and Western Cards invitations with verified artifacts
and their original setup and art. Rehearse on existing rows, drain active
in-memory rooms and block cutover if an invitation cannot be mapped. Delete
the hosted [registry](../packages/game-server/src/rules/index.mts), [setup
dispatch](../packages/game-server/src/rules/setups.mts) and `gameId` routing
in the cutover. Use one hosted execution path. Rollback disables hosted
execution rather than running project code in-process.

Player UI consumes only fixed schema fields, plain text, opaque choices and
host-approved raster art. No project HTML, SVG, CSS, script, navigation or
asset URLs. Test malicious labels, layout and artwork in real browsers with
network observation, including reconnect. Inspect raw patches for unintended
faces, identifiers, private arguments and shuffled order.

**Product gate:** Modify Crazy Eights, publish without registration or a
server deployment, and play through an invitation in two browsers. Republish
a visible rule change. The old invitation and active match retain the first
rule; a new invitation uses the second. Verify both Western invitations and
freeform play. Enable hosted projects only after all preceding gates pass.

### 8. Persist active matches

Until this step the game server holds the authoritative revision in memory.
A sandbox restart is recoverable; loss of the game server is not. Persist the
private checkpoint (including RNG), publication identity, seats, revision and
accepted seat descriptions with a conditional write on the previous revision
before broadcast. Fence competing room owners. On restart verify the pinned
manifest, restore, compare descriptions, rebuild filtered views and issue
fresh offers. Reject stale offers and test a crash between write and broadcast.

## Decisions before provisioning

- Confirm a separate execution machine and a CI runner capable of exercising
  the production isolation profile. Size them from concurrent match and build
  targets, not the number of open invitations.
- Agree on the move latency target and concurrent pilot load. Measure one-shot
  execution first. If it misses the target, revisit worker lifetime explicitly
  and repeat the isolation and recovery gates before changing it.
