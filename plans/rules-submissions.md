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
Room → players   one filtered patch per seat at revision 18; replace all old offers
```

The client supplies neither seat nor move arguments. Reject extra keys,
malformed IDs, non-integer revisions, replaced sessions and unoffered choices
before spending a slot. Keep one in-flight request per room. Bind its ID to
the publication, room generation, revision, seat and session on the host.
After the await, require the same live binding and apply the [transactional
projection](rules-sandbox.md#2-make-projection-transactional). The drawing
player receives a private card alias and face; observers see the pile shrink.
Correlate `rules:rejected` with the submitting client's pending revision and
offer ID. Never include a replacement offer, checkpoint or other seat's state
in a rejection. Coalesce identical in-flight submissions from the same
session so a duplicate cannot clear pending before the first result.

| Outcome                                       | Room behavior                                           | Client behavior                               |
| --------------------------------------------- | ------------------------------------------------------- | --------------------------------------------- |
| Accepted                                      | Commit once; retire all revision 17 offers              | Revision 18 patch clears pending              |
| Duplicate, stale, foreign or `null`           | No commit; send `rules:rejected` to sender              | Clear pending; use current offers             |
| Busy, timeout, invalid result or crash        | Retain revision and offers; send a bounded failure code | Clear pending; retry manually after backoff   |
| Session replaced, room disposed or late reply | Discard result; never send it to the new session        | Reconnect using the current filtered snapshot |
| Connection lost after commit                  | Never replay automatically                              | Resync; old revision cannot commit twice      |

Client timeouts trigger resync, never optimistic state changes. A retry uses
a new internal request ID and passes every check again. Test two simultaneous
offers, duplicates before and after commit, a late reply after reconnect,
malformed final-seat data and a broker restart mid-call. Exactly one revision
may commit from a given base, and only the host can make that decision.
