# Browser HTTP contract v2: local jobs

This reference records how the **Local operations** section of the page uses OPS-1, the local operation
contract that the [TokenScope product](https://github.com/Zerovant-Labs/tokenscope) owns. The page follows
the contract with manifest digest `f6a6c2c1613e94491580b9c74c6c94f8551516603596e257b436d32d945a33c2`.
[HTTP contract v1](http-contract-v1.md) is unchanged, and its requests carry no token.

**No released provider serves these routes.** The page is tested against a synthetic stand-in. Proof
against the real provider waits for task D1.

## Requests

Every request goes to the page's own origin with `Authorization: Bearer`. Redirects are refused.

| Request | When |
| --- | --- |
| `GET /api/v2/capabilities` | On connect |
| `GET /api/v2/jobs` | On connect and on **Refresh**. `?cursor=` on **Load more jobs** |
| `GET /api/v2/jobs/{id}` | Before each subscription, after a state change and after a refused control |
| `GET /api/v2/jobs/{id}/events` | One stream per followed job, with `Last-Event-ID` set to the snapshot's sequence |
| `POST /api/v2/jobs/{id}/cancel`, `/checkpoint`, `/resume` | When the user presses a control that the snapshot offers |

The page does not create jobs (`POST /api/v2/jobs`). It does not call `GET /api/v2/jobs/{id}/result`: the
snapshot already holds the same result reference.

## Token

The user types the access token. It stays in one JavaScript object. The page never writes it to storage, a
cookie, a URL, the document or a log, and drops it on disconnect, on an `expired` answer and when the page
is left. The page sends no request on its own to keep a session alive.

## Stream

1. Read the snapshot, then subscribe after its sequence.
2. Ignore an event at or below the cursor. Apply the next one.
3. On a missing sequence, a `resync` event, a `stale-cursor` answer or an event that cannot follow the last
   one, replace the state from a new snapshot and subscribe again.
4. After a lost connection, wait 1, 2, 4, 8 and then 15 seconds between attempts. The delay starts again at
   1 second after an applied event.
5. Stop at a terminal state, at an ended session, or when the server refuses the job.

Four streams are open at most, because browsers limit connections to one HTTP/1.1 server. The open job
comes first, then listed jobs that have not ended. The others say that they are not followed.

A working job with no event for 15 seconds is **Stale**. Connecting, stale, reconnecting and disconnected
describe the connection. They never replace the job's state.

## Records

Every record is checked before use: exact fields, version, identifiers, digests, decimal ranges, states and
the rules between fields. A record that fails is not shown. Sequences, times, sizes and metric values stay
exact decimal strings. A percentage appears only for a metric with a known total above zero, and an
unavailable metric is never shown as zero. All text is rendered as text.

Controls come only from the latest snapshot. When an event changes the state, they disappear until a new
snapshot offers them again. A control names the attempt that the user saw.
