# Play Page Animation System

Give card interactions a snappy tabletop feel on both local and multiplayer play pages. Keep the animation engine independent of cards, and implement the current card interactions in the shared `PlaySurface.svelte`.

**First milestone: phases 1–3.** Use drawing a card as the first complete interaction to evaluate the animation system before extending it to the other actions.

## Scope

| Animation                             | Target duration | Priority |
| ------------------------------------- | --------------: | -------- |
| Draw a card from a stack or the table |          280 ms | High     |
| Play a card from the hand             |          200 ms | High     |
| Rearrange the hand                    |          160 ms | High     |
| Return a rejected card                |          200 ms | High     |
| Flip a card                           |          200 ms | High     |
| Snap into a slot                      |          150 ms | Medium   |
| Rotate a card                         |          140 ms | Medium   |
| Stack cards                           |          160 ms | Medium   |
| Shuffle a stack                       |          400 ms | Low      |

In multiplayer, cards travel to and from player markers. For local drags, the card follows the pointer directly; animate the pickup, size change and landing.

## Architecture

1. **Action detection** determines what changed. Compare lightweight snapshots of object locations and relevant state after each complete Colyseus patch using `room.onStateChange`. Detect draw, play, flip, rotate and stack actions. Use `objectId` where appropriate. Start with the existing server schema and no additional network messages. Revisit shuffle detection if the resulting state alone is ambiguous.
2. **Card animations** determine how to present each action. Resolve positions and faces using the board, hand, stacks, slots and player markers. Capture the previous visual pose before a source disappears. Let layout place the real card at its destination and use a temporary visual during travel, suppressing duplicate rendering.
3. **Animation engine** interpolates position, scale, rotation and opacity using the existing Pixi ticker. It handles easing, concurrent animations, cancellation, retargeting and cleanup independently of cards and Colyseus.

### Implementation files

```text
packages/app/src/lib/play/
├── animations/
│   ├── animator.ts
│   ├── actions.ts
│   ├── card-animations.ts
│   ├── room-animations.ts
│   └── visual-pose.ts
├── frontend-components/position.ts
├── table-surface.ts
└── PlaySurface.svelte
```

## Implementation phases

### Phase 1 — Animation foundation

- [x] Create `animator.ts` using elapsed time from the Pixi ticker.
- [x] Implement easing functions.
- [x] Support simultaneous animations on different objects.
- [x] Allow an interaction to interrupt an animation at its current visual position.
- [x] Capture visual poses in screen coordinates.
- [x] Add a screen-space animation layer above the board and hand.
- [x] Clean up temporary visuals and ticker subscriptions on teardown.
- [x] Respect reduced-motion preferences.

### Phase 2 — State-driven card actions

- [x] Capture object locations from hands, stacks, slots and the board.
- [x] Detect location changes after complete state patches.
- [x] Preserve previous visual positions before objects are removed or reparented.
- [x] Treat initial synchronization and reconnection as a baseline for subsequent changes.
- [x] Deduplicate locally presented plays, placements, rotations and flips. Draw from confirmed hand membership so repeated requests in one patch resolve to distinct cards.
- [x] Keep normal position synchronization from interfering with active animations. Retain `ClientPosition` interpolation for continuous remote dragging.

### Phase 3 — Drawing cards

- [x] Animate drawing a single card from the board.
- [x] Animate drawing the top card from a stack.
- [x] Reveal face-down cards during travel to the local hand.
- [x] Slide existing hand cards into their new positions.
- [x] Handle multiple draws in quick succession.
- [x] Handle two-card stacks dissolving into a single card.
- [x] Follow changing destinations when the hand reflows, the window resizes or the camera moves.

**Milestone acceptance:** Drawing cards feels smooth, remains interruptible and produces the same final game state as today.

### Phase 4 — Playing cards

- [x] Lift cards when picking them up from the hand.
- [x] Smoothly transition between hand and board size.
- [x] Keep the dragged card precisely under the pointer.
- [x] Animate remaining hand cards closing the gap.
- [x] Animate landing on the board.
- [x] Animate snapping into fixed slots.
- [x] Animate returning rejected cards to the hand.
- [x] Animate dropping cards onto stacks.

### Phase 5 — Multiplayer

- [x] Add compact, screen-anchored player markers using existing multiplayer cursor colors.
- [x] Display player names and hand counts.
- [x] Animate remote draws towards the corresponding player marker.
- [x] Animate remote plays from the player marker to the board.
- [x] Keep private cards face down during remote draws.
- [x] Handle reconnection without replaying previous actions.

### Phase 6 — Remaining interactions

- [x] Animate flipping individual cards and stacks.
- [x] Animate rotation.
- [x] Animate shuffling when the stack order changes.
- [ ] Tune durations, easing and visual feedback across interactions.

## Testing

Exercise state transitions through the integrated Playwright tests in `e2e/play.test.ts`.

- [x] Draw multiple cards rapidly.
- [ ] Play a card before its draw animation finishes.
- [x] Draw the last cards from a stack.
- [x] Draw and play with a rotated camera.
- [x] Drop into accepted and rejected slots.
- [x] Have two players draw from the same deck.
- [x] Verify remote draws and plays from both players' perspectives.
- [x] Reconnect during play.
- [x] Exercise reduced-motion mode.

## Design constraints

- Game state never waits for animations, and animations never mutate synchronized state.
- Players can interrupt animations with new interactions.
- Layout remains responsible for final positions.
- Use the existing Pixi ticker without adding an animation library.
- Keep motion primitives generic and card behavior concrete. Editor configuration and animation serialization are out of scope.
