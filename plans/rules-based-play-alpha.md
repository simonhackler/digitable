# Rules-based play Alpha

The canonical game is native boardgame.io TypeScript. Code Flow edits targeted
source spans, retaining authored prose, custom implementations and saved games.
The physical table belongs to game state; a game never edits Colyseus objects.

## Delivery order

- [x] Pin the public engine fork and package it for development and production.
- [x] Prove private schema filtering, incremental reveal/conceal and seat changes
      with a browser worker and Colyseus 0.17.
- [x] Share schema projection and migrate Western Cards multiplayer. Check the
      decoded state of both seats, including hand transfer, hidden piles, private
      inspection, Peek, Switch, stale actions, reconnect and bomb placement.
      Keep old Western Draft invitations and freeform rooms working.
- [x] Run the same execution and projection inside the isolated editor worker.
      Connect the real table through a decoder and a transport-independent
      connection. Keep logic-only Preview available.
- [x] Keep a playtest per open project across route changes. Add Play/Resume,
      restart/end, manual/automatic seats, private handoff and running vs.
      working source/setup snapshots. Surface failures in the editor.
- [x] Exercise Crazy Eights as a local, unregistered project. Test distinct
      hands, public discard, automatic turn following and two to four players.
- [x] Record seat-filtered local timelines. Finish outgoing animations, keep
      the Pixi surface mounted across turns and play unseen moves after handoff.
- [x] Exercise the two SQL migrations against legacy rows in a rolled-back
      PostgreSQL transaction. Verify frozen install and Nix production build.
- [x] Extract `@digitable/rules-runtime` and resume a seeded Crazy Eights
      match in a fresh process from a JSON checkpoint.
- [ ] Verify CI, deploy and smoke-test invited rooms on the deployed stack.
      Hosted execution uses trusted registered games.
- [ ] Follow up with checkpoint storage, replay, validated replacement workers for
      hot reload, navigation to rules and regression scenarios.

## Invariants

One projection updates stable schema instances after accepted moves. Seats,
accounts, connections and renderers are distinct. Each seat receives only
authorized objects, artwork and revision-bound legal intentions. Never send
logical card identifiers, secret arguments or shuffled order. Opaque identities
survive observable moves and flips; break continuity when cards mix secretly.
Physical orientation and knowledge of a face are independent. Animation hints
apply only to consecutive presented revisions, never to a fresh snapshot.

The local worker records a filtered initial snapshot and one patch per accepted
move for each seat. Capture all views before discarding the shared encoder's
changes. Each timeline has its own cursor. Restore a seat by decoding from its
initial snapshot through the cursor without renderer callbacks. Present the
remaining patches in order, waiting for the renderer after each. No game code
runs again during playback. These in-memory recordings are for presentation,
not authoritative history for undo or branching.

## Rules execution

Games import `TableGame` as a type from `@digitable/rules-runtime`. The editor
worker and registered server games use `createRuntime(game)`. The host supplies
the compiled table, player count and seed to `initialize`. The returned execution
contains a private checkpoint and each seat's disclosure policy and legal actions.
The host resolves an opaque offer to a seat, revision and complete action before
calling `move`. Rejection returns `null`; only a successful result can replace
the host's checkpoint. Artwork, connections, opaque IDs and Colyseus projection
belong to the host. Never send a checkpoint to a player.

`restore` rebuilds policies and offers without replaying setup or prior moves.
Use the same game implementation and engine version. Match data must live in
JSON-compatible state, including `G.table`; use the engine's random plugin for
randomness and keep `enumerate` and `playerView` pure. The runtime executes
callbacks in its caller's environment. Hosted use is limited to trusted games
until isolated builds, execution and validation of untrusted output are in place.
See the [hosted rules sandbox plan](rules-sandbox.md) for the implementation
sequence and release gates.

## Running a project

Open **Code Flow → Play game** to run the project's rules with the current
setup, spreadsheet and artwork. **Preview** remains available for logic alone.
**Local Test** opens freeform and can switch to the rules table. Auto switch
finishes the current move and switches directly to the new seat. Designer
lets you inspect any seat at the latest revision. Pass and play hides the
table until **Show my hand**. The incoming player sees the moves they missed
from their own perspective before acting. The camera stays in place. For
the final move, select another seat after game over to hand off the result.
For games supporting several player counts, choose the count before restarting.

The open project owns a single in-memory worker. **Edit rules** and **Resume
game** preserve it. After edits, continuing keeps the original implementation
and table; restarting creates a fresh game with the edits. Leaving the project,
reloading the browser or ending the game stops the worker.

## Verification notes

- After `devenv shell -- bun run build:engine`, run
  `devenv tasks run --mode single test:rules-runtime`. The bundled Crazy Eights
  fixture plays to completion in Bun and restarts Deno at revision 50 using only
  the checkpoint. It compares all revisions and seat data and exercises rejected
  stale, foreign and unoffered moves.

- Production and development use Colyseus 0.18 and schema 5. The SDK and
  local decoder consume the same seat-filtered projections.
- Chromium passed Crazy Eights and a two-browser Western Cards Switch game
  using the packaged app and game server on localhost with development storage.
- Browser tests in `e2e/play.test.ts` cover table interaction and decoded
  state, including stale, duplicate and foreign offers, replacement sessions,
  private inspection, Peek, Switch and the original Western Draft.
- A local seeded simulation completed 15 Crazy Eights games with per-seat
  decoders, checking hand privacy on all 910 moves, including 45 suit choices
  and five stock refills. Incremental decoding matched fresh live snapshots,
  including after replay from earlier cursors.
- `devenv tasks run --mode single test:timeline` checks filtered playback
  against full snapshots and checks raw bytes for unauthorized faces and
  choices. The local browser scenarios observe card flights on the Pixi stage.
