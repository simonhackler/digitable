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
- [x] Exercise the two SQL migrations against legacy rows in a rolled-back
      PostgreSQL transaction. Verify frozen install and Nix production build.
- [ ] Verify CI, deploy and smoke-test invited rooms on the deployed stack.
      Hosted execution uses trusted registered games.
- [ ] Follow up with checkpoints, replay, validated replacement workers for
      hot reload, navigation to rules and regression scenarios.

## Invariants

One projection updates stable schema instances after accepted moves. Seats,
accounts, connections and renderers are distinct. Each seat receives only
authorized objects, artwork and revision-bound legal intentions. Never send
logical card identifiers, secret arguments or shuffled order. Opaque identities
survive observable moves and flips; break continuity when cards mix secretly.
Physical orientation and knowledge of a face are independent. Animation hints
apply only to the next live revision, never to a fresh snapshot.

## Running a project

Open **Code Flow → Play game** to run the project's rules with the current
setup, spreadsheet and artwork. **Preview** remains available for logic alone.
**Local Test** opens freeform and can switch to the rules table. Auto switch
follows the active seat; Designer lets you inspect each seat; Pass and play
hides the table between players. For games supporting several player counts,
choose the count before restarting.

The open project owns a single in-memory worker. **Edit rules** and **Resume
game** preserve it. After edits, continuing keeps the original implementation
and table; restarting creates a fresh game with the edits. Leaving the project,
reloading the browser or ending the game stops the worker.

## Verification notes

- Production and development use Colyseus 0.18 and schema 5. The SDK and
  local decoder consume the same seat-filtered projections.
- Chromium passed Crazy Eights and a two-browser Western Cards Switch game
  using the packaged app and game server on localhost with development storage.
- Browser tests in `e2e/play.test.ts` cover table interaction and decoded
  state, including stale, duplicate and foreign offers, replacement sessions,
  private inspection, Peek, Switch and the original Western Draft.
- A local seeded simulation completed 15 Crazy Eights games with per-seat
  decoders, checking hand privacy on all 910 moves, including 45 suit choices
  and five stock refills.
