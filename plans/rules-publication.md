# Publish an Automerge checkpoint for sandboxed play

**Proposed · 2026-12-29 · Digitable**

**Goal:** A designer edits Crazy Eights, tests it locally, chooses **Create
Playtest → Rules-based** and shares a working invitation without registering a
game or deploying the server. Publishing another revision never changes an
existing invitation, even for sessions that start tomorrow.

Use **Automerge once at publication**, then run from verified, immutable
artifacts. Build and play on the existing `studio-prod` NixOS machine with
gVisor isolation from the first hosted job. The [sandbox plan](rules-sandbox.md)
defines enforcement and the [submission protocol](rules-submissions.md)
defines messages and limits. This plan connects both to project history.

## What the designer sees

1. Show rules readiness, player range and whether the working project differs
   from the last publication. If local play is running older rules, explicitly
   identify the working revision as the one being published.
2. On confirmation, reconcile pending edits, record or reuse a checkpoint on
   the selected branch, and show **Syncing → Preparing artwork → Building →
   Checking → Ready**. Render from that frozen snapshot while the designer
   continues editing. Keep the tab open through upload and submission; once
   the server accepts the job it can finish independently. If offline, keep
   the checkpoint locally and offer to retry that revision when connected.
3. Show a link only when ready. On failure, identify the affected rule or
   asset, e.g. “Draw a card refers to a missing stock pile.” Keep previous
   links usable. Never show raw worker output.
4. Link each playtest and its feedback back to the checkpoint. Authorized
   designers can inspect or fork that version. Publishing a change issues a
   new invitation; closing an old playtest prevents new sessions under it.

| Identity           | What it fixes                                                                 | What can change                               |
| ------------------ | ----------------------------------------------------------------------------- | --------------------------------------------- |
| Project checkpoint | Branch, root and exact revisions of linked authoring documents                | The working branch can advance                |
| Publication        | Verified inputs, compiled rules, engine, setup, card data, artwork and limits | Access can be revoked; the bytes never change |
| Playtest           | Invitation, publication ID, survey and feedback context                       | Access and lifecycle                          |
| Session            | One match under that invitation, with its own roster and seed                 | Accepted runtime checkpoint and revision      |

A [project checkpoint](../packages/app/src/lib/collaboration/model.ts)
selects **source**. A [runtime checkpoint](../packages/rules-runtime/src/index.ts)
holds **match state**, including `G.table`, `ctx` and plugin randomness. A
publication contains the starting setup, never a pre-dealt match.

## Local play today

**Code Flow → Play game** and **Local Test → Rules-based** use the project's
`game.ts`, setup, spreadsheet and artwork in an isolated editor worker.
**Preview** tests logic alone. Continue with **Resume game** to keep the
running revision, or restart to use edits. Leaving the project or reloading
ends the in-memory session. Pass and play hides the table until handoff, then
plays the incoming seat's missed, filtered patches without executing moves
again. These recordings are presentation data, not authoritative history.

Hosted play still uses registered Western Cards games until the
[multiplayer cutover](rules-sandbox.md#7-cut-over-multiplayer). Verify both
existing invitation types on the deployed stack before migration.

## One server, two paths

```text
Designer → authenticated Automerge sync → project repository
         → browser renders checkpoint → stage WebPs privately → artworkId
         → SvelteKit: publish(projectId, checkpointId, expectedDigest, artworkId)
                 │ authorized, pinned read from sync service
                 ├─ publish.sock → broker → normalize WebPs / build / preflight
                 └─ private artifacts + PostgreSQL transaction → invitation

Player   → shared Colyseus room → pinned publication + server-owned checkpoint
                 ├─ match queue → play.sock → isolated boardgame.io + game
                 └─ validate all seats → commit once → filtered StateViews
```

Freeform and rules-based invitations use the [same room and table](rules-sandbox.md#one-room-one-rules-engine),
from lobby and reconnect through `projectTable` and `PlaySurface`. Freeform
commands update `TableState` directly. Rules-based play runs the same
boardgame.io game as local play in isolation and projects `G.table` for
each seat. Publication pins that game's inputs and engine; it does not
create a separate multiplayer service.

The app and game server have separate Unix socket permissions. Only the broker
can request predefined launch profiles. Jobs get bounded input bytes, never
Automerge access, storage credentials, application secrets, user sessions or
host sockets. Keep the protocol independent of the local transport so the
broker can move later.

## 1. Pin and authorize the source

Reuse [v3 project registration and membership](../packages/app/src/routes/api/project-access/+server.ts).
The [sync server](../packages/sync-server/src/index.ts) already authenticates
project connections, limits sync to the project's document namespace and
revokes access. Cloud sync is opt-in. A local-only project needs to enable
it before publishing. Define who may publish among the project's owner and
editors; a playtest invitation grants play access only.

- Add a private, bounded checkpoint export operation to the sync service.
  Authorize the publisher against the enabled project and resolve its
  registered history URL. Check the branch and verify the 16-byte project
  prefix of the root and **each linked document before reading it**. A
  server-side read cannot rely on the WebSocket peer's sync policy. Do not
  mount live repo storage into the app or expose a general fetch endpoint.
- Reuse [checkpoint capture](../packages/app/src/lib/collaboration/project-history.ts).
  Pin the selected history entry, `rootUrl`, `rootHeads` and each member's
  ID, kind, normalized path, component ID, URL, heads and asset hash. Compare
  the member inventory to the root at those heads. Reject conflicts, duplicate
  paths, mismatched document types, missing references and unsupported schemas.
  A root revision alone cannot pin edits inside linked documents.
- Reuse [historical resolution](../packages/app/src/lib/collaboration/project-graph.ts)
  with `handle.view(heads)` and bounded concurrency. Confirm durable server
  availability of the selected revisions; a browser `repo.flush()` is not
  that acknowledgment. Wait with a deadline for missing changes. If sync
  is incomplete, report the missing input and retry the **same pin**. Never
  substitute the newest document. Reject a changed checkpoint descriptor.
- Save a canonical, server-verified copy of the pin and its digest separately
  from editable history. Use the same versioned canonical encoding in the
  editor and service: sort member IDs and head sets, include branch, root and
  member descriptors, exclude mutable display labels. Retain revisions and assets
  through compaction, branch deletion and backup/restore. Verify recovery
  before relying on repo retention alone; otherwise archive the pinned inputs
  privately before marking ready. Garbage-collect only unreferenced data.

Extract the environment-independent checkpoint, member schema, asset checks
and serialization from [collaboration](../packages/app/src/lib/collaboration/)
into `packages/project` for the editor and export service. Keep browser
storage, Svelte reactivity and network adapters outside it.

## 2. Materialize only the required data

The [designer request](rules-submissions.md#designer-submission) references
the pin and a separately staged artwork set. Automerge supplies the source;
the browser uploads only finished images, never compiled JavaScript or a
second project archive. Bound graph traversal, concurrent reads, elapsed
time, uploaded bytes and decoded pixels independently.

| Pinned source                                            | Derived input                                                              |
| -------------------------------------------------------- | -------------------------------------------------------------------------- |
| `game.json`, Code Flow `game.ts`                         | Player limits, readiness, native `TableGame` entry point                   |
| `setup/table.svg`, component identities                  | Compiled initial table, generated setup references, public geometry        |
| Structured `data.csv` documents                          | Stable card IDs, quantities and private fields used by rules and rendering |
| Component SVGs, table background, referenced `assets/**` | Browser-rendered card fronts, backs and optional public background         |

Verify immutable binary members with the [existing BLAKE3 check](../packages/app/src/lib/collaboration/project-assets.ts).
Resolve only approved project paths at their pinned revisions. Exclude feedback,
history, unrelated assets and private authoring metadata from jobs. Preserve
`rules.md` in project history; never infer executable behavior from prose.

### Artwork is rendered in the designer's browser

Reuse [the local renderer](../packages/app/src/lib/playtests/render-rules.ts)
for field substitution, fonts, referenced assets and WebP export. Read only
the captured snapshot. Strip placements, stacks and nested card previews
from the public background as in local play. Send the resulting images and
their slot bindings, not the renderer's copy of the table or private fields.

The server derives the required slots from the pinned setup and verifies
the [staged set](rules-submissions.md#artwork-staging) against them. It
decodes and re-encodes static rasters in a bounded pipeline. It never lays
out text, draws SVGs or runs Pixi. The designer controls the pixels, including
what they put in the public background. The manifest binds the approved
bytes to the checkpoint; it cannot prove visual equivalence to the source.

Cache by complete render inputs in the editor: template, row, asset hashes,
fonts, dimensions and renderer version. A rules-only edit can reuse authorized
art without rerendering or uploading it again. A changed image invalidates
dependent faces. Store normalized bytes privately by digest; never use a
browser cache key as proof of ownership or expose it to players.

## 3. Build once, verify, then publish

1. **Check readiness.** Recheck publish rights, implementation and review
   status, player range, bindings, table and data compatibility on the pin.
   Regenerate setup references from the same table used for execution.
2. **Build offline.** Type-check and bundle in a fresh gVisor job. Start with
   `game.ts`, generated `./setup/setup.generated`, the supported `boardgame.io`
   and `boardgame.io/core` exports, `@svg-table/table`, `@svg-table/table/setup`
   and type-only `@digitable/rules-runtime`. The [project scanner](../packages/app/src/lib/collaboration/project-files.ts)
   recognizes only `game.ts` as authored TypeScript today. Additional relative
   modules require checkpoint support and local parity first. No remote or
   dynamic imports, installation, project build scripts or arbitrary packages.
3. **Preflight the exact bytes.** In fresh execution jobs, initialize every
   supported player count (2, 3 and 4 for Crazy Eights). Validate the complete
   state, seat policies and legal actions against the pinned setup and artwork
   references. Discard preflight seeds and states. Only live matches project
   the table and synchronize players.
4. **Seal the publication.** The trusted caller hashes outputs and records
   an immutable manifest binding the source pin, `game.js`, setup, bindings,
   card data, art index, player limits, toolchain, engine, table library,
   runtime and runner digests, protocol and checkpoint formats. A game name
   or semver alone cannot identify executable behavior.
5. **Make it visible atomically.** Verify private objects first. In one
   PostgreSQL transaction recheck authorization and the job lease, create
   publication and invitation, owner membership and feedback association,
   then mark ready. A retry of the same request returns the same result.
   Expire abandoned staging objects after checking live references.

| Store                         | Responsibility                                                                                         |
| ----------------------------- | ------------------------------------------------------------------------------------------------------ |
| Automerge                     | Authoring documents, immutable binary sources, retained revision history                               |
| PostgreSQL                    | Grants, pins, leased jobs, publication manifest, bounded bundle and setup, playtest/session references |
| Private S3-compatible storage | Expiring uploads, normalized artwork and any required private source archive                           |
| Game server                   | Live checkpoints, seat-bound offers, submission queue and filtered views; durable recovery follows     |

For v1 keep the bounded bundle in PostgreSQL by digest. Have the app's private
artifact reader return only artwork referenced by the room's verified manifest
to the authenticated game server. Check bytes against the digest and enforce
cache budgets. No general bucket read or client-selected object keys. On room
start verify the publication and approved runtime profile; unavailable,
corrupt or revoked artifacts block play. Never silently rebuild or upgrade.
**Starting a session must work with Automerge offline.**

## 4. Enforce the sandbox and player boundary

The author controls gameplay and intentional disclosure. Digitable controls
execution, identities, resource limits and what the frontend can interpret.

- Package the broker, runner and job roots with Nix. Start the `rules` VM
  automatically with `devenv up app game-server` on KVM and exercise production
  permissions and limits in the NixOS integration VM.
- Use the [same-host NixOS profile](rules-sandbox.md#3-isolate-jobs-on-the-production-machine)
  from the first job: pinned `runsc` with `systrap`, `--network=none`,
  `--directfs=false`, minimal read-only roots, separate service identities,
  restricted Deno and no shared writable state. One fresh sandbox per build,
  image decode or match operation. No idle worker is needed between turns.
- Enforce cgroups v2 and external deadlines including startup and teardown.
  Limit all of `rules.slice`, including helpers and broker buffers, after
  reserving capacity for Caddy, Postgres, sync, app and game server. Separate
  publication slots from play slots. Bound queue bytes and per-owner rates.
  Reject excess work. Missing enforcement stops admission in development,
  CI and production; there is no unrestricted fallback.
- Keep [local play](#local-play-today) in the editor worker. Hosted players
  submit only `{ revision, id }`. Accept [simultaneous submissions](rules-submissions.md#simultaneous-submissions)
  from different seats and execute them in order against the latest committed
  checkpoint. Preserve each original submission revision for boardgame.io's
  stale-move check. Another seat's patch cannot acknowledge a pending choice.
- Validate the result of each bounded `initialize`, `move` or `restore` call
  and prepare **every** seat before committing. Recheck session and execution
  base after awaiting the job. A timeout, invalid last seat or stale reply
  changes no state, offers, aliases or patches.
- Send filtered Colyseus StateViews, plain text, supported choices and
  authorized raster art only, including initial join and reconnect. Never send
  source, document URLs, bundles, private card fields, arbitrary asset URLs
  or executable markup. Invalid or incomplete artwork blocks publication even
  if the build succeeds.

## Delivery and release evidence

| Step                                | Required proof                                                                                                                                                                                                                       |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `feature/rules-runtime` · merged    | Use the shared checkpointed runtime and seeded [restart scenario](../e2e/rules-runtime.ts) as the reference.                                                                                                                         |
| `feature/rules-sandbox`             | Verify NixOS isolation and budgets in CI and on `studio-prod`. Compare seeded Crazy Eights through restore and reshuffle. Prove simultaneous Western Cards inspection and continued service for another match during a failed build. |
| `feature/rules-publication`         | Reuse v3 project access. Implement verified export, browser artwork staging, raster normalization, build, preflight and atomic publication. Block public enablement pending multiplayer verification.                                |
| `feature/rules-sandbox-multiplayer` | Play through two browsers without registration. Verify simultaneous submissions, reconnect privacy, migrated Western invitations and freeform play using the shared room and table UI.                                               |
| `feature/rules-persistence`         | Persist the accepted runtime checkpoint, publication, seats and revision before broadcast. Recover after game-server loss, distinct from replacing a worker.                                                                         |

Run these publication regressions before enabling the feature:

- Edit a spreadsheet cell and replace an image during browser rendering. The
  first publication uses the original snapshot throughout. Compare both games
  with local play, including the redacted background. A rules-only republish
  reuses art; an image change invalidates only its dependents.
- Interrupt upload, resume from the same checkpoint and close the tab after
  acceptance. Reject missing faces, duplicate slots, foreign artwork IDs,
  mismatched checkpoints, malformed images and excessive decoded pixels.
- Deny a foreign linked member, a playtest-only user, a revoked publisher,
  missing heads and a bad asset hash. A failed write or expired job lease
  produces no usable link; concurrent retries create one invitation.
- Publish five-card Crazy Eights, then seven-card Crazy Eights. An active
  match and **new** session under the first link keep the original rules.
  Only the second link deals seven. Repeat with sync unavailable, then recover
  the original design from backup and open it from feedback.

Before public release, pilot the workflow with independent designers. Provide
starter games, setup naming guidance and coding-agent instructions. Exercise
asymmetric team roles in addition to Crazy Eights and Western Cards. Rehearse
rollback with active matches. Keep local undo, replay and validated hot reload
as separate follow-ups to the initial hosted release.
