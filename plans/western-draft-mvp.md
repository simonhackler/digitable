# Western Cards rules playtests

## Full game (two players)

Open Western Cards → Playtests → Create Playtest → **Rules-based** →
**Western Cards — Shootout**. Start a new room and ready both seats. The
four-card draft is still available separately for existing invitations.

Draft three ordinary cards, then play the bomb from your hand into any of the
four spaces in your row. Cards slide over to make room. Both players see the
bombs face up until both finish their private inspection, then the bombs turn
face down. The last player to place a bomb shoots first in
the opening tie. Click a highlighted card or use a position button. For Switch,
choose your own card first and then an opponent's; for Peek, hide the card
when finished. Shoot effects pass control back to the target without consuming
a normal shot. Each round lasts three normal shots per player, including the
resolution of the last effect. Shoot a bomb and you lose; use **Explode** on
an opponent's lone bomb and you win.

The registered game is the repository's `@digitable/western-cards/game`
(`projects/western-cards/game.ts`). Browser publications send the setup, card
art and spreadsheet fields, never executable code. Project-local rule edits
run in Code Flow Preview. Republish to update the table or deck for a new room.
The game expands `Copies`, separates `BOMB` and `DIE` from the ordinary
`effect_zone` values (Peek, Switch, Shoot), and reads `dice_value` or the
number in `dice_image` when the value is blank. The supplied deck produces
36 ordinary cards, two bombs and twelve die cards.

## Try the original draft

The rules adapt `boardgameio-graphs/src/lib/code-flow/examples/draft.ts`
(`draft → inspect → ready`) and use the pinned `boardgame.io` workspace.

1. Follow the [development setup](../README.md#developing), then run
   `devenv up app game-server`. The stack builds the engine and migrates its own DB.
2. The supplied Western Cards setup already has the four named objects below.
   For an older local copy, assign the names in the setup editor first.
   Open Western Cards → Playtests → Create Playtest. Choose **Rules-based** and
   **Western Cards — four-card draft**. Share the invite, create a room and join
   from a second browser profile. Both ready up. Republish invites created before
   named bindings; existing publications are snapshots and cannot pick up edits.
3. Drag a hand card onto the highlighted grid, or click the card and then the grid.
   The next player gets the other two cards. One discard and
   a new packet follow automatically. After four rounds each player can privately
   look once and hide their cards. Both see completion.

## Authoring and generated TypeScript

Select a component or slot and set **Variable name**. The name is independent
of its display label and SVG ID. Use **Add component → Empty stack** for a pile
that starts empty. Place and rotate it like a deck. For the Western draft:

| Variable      | Required setup                                  |
| ------------- | ----------------------------------------------- |
| `drawPile`    | Deck with at least twelve available cards       |
| `discardPile` | Empty stack for the same deck                   |
| `tableau1`    | Empty four-cell grid accepting the deck, seat 1 |
| `tableau2`    | Empty four-cell grid accepting the deck, seat 2 |

`setup/table.svg` owns the setup. Saving it regenerates `setup/setup.generated.ts`
in the project's storage. The module exports `table`, `setup` and `type Setup`.
The generated file is derived locally, outside Automerge. A handwritten file
without the generator header is protected from replacement.

The trusted Western workspace exposes its generated module as
`@digitable/western-cards/setup`. For example:

```ts
import { setup } from '@digitable/western-cards/setup';
import { draw, shuffle } from '@svg-table/table/setup';

shuffle(table, setup.drawPile, random);
draw(table, setup.drawPile, packet);
```

Changing the trusted project's names or capabilities requires updating game
code and type-checking it. Browser projects publish **data**. The server
compiles that snapshot and uses each reference's name and kind to resolve
the actual node. Different SVG IDs, order and positions work without rebuilding
the registered game. A missing or incompatible object fails publication.
Only the packet is created during the draft; the discard stack starts hidden
and appears on the table when it receives its first card.

## Code Flow in Digitable

Open **Play → Code Flow**. On first open, `western-cards` starts with the
registered draft from `packages/game-server/src/rules/draft.mts` and imports
the project's own `./setup/setup.generated`. Other projects can create a game,
start from the Western draft, or import a single TypeScript game. An existing
`game.ts` always takes precedence.

- Open a phase to edit turns, stages and moves. Select nodes and transitions to
  edit them in the inspector. Use **Source** to implement a move or review the
  underlying TypeScript. **Undo** and **Redo** cover local edits until the
  document changes elsewhere. Checkpoints are read-only.
- The project owns `game.ts` as an Automerge text document. The diagram is a
  static projection of that file. Edits patch the relevant TypeScript ranges.
  A new move gets a throwing placeholder. Changing a rule's text preserves the
  implementation and marks it `needsReview`. Review the code, then clear that
  flag in Source once it matches the rule.
- **Setup references** lists the names and kinds available from the table.
  **Check** reports pending rules separately from TypeScript diagnostics. It
  uses the bundled engine declarations, table types and a freshly generated
  setup from this project's SVG, without executing the game.
- **Preview** exercises the project's code and legal moves in a disposable
  worker inside an opaque, network-restricted frame. Western uses the project's
  compiled table, card labels and private seat handoffs. This is a local logic
  check; everyone using the editor has access to the project.
- **Playtests** runs registered code on the game server with published setup
  data. Project TypeScript is excluded from publication. To promote an edited
  draft, review the edits in `game.ts`, integrate them into `draft.mts` with its
  workspace setup and contract imports, then rerun the multiplayer tests.

## Decisions

- One publication, one mode. `private_room.rules` holds immutable setup or is
  null for freeform. Every room checks both invite and private-room IDs. The
  server binds seats to authenticated users at start, never to client claims.
- The SVG editor uses `@svg-table/table/setup` for the authored document and
  geometry. Both modes use the same play-plan compiler. Loose cards and slot
  contents are reserved first; placed decks use the remaining distinct card IDs.
  The original draft does not expand Copies. Legacy deck selections of `[]` still mean all
  remaining cards; only `data-empty-stack="true"` creates an empty stack.
- The runtime model is `TableState`: ordered children define membership, and
  capabilities describe cards, hands, stacks and slots. Freeform commands modify
  `room.table` without loading boardgame.io. Rules moves modify `G.table` in the
  reducer. A single `projectTable` maps either into Pixi's existing schema inputs.
- In rules rooms the public Colyseus schema carries lobby and presence data.
  A client submits an opaque
  offer ID and revision. The room uses the corresponding enumerated tuple and
  sends fresh per-seat views. No client initialization or freeform edits.
- The public layout carries slot geometry and flattened table artwork stripped
  of previews. Placements live in the authoritative tree. The card loader renders
  compact WebPs at publication. Views omit other hands, use seat-local aliases
  and anonymous pile positions, and include only currently authorized faces.
  Images are referenced by index within a view so identical backs travel once.
  An authorized player can retain anything already seen.
- Both modes use PlaySurface's Pixi cards, HandContainer, SelectionManager,
  FixedSlotLayout, drop previews and animations. Private snapshots are reconciled
  locally; freeform changes arrive as public patches. Live plays include the
  acting player's session and the recipient's card alias so the opponent sees
  the card fly from the player marker. Syncs omit this cue. When a private hand becomes
  visible without a public source, it is restored directly. The UI accepts legal
  `play` targets, status text, metadata-labeled buttons and `select` offers with
  a label and zero, one or two ordered card IDs. The server maps those IDs to
  seat-local aliases; only the opaque offer is submitted.
- Add trusted games through `packages/table/src/games.ts` (public limits and
  label) and `packages/game-server/src/rules/` (`setups.mts` for binding validation,
  game definition and registration).

## Verification

Editor coverage checks duplicate-name rejection, empty-stack creation, independent
names after duplication, reload and grid renaming. The multiplayer test swaps the
two tableau names and changes the discard ID before publication. It verifies
that each seat can play to its assigned grid and the renamed stack gets all four
discards. A separate TypeScript check rejected a grid passed as a stack and a
missing reference (TS2345 and TS2339).

The original draft fixture produced 25 instances. In a sampled opening view the
picker received three fronts and a back (~80 KB of JSON); the waiting player
received just the back (~26 KB including the projected nodes). The two-browser run ended with
13 in the deck, four discarded and eight backs on both tables. Inspection showed
each player's four selected images in order, including after reload. Both players
could inspect concurrently. Reloading after hiding did not reopen inspection.
Two direct Colyseus clients checked that a foreign choice, duplicate pick and
freeform initialization could not mutate the draft. Freeform coverage included
drag locks, drawing and playing, stacking, rejoining and fixed-slot parenting.

```sh
devenv shell -- bun run check
devenv shell -- bun run playwright test e2e/play.test.ts -g 'Code Flow|Western shootout|Western retaliations' --workers=1
devenv shell -- bun run playwright test e2e/setup-editor.test.ts e2e/setup-duplication.test.ts -g 'named stacks|duplicated table slots' --workers=1
devenv shell -- bun run playwright test e2e/command-room.test.ts e2e/play.test.ts -g 'Western Cards rules draft|draft rooms reject|playtest invitees share private room state|command-room.test|local play hand journey|playtest invitees sync fixed slot' --workers=1
```

## Review after playing

- Should the authored deck expand Copies into independently identified cards?
- Should Code Flow compare a project revision with the registered version
  before publication? How should a reviewed game and engine be versioned and
  deployed outside this workspace?
- Is in-memory match lifetime sufficient beyond playtesting? Reconnect is
  supported while the room lives; process restarts need persistence later.
- Revisit image size, duplicate transfer and storage after measuring real
  playtests.
