# Hosted rules sandbox

**Decision: run on the existing `studio-prod` machine.** Verify isolation
before enabling [Automerge checkpoint publication](rules-publication.md). The first milestone is a
production-equivalent NixOS test that builds and plays Crazy Eights, handles
simultaneous Western Cards submissions, rejects hostile fixtures and proves
another match stays usable. Immutable publication, invited multiplayer and
durable recovery follow in that order.

The designer decides what the game does and intentionally reveals. A game can
say who holds an ace in a status message. Digitable cannot guarantee fairness
or secrecy against that author. It must prevent the same game from executing
code on a player's device, reading credentials or another match, changing seat
ownership, bypassing resource limits or corrupting the room.

## One room, one rules engine

Freeform and rules-based play use the same [Colyseus room](../packages/game-server/src/rooms/private-command-room.ts),
authentication, lobby, roster, reconnection, table schema and
[PlaySurface](../packages/app/src/lib/play/PlaySurface.svelte). The difference
is who changes the table:

```text
Freeform commands → applyFreeform → TableState ───────────────────┐
Rules offers → isolated boardgame.io → G.table + seat policies ──┤
                                                                 ▼
                              projectTable → filtered StateViews → PlaySurface
```

- **boardgame.io** owns move eligibility, enumeration and state transitions.
  The game defines who acts simultaneously and how choices resolve.
- **[rules-runtime](../packages/rules-runtime/src/index.ts)** wraps the same
  engine for local and hosted play. It handles `TableGame`, checkpoints and
  seat descriptions. The sandbox changes where this code runs.
- **Colyseus** owns sessions, offer IDs, submission order and delivery through
  the [shared table projection](../packages/game-server/src/sync/project-table.ts).

## Trust boundary

```text
App (publication)   ── pinned checkpoint inputs ► isolated build
                    ◄── opaque bundle bytes ─────┘
Designer browser    ── staged WebP via app ─────► isolated decode → fixed encoder
Trusted storage     ◄── immutable publication: bundle + setup + art + versions
Game server         ── pinned bundle + one call ► isolated execution
                    ◄── untrusted JSON result ───┘
                    validate → prepare all seats → commit one revision
Player              ◄── filtered Colyseus StateView + approved artwork
                    ── { revision, id } ────────► authenticated room
```

Publication and play jobs go through a local broker over separate Unix sockets. See
[submission protocol v1](rules-submissions.md) for wire formats, artifact
delivery, retries and a complete move example. Neither the app nor the game
server imports, evaluates, type-checks or bundles uploaded code. Module
initialization, setup checks, `initialize`, `move`, enumeration, `playerView`
and `restore` all run inside isolation. The browser editor's local worker is
for the author's own work; invited players never load it to run a project.

`checkpoint.state.G.table` is the only physical state in rules play. A worker
proposes a complete `Execution`. The host owns the accepted checkpoint, seed,
publication, revision, roster, offers, aliases, views and artwork. A rules
worker gets seat numbers, never user IDs, sessions, tickets, storage
credentials or art bytes.

## Sandbox implementation

Steps 1–5 use fixtures. No public upload or room switch can enable custom
rules until the publication and multiplayer gates also pass.

### 1. Define the execution contract

#### Implementation checkpoint 1: simultaneous moves in the headless runtime

Two players choose `look` at revision 17. Alice advances the game to 18.
Bob's original choice must still work against checkpoint 18 and produce 19.
Today [`move`](../packages/rules-runtime/src/index.ts) rejects Bob before
checking whether the game allows it.

1. **boardgame.io:** Share [Master's](../boardgame.io/src/master/master.ts)
   `ignoreStaleStateID` check through [core](../boardgame.io/packages/core.ts).
   Read the flag from the current move definition, never the submission.
2. **Digitable:** Pin the updated engine. During [inspection](../packages/rules-runtime/src/engine.ts),
   include the opt-in with each private action. Keep `initialize`, `move`
   and `restore` synchronous. Reject invalid or future revisions. An older
   choice needs both the opt-in and a match in the seat's current legal
   actions. Compare arguments structurally and dispatch the current action.
   Opt in only `look` and `hide` in [Western Cards](../projects/western-cards/game.ts)
   and [Western Draft](../packages/game-server/src/rules/draft.mts).

**Exit:** Reproduce Bob's rejection in the [Bun/Deno scenario](../e2e/rules-runtime.ts)
first. Capture both `look` choices before executing either. Run the second
in fresh Deno with only the latest checkpoint and the original submission.
Repeat for `hide` and reverse seat order. Match uninterrupted Bun play:
private faces stay private, public bombs stay visible and inspection ends
once. Verify `restore` preserves the result, strict stale moves and withdrawn
choices fail without mutation, and Crazy Eights still passes its restart
and reshuffle checks. Use the [existing runtime tasks](#5-prove-the-complete-sandbox).

#### Wire format and trusted validation

Add `packages/rules-protocol` with versioned data schemas, limits and fixtures.
Use type-only runtime imports on the trusted side. Keep the synchronous runtime
inside the worker and put the asynchronous transport outside it. Neither
TypeScript types nor the runtime's JSON round trip validate hostile bytes.

- Host → broker: one request per connection. The socket and operation select
  the job profile. Bind the outstanding call in the game server to the match
  generation, publication digest and expected base revision. Never use a
  worker-supplied ID to select a room, seat or artifact.
- Broker ↔ runner: one length-prefixed UTF-8 JSON frame each way on stdin/stdout.
  Supply the verified bundle as a fixed read-only file. Close stdin; require
  one complete frame, EOF and clean exit. Reject extra bytes, truncation,
  invalid UTF-8, duplicate keys and unknown envelope fields. Bound bytes before
  buffering, nesting and tokens during parsing, and work before traversal.
  Enforce limits independently on the game server. Cap and discard stderr.

| Call         | Runtime input                                                                 | Accept only                                                            |
| ------------ | ----------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| `initialize` | Compiled table, locked player count, fresh host seed                          | `Execution` at revision 0                                              |
| `move`       | Latest checkpoint and original `{ revision, seat, action }` from a host offer | `null` or `Execution` at exactly the input checkpoint's `_stateID + 1` |
| `restore`    | Last checkpoint                                                               | Equal checkpoint at the same revision and valid seat descriptions      |

The submitted revision can predate the execution base for a
[simultaneous move](rules-submissions.md#simultaneous-submissions). Only
the base determines the next revision. `restore` never advances state.
Compare the checkpoint, policies and actions with the last accepted values.
Use bounded structural JSON equality for restore and action matching: exact
keys and values, ignoring object key order, preserving array order and
distinguishing missing fields from `null`. Keep the original checkpoint on
successful restore; reject divergence. A fresh process can execute
`move` directly from its input; it need not replay or initialize first. Use
the engine random plugin and require all game state in the checkpoint. Test
reproducibility, but do not assume arbitrary JavaScript is deterministic.

**Validate against host facts before projection.** Check representation,
ownership and budgets; never replay gameplay or run project callbacks to
decide whether the author chose the correct next state.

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

1. Accept [simultaneous submissions](rules-submissions.md#simultaneous-submissions)
   into a bounded FIFO per match. Resolve the authenticated seat's offer at
   admission. At the front of the queue, recheck ownership and offer validity,
   then bind the call to the latest committed checkpoint and its revision.
   Serialize execution **through commit**; another seat submitting is never
   a reason to return `busy`.
2. Await execution. Validate the candidate and prepare a detached projection
   with copied alias, pile and cover maps, artwork references, all seat
   memberships, animation hints and the next offer map. Check encoding budgets
   before touching the live schema. Share this preparation with local play.
3. Recheck generation, revision, roster and session ownership after the await.
   Discard late results after cancellation, replacement or disposal. Apply the
   prepared diff synchronously to stable schema instances, install checkpoint,
   maps and views, then broadcast once and acknowledge the submitting session.
   No game callbacks, validation, I/O or awaits during apply. If apply
   itself throws, suppress automatic patches,
   discard the damaged projection and rebuild from the last committed snapshot
   before resync; close the room if rebuild fails.

**Exit:** Inject rejection, malformed last-seat output, failure during apply
and session replacement during a move. Compare checkpoint, aliases, offers,
filtered bytes and the next valid patch to a control match with fixed test IDs.
No intermediate patch may escape via Colyseus's scheduled broadcast. Retain
the [timeline byte checks](../packages/game-server/test/timeline_test.ts)
and [two-browser privacy checks](../e2e/play.test.ts), including reconnect,
private inspection, Peek, Switch and the original draft. Verify that a failed
move releases the queue and that another seat's patch cannot clear pending.

### 3. Isolate jobs on the production machine

Add a NixOS module alongside [the existing services](../infrastructure/nix/hosts/studio.nix)
and import it in `studio-prod` and the integration VM. Pin [gVisor `runsc`
with `systrap`](https://gvisor.dev/docs/architecture_guide/platforms/), the
minimal root filesystems and broker in the flake. No nested VM or extra
machine is required. The host kernel, gVisor and local supervisor are trusted;
a host compromise would also affect the app and DB. Protect local services
and bound **aggregate** contention before running any uploaded code.

```text
studio-prod
  system.slice     Caddy, PostgreSQL, app, game-server, studio, sync-server
  rules.slice      rules-broker.service (Unix sockets only)
    rules-publish.slice   bounded build, image and preflight jobs
    rules-play.slice      reserved initialize, move and restore jobs
```

- Define separate systemd units. Do **not** use `mkNodeService` for sandbox
  infrastructure: it injects `DATABASE_URL` and auth configuration. Start with
  an empty environment and no sops files. Give only the app and game server
  access to their respective [submission sockets](rules-submissions.md#local-transport).
  No Caddy route, TCP listener, metadata or outbound service access.
- Replace PostgreSQL's `local all all trust` with peer authentication and
  explicit service-to-role mappings. Test migrations, application services and
  administration. Deny broker and job identities even if the socket becomes
  reachable. Hide `/run/postgresql`, sops files, application data, host `/proc`,
  other jobs and unrelated Nix store paths from jobs. Network isolation alone
  does not hide filesystem sockets.
- Run the broker unprivileged. Use a fixed set of systemd socket-activated
  launch slots, each with a separate service identity, private scratch and
  one rootless launcher at a time. Only the broker can connect to these
  internal sockets; it needs no system manager API. Occupy the slot through
  teardown. Never take commands, mount paths, environment, flags or
  OCI configuration from submissions. Pass only prepared job I/O to `runsc`;
  close all other descriptors. No shared writable caches or host sockets.
- Start a fresh gVisor sandbox for each build, image decode and match operation. No
  worker reuse, even within a match: EOF is verifiable and module globals and
  background work die with the call. Measure cold latency before considering
  a warm per-match worker. Delete job inputs and outputs on teardown.
- Non-root job, no capabilities, no new privileges, no external network,
  minimal read-only filesystem, bounded private scratch only where required.
  Set `runsc --network=none --directfs=false`; isolate networking for the parent services
  with systemd as well.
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

**Test budgets**, to confirm on the target machine before release. At 0.25
CPU, a fresh gVisor/Deno process missed the one-second move deadline in the
integration VM. Keep one process per call and the deadline. Divide the same
two CPUs between two play slots (0.5 each), publication (0.75) and the
broker (0.25).

| Scope      | Hard ceilings                                                                                                                   |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Execution  | 256 MiB, 0.5 CPU, 64 tasks, no swap; 5 s initialize/restore, 1 s move including startup                                         |
| Build      | 1 GiB, 0.75 CPU, 128 tasks, 30 s, 64 MiB scratch; 128 files, 2 MiB source, 4 MiB bundle                                         |
| Image      | 256 MiB, 0.5 CPU, 64 tasks, 5 s; cap decoded pixels before allocation                                                           |
| Protocol   | 2 MiB per execution frame, 8 KiB stderr per job, depth 64, 100,000 JSON tokens                                                  |
| Projection | 20 seats, 4,096 nodes, 256 offers per seat, 1,024 bytes per displayed string, 8 MiB encoded per seat, 32 MiB total per revision |

Measure the app, game server, Postgres, sync, Caddy and OS under peak load.
Reserve that capacity plus headroom first. Set `MemoryHigh`, `MemoryMax`,
`MemorySwapMax=0`, `CPUQuota`, `TasksMax` and I/O limits on `rules.slice`;
enforce smaller child budgets so publishing cannot consume play capacity.
Include broker buffers and tmpfs in the budget. Start with one publication
slot and two play slots **only if** they fit. At the proposed ceilings those
jobs alone need 1.5 GiB and 1.75 CPUs; the [2 GiB development VM](../infrastructure/nix/hosts/studio-vm.nix)
is not a sizing estimate. Configure a separate integration VM profile. Refuse
an undersized configuration rather than borrowing from production services.
Limit concurrent jobs, request rate and queued bytes per publisher and
globally; reject excess work before spawning. Charge failed attempts too.
Cap file descriptors, scratch inodes and artifact retention. Stop admission
on resource pressure. Record counts, latency, peak usage and failure codes,
never raw worker logs, source, checkpoints, action arguments or private views.

**Exit:** On the NixOS VM run denial probes inside real jobs, including a
fixture independent of Deno permissions. Verify no access to host canaries,
peer files, broker socket, external services or credentials. Force CPU, memory,
task, disk and output exhaustion, kill the broker and disable `runsc`. Prove
cleanup, bounded rejection, continued login, DB and sync availability and
progress for a second match during a hostile build. A disabled boundary must
fail closed for rules while normal app and freeform traffic keep working.

### 4. Build immutable artifacts in isolation

Accept an authenticated, size-limited map of regular source files rooted at
`game.ts`. Count actual decoded bytes. Reject absolute paths, traversal,
ambiguous normalization, duplicates, links and archives. Generate setup
bindings from the same frozen inputs as the table. Use a fixed offline
toolchain in a separate build job, with no user config, plugins, installs,
lifecycle scripts or native add-ons.

Resolve the complete import graph against the pin and fixed dependencies
only. Start with `game.ts`, the generated setup module, supported exports of
`boardgame.io`, `boardgame.io/core`, `@svg-table/table`, `@svg-table/table/setup`
and the type declarations used by the two games. Additional authored modules
require [checkpoint and local loader support](rules-publication.md#3-build-once-verify-then-publish).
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

After `devenv shell -- bun run build:engine`, run the existing baseline with
`devenv tasks run --mode single test:rules-runtime` and
`devenv tasks run --mode single test:timeline`.
Extend [the restart scenario](../e2e/rules-runtime.ts) through the real broker,
isolated builder, runner, validator and staged projection. Compare every
checkpoint, policy and action with the seeded reference, including restore
at revision 50 and the reshuffle. Compare per-seat decoded snapshots and
patches, accounting for host-generated opaque IDs. Exercise Western Cards
private inspection, copies, hand transfer and elimination too.

Run the [simultaneous submission cases](rules-submissions.md#simultaneous-submissions)
through the broker in this milestone. Submit Western Cards `look` and `hide`
from multiple seats at the same revision for each step. Compare with the
local engine in the same execution order. Verify private views and a single
phase transition after the last `hide`. Measure queue wait separately from
execution time.

Run hostile fixtures at import, setup, enumeration, `playerView`, move and
restore. Include hangs, crashes, malformed/trailing output, forged revisions,
cross-match replies and cancellation. Verify zero committed changes on failure,
then verify the original offer still works after a transient fault. Record
cold p50/p95/p99, peak resource use and saturation behavior. Require the VM
suite in CI on a capable runner and repeat the isolation checks on the target
host. A skipped suite or exceeded budget blocks release.

## From verified sandbox to hosted play

### 6. Publish an immutable revision

Follow the [checkpoint publication plan](rules-publication.md) and
[designer submission flow](rules-submissions.md#designer-submission).

- Replace the [registry-bound publication](../packages/app/src/lib/playtests/rules-publication.ts)
  and [rules-only `game.json` upload](../packages/app/src/routes/api/playtests/+server.ts)
  with an authorized, pinned Automerge read. Bound the request before
  `request.json()` and cap the resolved inputs independently.
  Validate project readiness, player limits, table, spreadsheet and generated
  bindings together. Run setup preflight in isolation for each supported player
  count. Never call project validators in the app.
- The [designer's browser renders the artwork](rules-publication.md#artwork-is-rendered-in-the-designers-browser)
  from the captured snapshot. Bind [staged WebPs](rules-submissions.md#artwork-staging)
  to the publisher, pin and expected slots. Replace the WebP prefix check
  with bounded isolated decoding and a fixed encoder that accepts only the
  expected RGBA bytes. No templates, fonts or spreadsheet rows enter image
  jobs. Reject malformed, animated or oversized input. Only normalized assets
  enter the art manifest. Keep source, bundles, private faces and raw uploads
  out of invitation downloads and public caches.
- Write and verify immutable objects first. Atomically bind the ready manifest,
  invitation and player limits in storage; garbage-collect abandoned uploads.
  Pin matches and feedback to that publication. Republish creates a new
  invitation; never resolve an existing one through “latest”.

**Exit:** Two revisions with identical game names resolve to different pinned
bundles. A failed build, image conversion or storage write creates no usable
invitation. An invited player cannot fetch source, the bundle or private art.

### 7. Cut over multiplayer

Replace the [room's synchronous start and submit](../packages/game-server/src/rooms/private-command-room.ts)
with the queue and transactional projection from step 2 in the existing
Colyseus room. Use pinned limits, lock the ready roster and keep the lobby
unstarted until initialization and all views succeed.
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
rule; a new invitation uses the second. Verify simultaneous private inspection
in two browsers, both Western invitations and freeform play through the same
room and table UI. Enable hosted projects only after all preceding gates pass.

### 8. Persist active matches

Until this step the game server holds the authoritative revision in memory.
A sandbox restart is recoverable; loss of the game server is not. Persist the
private checkpoint (including RNG), publication identity, seats, revision and
accepted seat descriptions with a conditional write on the previous revision
before broadcast. Fence competing room owners. On restart verify the pinned
manifest, restore, compare descriptions, rebuild filtered views and issue
fresh offers. Reject stale offers and test a crash between write and broadcast.

## Measurements before rollout

- Run the production profile on a capable CI runner. Verify rootless `runsc`,
  delegated cgroup limits and job cleanup on the deployed kernel. Record
  actual CPU, RAM, disk and baseline service load on `studio-prod`.
- Measure one-shot execution at pilot concurrency against the 1 s move budget.
  If it misses, revisit worker lifetime explicitly and repeat the isolation
  and recovery gates before changing it.
