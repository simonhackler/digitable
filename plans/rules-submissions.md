# Rules submissions · proposed protocol v1

Part of the [checkpoint publication plan](rules-publication.md) and
[hosted rules sandbox plan](rules-sandbox.md). There are three
different callers. A designer selects a **project checkpoint**, a player
submits an **offer ID**, and trusted services submit **jobs**. Only the last
interface can start a sandbox, and it is local to the execution host.

## Designer submission

1. On the [playtest page](../packages/app/src/routes/games/[gameName]/playtests/+page.svelte)
   capture one project checkpoint and sync it. Send only the server-bound
   project ID, selected checkpoint ID, expected descriptor digest and optional
   room password. The digest detects a changed history entry, not authorization.
2. `POST /app/api/playtests/rules` with an authenticated same-origin request,
   a fresh `Idempotency-Key` and JSON `{ projectId, checkpointId, expectedDigest, password? }`.
   Resolve project name and game metadata at the checkpoint. Keep the old
   `POST /app/api/playtests` handler for freeform only after cutover.
3. Check authentication and admission before buffering. Enforce a 4 KiB wire limit
   at Caddy and in the streaming app reader, including chunked requests.
   Reject compressed bodies, duplicate or unknown keys and invalid identifiers.
   Authorize the publisher. Return a matching existing submission before
   requesting a [verified source pin](rules-publication.md#1-pin-and-authorize-the-source).
   Return a retryable `sync_pending` if exact heads are not yet durable.
   Bound export separately: 64 KiB for `game.json`, 2 MiB of sources, 2 MiB
   for table and fields, 8 MiB for referenced image bytes combined. Enforce
   the smaller full-frame execution limit at preflight. Count actual bytes.
4. The app hashes the password for room access and records the immutable
   pin with an owner-scoped submission. Return `202 { submissionId }` only once
   the job is recoverable. A repeated key for the same owner and request
   returns the same submission; conflicting reuse returns `409`. Use a keyed
   request fingerprint; never log or persist the cleartext password. Reject
   oversize input with `413`, excess submissions with `429`.
5. A bounded app-side consumer claims the row with an expiring lease. Run
   isolated rendering for each uncached set of render inputs and an offline
   build from that pin. Run sequential `initialize`
   preflights for each supported player count on the publication budget.
   Validate outputs as for a real match; discard preflight state and seeds.
   Bind the final transaction to the active lease so a restarted consumer
   cannot publish twice. Bound total publication time and image count, limit
   retries and expire abandoned staging objects.
6. `GET /app/api/playtests/rules/{submissionId}` is owner-only. States:
   `queued → building → checking → ready` with `failed` from any nonterminal
   state. Only `ready` includes
   `{ playtestId, privateRoomId, invitePath }`. A failure includes a stable
   stage/code and optionally a bounded source location, never raw process
   output. Register the feedback import once the invitation exists.

**Storage:** Keep the private Automerge pin separate from the invitation's
[downloadable files](../packages/app/src/lib/server/playtest-storage.ts).
For v1 store the bounded bundle as opaque PostgreSQL `bytea` keyed by digest.
Store normalized art privately by digest in S3. Keep the immutable manifest,
sanitized setup, art references and player limits once per publication.
Replace `private_room.rules` with a publication reference after
backfill. Commit bundle, publication, room, membership and ready status in one
transaction after verifying any external objects. The invite page selects
only public metadata and layout; faces travel through seat views.

The [game server lookup](../packages/db/src/private-rooms.ts) resolves the
invitation and room together. Load and verify the pinned publication at room
creation, request manifest-bound rasters from the app's private artifact
reader, keep verified bytes in a bounded read-only cache and pass only the
bundle and required state to execution. No bucket credentials in the game
server, no storage access in the broker and no shared artifact directory
mounted in a sandbox.

## Local transport

Use two systemd-owned Unix stream sockets, `0660`, in a root-owned directory.
Give the existing `DynamicUser` services distinct supplementary groups. Check
`SO_PEERCRED` against the current service identity on accept; never trust a
role in JSON. The broker derives the operation allowlist from the listening
socket. Reject wrong-role requests before reading the body.

| Socket under `/run/digitable-rules/` | Caller                | Allowed operations              | Capacity               |
| ------------------------------------ | --------------------- | ------------------------------- | ---------------------- |
| `publish.sock`                       | `app.service`         | `build`, `image`, `preflight`   | Publication slots only |
| `play.sock`                          | `game-server.service` | `initialize`, `move`, `restore` | Reserved play slots    |

One connection, one request, one reply. No multiplexing, compression, passed
file descriptors or caller-controlled timeouts. Both directions use:

```text
u32 big-endian header length | UTF-8 JSON header | input bytes | attachment bytes
```

Cap the header at 4 KiB. Read exactly the declared lengths with an absolute
deadline. Reject unknown versions, duplicate keys, overflow, truncation,
trailing bytes or additional frames. The caller half-closes its write side
after sending; the broker closes after replying. A write-side EOF is normal,
not cancellation. A lost connection never authorizes a commit. Always enforce
the job deadline independently of client disconnect detection.

```ts
type Header = {
	v: 1;
	requestId: string; // fresh 128-bit random hex, generated by the trusted caller
	op: 'build' | 'image' | 'preflight' | 'initialize' | 'move' | 'restore';
	inputBytes: number;
	attachmentBytes: number;
	bundleDigest?: string; // required for preflight and play; SHA-256 of attachment
	runnerDigest?: string; // must match an installed, approved runner for those operations
};

type Reply = {
	v: 1;
	requestId: string;
	status: 'ok' | 'busy' | 'invalid' | 'unavailable' | 'timeout' | 'limit' | 'crash';
	inputBytes: number;
	attachmentBytes: number;
};
```

`inputBytes` counts the JSON payload in either direction. A non-`ok` reply
has no body. A successful response contains only the result for its operation.
Validate exact per-operation fields and lengths before allocation. Reserve a
slot before staging inputs. Bound pending connections and bytes; never queue
live moves behind builds. Enforce owner and match quotas in the authenticated
callers and global limits independently in the broker.

| Operation                 | JSON input                                       | Binary attachment                        | Success                           |
| ------------------------- | ------------------------------------------------ | ---------------------------------------- | --------------------------------- |
| `build`                   | File list with normalized paths and byte lengths | Concatenated UTF-8 sources in list order | Bundle attachment only            |
| `image`                   | Render recipe, dimensions, staged input lengths  | Template, row and referenced asset bytes | Normalized raster attachment only |
| `preflight`, `initialize` | `{ table, numPlayers, seed }`                    | Pinned bundle                            | `Execution`                       |
| `move`                    | `{ checkpoint, submission }`                     | Pinned bundle                            | `Execution` or JSON `null`        |
| `restore`                 | `{ checkpoint }`                                 | Pinned bundle                            | `Execution`                       |

Use the [job and execution limits](rules-sandbox.md#3-isolate-jobs-on-the-production-machine).
Cap file-list JSON at 64 KiB and image metadata at 1 KiB. Start with 4 MiB
per image job input/output, 2048 × 2048 pixels maximum, 32 megapixels per
publication. The image job renders offline or decodes a legacy raster in
isolation. Use a fixed recipe enum, not commands or paths. A separate trusted encoder
reads only validated dimensions and exactly `width × height × 4` bytes.
Verify dimensions while decoding; charge the publication's
aggregate work even for failed images. Do not rely on metadata supplied by
the caller. Keep the image codec and builder out of the Deno runtime image.

For execution, the broker verifies the bundle digest, stages the module
read-only and selects a fixed runner. Pass **only** `u32be(length)` followed
by UTF-8 JSON `{ v: 1, op, input }` on stdin; map `preflight` to `initialize`.
Expect one length-prefixed JSON result on stdout, EOF and clean exit.
Use the 2 MiB frame limit for the full execution envelope; the attachment
travels separately. Count module loading, enumeration and `playerView`
against the same execution deadline. Kill the job on excess output.
The broker constructs the reply header itself. It cannot certify gameplay:
`ok` means only that the job finished and framing passed. Treat all output
as hostile, including output that bypassed the runner.

## Player submission

Keep the [existing Colyseus message](../packages/app/src/lib/play/PlaySurface.svelte)
and [request type](../packages/table/src/rules.ts). Example: seat `0` chooses
**Draw a card** in [Crazy Eights](../projects/crazy-eights/game.ts).

```text
Player → room    rules:move { revision: 17, id: "c7130efae42136b4ada7ab6ea67089ae" }
Room resolves    offers[seat=0][id] → { move: "take", args: [] }
Room → broker    op: "move", input: { checkpoint: <private revision 17>,
                   submission: { revision: 17, seat: "0", action: { move: "take", args: [] } } }
Runner → broker  { checkpoint: <candidate revision 18>, seats: <all policies and actions> }
Room → players   one filtered patch per seat at revision 18; retire the draw offer
Room → sender    rules:accepted { revision: 17, id: "c7130efae42136b4ada7ab6ea67089ae", committedRevision: 18 }
```

The drawing player receives a private card alias and face; observers see the
pile shrink. The client supplies neither seat, move arguments nor permission
to act on an older revision.

### Simultaneous submissions

**Accept concurrently, execute in arrival order, commit one revision at a
time.** Use the [boardgame.io per-match queue pattern](../boardgame.io/src/server/transport/socketio.ts)
in the existing Colyseus room. The game uses `activePlayers`, stages and its
own state to decide who can act and when to resolve combined choices. For
secret bids, for example, the game records private bids and reveals the
result when everyone has submitted. The room needs no bidding or round logic.

1. **Admit.** Accept exactly `{ revision, id }` from the authenticated seat.
   Reject malformed IDs, negative, unsafe or future revisions, replaced sessions and
   unoffered choices before spending a slot. Resolve the opaque ID against
   that seat's offers and retain the original action, submitted revision,
   session, seat, publication and room generation. Allow one pending choice
   per seat, including the executing one. Coalesce identical requests from
   the same session while queued or executing. Bound queued bytes and request
   rates; reserve space for every seat. Another seat acting never causes a
   `busy` rejection. Broker capacity limits are independent of this queue.
2. **Execute.** At the head of the FIFO, recheck the session, room and offer.
   Bind a fresh broker request ID to the **latest** checkpoint's revision
   (the execution base). Send that checkpoint with the **original** submitted
   revision, seat and action. Never rewrite a stale request to look current.
3. **Decide inside isolation.** Replace the [runtime's unconditional revision
   check](../packages/rules-runtime/src/index.ts) with the
   [Master's stale-move check](../boardgame.io/src/master/master.ts) shared with
   local play. Require an exact revision by default. Only the currently
   applicable move's `ignoreStaleStateID: true` allows an older submission.
   Re-enumerate the exact action for that seat and run the boardgame.io
   reducer against the latest state. An inactive seat, unavailable action
   or invalid move cannot advance the match.
4. **Commit.** After the await, require the same live binding, roster and
   execution base. Apply the [transactional projection](rules-sandbox.md#2-make-projection-transactional)
   only at `base + 1`. Finish or discard the result before starting the next
   job, including after a timeout, crash or cancellation. Never merge
   competing checkpoints.

**Offer lifetime.** Carry the move's opt-in from the engine in the private
action description as a validated boolean, defaulting to false. Ordinary
offers expire on any commit. For opted-in moves, retain an opaque ID only
while the same seat is continuously offered the same unambiguous action
(move and structurally equal arguments) with the same visible choice and
opt-in. Reject revisions before the ID was issued. This covers a click still in transit
when another seat commits, without keeping past offer maps. Retire the ID
on consumption, withdrawal, changed identity or loss of authorization.
Check the same ID again at dequeue, even if an equivalent action now exists.
Never revive it when a similar choice reappears. A game must withdraw or
distinguish choices between rounds, or use strict revisions. The host checks
offer ownership and continuity; only the engine decides move legality.

For [Western Cards inspection](../projects/western-cards/game.ts), opt `look`
and `hide` into boardgame.io's stale-move handling. With both players choosing
`look` at revision 17, Alice commits 18. Bob's offer is still present. His
submission carries revision 17 against checkpoint 18 and commits 19. Each
player sees only their own faces. Their `hide` moves end inspection once.

### Submission outcomes

Track pending by `{ revision, id }` on the submitting connection. Send
`rules:accepted { revision, id, committedRevision }` after commit or
`rules:rejected { revision, id, code }` for a failed validly formed request.
Echo the original pair only to the submitting session. Never include private
arguments, replacement offers, checkpoints or another seat's state.

| Outcome                                           | Room behavior                                           | Client behavior                                                                           |
| ------------------------------------------------- | ------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| Another seat commits                              | Deliver the filtered patch                              | Update the table; keep own submission pending                                             |
| Accepted                                          | Commit once and consume the offer                       | Wait for matching acceptance and a view at or beyond `committedRevision`, in either order |
| Expired, foreign, already consumed or `null`      | No commit; reject                                       | Clear only matching pending; use current choices                                          |
| Broker overload, timeout, invalid result or crash | Keep committed state and offers; report bounded failure | Clear matching pending; retry manually after backoff if still offered                     |
| Session replaced, room disposed or late reply     | Cancel affected work and discard obsolete results       | Reconnect from committed filtered state                                                   |
| Connection lost after commit                      | Never replay automatically                              | Resync; a consumed offer cannot commit twice                                              |

Client timeouts trigger resync, never optimistic changes or automatic replay.
Retries use fresh broker request IDs and repeat all checks. Test simultaneous
inspection and private bidding, two claims on one exclusive card, a late
click after another commit, a prior round's expired choice, duplicates before
and after commit, reconnect while queued or executing, malformed last-seat
data and a broker restart mid-call. Verify progress for the next seat after
failure and at most one commit per execution base.
