# Playtest Workflow Plan

## Summary

A playtest links one immutable design revision to a survey, lifecycle and session history. Rules-based playtests reference a [verified publication](rules-publication.md); only freeform invitations distribute the project files. Each session is a separate room with its own URL, Colyseus lifecycle, notes, survey answers and replay.

## Key Changes

- Testing an edited design creates a new playtest. Authorized designers can fork the original project checkpoint from feedback.
- Add playtest states: `open`, `closed`, and `deleted`.
- Closing a playtest blocks new sessions but preserves old sessions, replay, notes, surveys, and imports.
- Deleting a playtest removes it from the designer workflow and invalidates public access in v1.
- Show the participants, status and feedback for each session separately.
- A session closes when a participant ends it or when everybody disconnects after the reconnection window.
- Once closed, the Colyseus server blocks new joins, closes remaining connections, commits the session, and the session appears under the current playtest.

- Add a designer survey builder with text, rating, checkbox, and multiple-choice questions, including required flags.
- Require players to complete the survey at session end.
- Keep the rich notes panel available during active play so players can quickly record notes.
- Persist notes with session timestamps so they appear at the right points in replay/review.
- Record a server-side timeline for each session. Replay only the authorized view and overlay notes and survey events at matching timestamps. Never return private rules checkpoints or move arguments to players.
- Creator review shows playtest snapshot info, committed sessions, player notes, survey answers, replay, reviewer labels, reviewer sentiment, and usefulness rating.
