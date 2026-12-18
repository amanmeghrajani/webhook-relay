# Webhook Relay · Switchyard

A sender can lose the HTTP response after the receiver has already committed. Switchyard makes this visible with a TypeScript queue, an intentionally unreliable local receiver and a React delivery inspector.

[Watch both outages](docs/outage.mp4) · [No connection](docs/outage.png) · [Successful replay](docs/replay.png) · [Phone view](docs/mobile.png)

![A dead-letter event with one receiver write despite four lost replies](docs/lost-reply.png)

## Run

Use Node 22.13+ and npm. Node 22 may print an experimental warning for its built-in SQLite module.

```sh
npm run demo
```

Open [127.0.0.1:4312](http://127.0.0.1:4312). Four synthetic billing events go through the worker on first launch. State persists in `.local/queue.sqlite`. Set `RELAY_DB=:memory:` for a fresh run. All traffic stays on loopback.

## Two-minute walkthrough

- **0:00** Choose **Network outage**, then **Send event** and **Send duplicate**. Inspect the verified payload. The duplicate increments its own counter without creating a second delivery.
- **0:30** Watch the retry delays of 1, 2 and 4 seconds. On the fourth failure, open **Dead letter**. Change the receiver to **Online**, click **Replay** and inspect the original run below the new one.
- **1:00** Choose **Lost reply** and send a new event. The receiver writes before closing its socket. The inspector shows one write even after the relay exhausts retries.
- **1:30** Restore **Online** and replay. The receiver reports **200 · Already applied**. Explain why the receiver must enforce idempotency across retries and operator replays.

In the recorded run each case received one duplicate and made five HTTP attempts including replay. The outage produced zero writes before replay, then one. The lost reply produced one write before replay and still one afterward.

### Replay after a restart

Leave a **Lost reply** event in **Dead letter**, stop the service and run `npm start` with the same SQLite file. The receiver starts online. Send a newer event, open **Dead letter** and replay the older failure. The inspector stays on the original ID and shows both runs, even when the queue filter clears.

In [this overnight run](docs/overnight.png), the relay received the event at 17:34 on December 16. After a restart, the replay at 00:02 on December 17 returned **200 · Already applied**. All four prior attempts survived and the receiver still showed one write. The console uses the viewer's local calendar and includes the UTC offset on hover.

### When the receiver asks for time

Select **Rate limit** and send an event. The receiver returns 429 and asks for six seconds. Switch to **Online** and send another event during the [countdown](docs/cooldown.png). The new event has zero attempts until the wait ends. Each event then produces one write.

The worker takes the longer of exponential backoff and a valid `Retry-After` on 429 or 503. It saves the receiver deadline in SQLite alongside the attempt. It also checks the deadline before leasing new jobs and replays, including after restart. This demo has one destination. A multi-tenant relay would scope each deadline to the receiver's quota. The [parser](server/retry.ts) accepts seconds and canonical HTTP dates, ignores malformed values and caps the requested wait at 24 hours.

### When retries cannot help

Select **Reject invoices**, send `invoice.paid` and choose **Send duplicate**. The [HTTP 422 rejection](docs/rejected.png) goes to dead letter after one attempt and zero receiver writes. Send `account.created` while invoices are blocked. It succeeds. Select the invoice, switch to **Online** and replay. The original rejection remains in the history beside the successful replay.

For this receiver, 422 means the invoice contract is unsupported. A replay sends identical bytes with the same key, so the receiver must change before the invoice can succeed. Other failures keep their bounded retries. SQLite records how each attempt ended, including immediate rejection and retry exhaustion.

## Message path

```mermaid
flowchart LR
  S[Signed producer] -->|POST /hooks| A[Express ingress]
  A -->|unique event ID| Q[(SQLite queue)]
  Q -->|lease| W[Worker]
  W -->|HTTP + idempotency key| R[Loopback receiver]
  R --> U[(Unique write ledger)]
  W -->|outcome or lease expiry| Q
  C[React console] -->|inspect and replay| M[Local control API]
  M --> Q
```

[Ingress](server/signature.ts) checks HMAC-SHA256 over `unixSeconds + "." + rawBody` within five minutes. Same ID and bytes return 200, different bytes under the same ID return 409. A fresh event returns 202 after insertion. To try HTTP directly, export a random `RELAY_SECRET` in a shell, start the service there in the background and run `npm run send` in that same environment. Without this setting the service creates an ephemeral key.

[The worker](server/store.ts) claims a five-second lease in a short transaction. No lock is held over HTTP. Completion checks the replay generation, attempt number and deadline under a write lock. A reply at or after expiry cannot mark the delivery complete or impose a cooldown, even before the next worker checks the queue. Replays retain the original event ID and append history.

**Limits.** Delivery is at least once. The receiver's unique ledger prevents repeated writes here. A real receiver must atomically couple that key with its own effect. One process, deterministic backoff without jitter, full-log polling, unbounded history and unauthenticated simulation controls suit a local exercise. A production deployment would need isolated credentials, access controls, retention and a scalable queue.

## Verify

After setup, `npm run check` runs type checks, a production build and tests covering signature skew, concurrent duplicates, lease recovery, retries, both socket failures and a restart with fresh signing keys. Run `npx playwright install chromium && npx playwright test` for the console walkthrough, axe checks, midnight rollover and replay selection. Use `npm run record` to refresh the same-day screenshots and record the session.
