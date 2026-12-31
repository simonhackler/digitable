# Rules submissions · proposed protocol v1

Part of the [checkpoint publication plan](rules-publication.md) and
[hosted rules sandbox plan](rules-sandbox.md). There are three
different callers. A designer selects a **project checkpoint**, a player
submits an **offer ID**, and trusted services submit **jobs**. Only the last
interface can start a sandbox, and it is local to the execution host.

## Designer submission

1. On the [playtest page](../packages/app/src/routes/games/[gameName]/playtests/+page.svelte)
   capture one project checkpoint and sync it. Use the existing browser
   renderer on that snapshot and [stage the artwork](#artwork-staging).
   The expected descriptor digest detects a changed history entry; it does
   not authorize access.
2. `POST /app/api/playtests/rules` with an authenticated same-origin request,
   a fresh `Idempotency-Key` and JSON
   `{ projectId, checkpointId, expectedDigest, artworkId, password? }`.
   Resolve project name and game metadata at the checkpoint. Keep the old
   `POST /app/api/playtests` handler for freeform only after cutover.
3. Check authentication and admission before buffering. Enforce a 4 KiB wire limit
   at Caddy and in the streaming app reader, including chunked requests.
   Reject compressed bodies, duplicate or unknown keys and invalid identifiers.
   Authorize the publisher. Return a matching existing submission before
   requesting a [verified source pin](rules-publication.md#1-pin-and-authorize-the-source).
   Return a retryable `sync_pending` if exact heads are not yet durable.
   Bound export separately: 64 KiB for `game.json`, 2 MiB of sources, 2 MiB
   for table and fields, 32 MiB for referenced source images combined.
   Cap structured files at 38 MiB, the internal base64 export at 52 MiB and
   the private archive including build inputs at 64 MiB. Enforce the smaller
   full-frame execution limit at preflight. Count actual bytes.
4. Match the staged artwork to the publisher, verified pin and expected
   slots. Hash the room password and atomically attach the immutable pin
   and complete staged set to the submission. Return `202 { submissionId }`
   only once the job can finish with the browser closed. A repeated key for
   the same owner and request returns the same submission; conflicting reuse
   returns `409`. Use a keyed
   request fingerprint; never log or persist the cleartext password. Reject
   oversize input with `413`, excess submissions with `429`.
5. A bounded app-side consumer claims the row with an expiring lease. Normalize
   each new WebP in a separate `image` job and build the rules offline from
   the pin. Run sequential `initialize` preflights for each supported player
   count on the publication budget.
   Validate the state, seat policies and legal actions without creating a
   room. Discard preflight state and seeds.
   Bind the final transaction to the active lease so a restarted consumer
   cannot publish twice. Bound total publication time and image count, limit
   retries and expire abandoned staging objects.
6. `GET /app/api/playtests/rules/{submissionId}` is owner-only. States:
   `queued → building → checking → ready` with `failed` from any nonterminal
   state. Only `ready` includes
   `{ playtestId, privateRoomId, invitePath }`. A failure includes a stable
   stage/code and optionally a bounded source location, never raw process
   output. Register the feedback import once the invitation exists.

### Artwork staging

`POST /app/api/playtests/rules/artwork` is a separate authenticated,
same-origin, streaming multipart upload. The 4 KiB publication request
references the upload by ID. Check publish rights and quotas before accepting
image bytes. Read a bounded manifest first: `{ projectId, checkpointId,
expectedDigest, entries }`. Each entry maps a card definition and side
(`front` or `back`) or the single public background to a WebP part or an
authorized reference to previously normalized art from this project.
Multiple slots may share one part. Never accept paths, URLs or bucket keys.

- Limit the manifest to 256 KiB and new WebP bytes to 8 MiB total, 4 MiB
  per distinct image. Bound part count, header bytes and total wire bytes
  at the proxy and app. Reject unreferenced parts and duplicate slot keys.
  Stream to private staging, hashing actual bytes. Recheck access for reused
  art and enforce the publication's final size and pixel budgets on reuse.
- Return an opaque `artworkId` only for a complete, immutable upload bound
  to the publisher, project, checkpoint and descriptor digest. Keep it
  available across `sync_pending` retries. Expire partial and unclaimed
  uploads; retain claimed inputs through job recovery.
- Before queuing, derive the exact slots and allowed dimensions from pinned
  definitions and setup, including whether a background is expected. Reject
  missing, extra or mismatched bindings. Check actual dimensions during
  normalization. Only the normalized digest for each slot enters the final
  art index. A digest alone never authorizes reuse.

### Storage

Keep the private Automerge pin separate from the invitation's
[downloadable files](../packages/app/src/lib/server/playtest-storage.ts).
For v1 store the bounded bundle as opaque PostgreSQL `bytea` keyed by digest.
Store normalized art privately by digest in S3. Keep the immutable manifest,
sanitized setup, art references and player limits once per publication.
Replace `private_room.rules` with a publication reference after
backfill. Commit bundle, publication, room, membership and ready status in one
transaction after verifying any external objects.

The [game server lookup](../packages/db/src/private-rooms.ts) resolves the
invitation and room together. Load and verify the pinned publication at room
creation and recovery. Pass only the bundle and required state to execution.

The room page gives participants the sanitized layout and the unique image
digests from the verified manifest. The browser starts fetching the WebPs
in the lobby and shares one Pixi texture per digest on demand. Colyseus sends
each visible component's back ID and filters the mapping from card alias to
front ID by seat. Artwork itself is shared across seats.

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
| `image`                   | Expected raster dimensions                       | One static WebP                          | Normalized raster attachment only |
| `preflight`, `initialize` | `{ table, numPlayers, seed }`                    | Pinned bundle                            | `Execution`                       |
| `move`                    | `{ checkpoint, submission }`                     | Pinned bundle                            | `Execution` or JSON `null`        |
| `restore`                 | `{ checkpoint }`                                 | Pinned bundle                            | `Execution`                       |

Use the [job and execution limits](rules-sandbox.md#3-isolate-jobs-on-the-production-machine).
Cap file-list JSON at 64 KiB and image metadata at 1 KiB. For `image`, cap
compressed input and normalized output at 4 MiB each, dimensions at
2048 × 2048 and the publication at 32 megapixels. The isolated decoder
accepts only static WebP, including for legacy backfill. Verify dimensions
before allocation and reject animation, invalid data and excess output.
A separate fixed encoder receives only validated dimensions and exactly
`width × height × 4` RGBA bytes (at most 16 MiB internally), never the
original file or metadata. Charge failed decodes against the work budget.
Keep the image codec and builder out of the Deno runtime image.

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

The drawing player receives a private card alias and face ID; observers see the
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
3. **Decide inside isolation.** Use the [same runtime as local play](rules-sandbox.md#implementation-checkpoint-1-simultaneous-moves-in-the-headless-runtime).
   boardgame.io checks the current move's `ignoreStaleStateID` setting.
   The action must still be legal for that seat.
4. **Commit.** After the await, require the same live binding, roster and
   execution base. Persist `base + 1` before applying the
   [live projection](rules-sandbox.md#2-project-the-committed-table-once).
   Finish or discard the result before starting the next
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
