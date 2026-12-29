# Play Surface Plan

## Remaining interactions

- Give pages their own menu actions and avoid the card hover effect.
- In freeform play, add draw-to-table alongside draw-to-hand. Leave the top card under the pointer without auto-flipping it.
- Show available actions and hotkeys in a help menu.
- Evaluate an optional visible grid with snapping at 10 mm intervals.
- Define how the server orders overlapping components and updates layers.
- Record reversible freeform commands for undo, redo and [session replay](playtest-workflow.md).

## Animation follow-up

- Tune timing and easing on the shared Pixi surface. Preserve interruptible motion and reduced-motion behavior; synchronized state must never wait for an animation.
- In [the play tests](../e2e/play.test.ts), play a card before its draw animation finishes. Verify the final hand and table agree with the server and no temporary card remains.
