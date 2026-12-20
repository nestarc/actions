# P08-7 · Lost delivery responses after the receiver commits

**Keep the original Outbox event ID on every retry.** After a lost HTTP
response, Inbox recognized all 70 copies of already completed messages.
None ran the handler again. When the publisher changed only the message ID,
the same approved action produced two committed history entries in every run.

## Results

Five fresh PostgreSQL 16.16 containers passed all 35 cases. Each row below
describes one case per run. The request count includes the first delivery,
any unsuccessful requests and all copies sent by the relay.

| Schedule                                                                                                | Outbox publishes | Receiver requests | Committed history rows |
| ------------------------------------------------------------------------------------------------------- | ---------------: | ----------------: | ---------------------: |
| Normal delivery                                                                                         |                1 |                 1 |                      1 |
| Lose one success response                                                                               |                2 |                 2 |                      1 |
| Lose three consecutive success responses                                                                |                4 |                 4 |                      1 |
| Lose response, withdraw and reissue approval permission, forward eight copies of one retry concurrently |                2 |                 9 |                      1 |
| Roll back after insert, lose the next success response, retry                                           |                3 |                 3 |                      1 |
| Lose response, change content under the same ID, restore the original content                           |                3 |                 3 |                      1 |
| Negative control — lose response, assign a new ID to the same content                                   |                2 |                 2 |                      2 |

Across the five runs, 35 Actions executions created 35 Outbox events.
The poller made 85 publish attempts. The receiver handled 120 HTTP requests.
The relay discarded 40 successful responses. All events reached `SENT`.
The 30 cases that preserved identity each produced one history row. The five
negative controls produced ten rows. The history table has no uniqueness
constraint, so an extra insert produces an observable duplicate.

In the first single-loss case, the sender's role change and event shared
transaction ID 765. The receiver committed history and Inbox completion in
transaction 772. The relay read HTTP 204, then closed the other connection.
The publisher saw `ECONNRESET` and Outbox stored `PENDING` with retry count 1.
The next poll sent the original event again. Inbox returned the same
`COMPLETED` receipt, the worker claimed zero rows and the history writer
remained 772. The publisher received HTTP 204 and Outbox stored `SENT`.

## What the test checks

1. The [sender](delivery.mjs) uses the [P08 issuance policy](candidate.mjs),
   an approved role change and the PostgreSQL Actions store. A test-only
   trigger maps the example's `demo_outbox` insert into the package's
   `outbox_events` table in the same transaction. The test compares the
   initial row transaction IDs (`xmin`) and checks the event payload against
   the approved action. Replaying Actions after a loss must return the saved
   receipt and leave exactly one change, execution event and Outbox event.
2. A fresh Nest application and Prisma client run `OutboxPoller.poll()` for
   each attempt. The test sets the retry delay to zero and allows five
   failures. Outbox owns the claim, failure transition and retry count.
   The [HTTP relay](delivery-http.mjs) forwards the request over loopback
   and reads the complete response before dropping it or passing it on.
   Each dropped response must be a 204 at the relay and a connection reset
   with no HTTP status at the publisher. A final poll must publish nothing.
3. The receiver uses a separate database on the same server. Each request
   creates a fresh Prisma client and `InboxService`, calls `accept()` and
   runs one worker pass. The handler appends to `member_history` through
   `ctx.tx`. Before returning 204, a separate PostgreSQL session must see
   both `COMPLETED` and the history row with matching transaction IDs. Every
   completed duplicate must retain the same receipt ID, attempt count and
   history row. In the eight-copy case all eight checks run on the retry
   after the first commit.
4. The rollback case throws after a successful insert. The observer must see
   `RETRYABLE` and zero history rows. The endpoint returns 503. The next
   request finds a duplicate receipt with work still pending and completes
   it on attempt two. The changed-content case requires `IDENTITY_CONFLICT`,
   HTTP 409 and an unchanged history before resending the original message.

## Reproduce

Follow the [root prerequisites](../README.md#reproduce) and run
`npm run verify:p08-7` from the Actions repository. Leave
`ACTIONS_TEST_DATABASE_URL` unset for disposable Docker PostgreSQL.
An explicit local test account must also be able to create databases.
The runner uses ephemeral loopback ports and drops its receiver databases.

The [dependency setup](delivery-deps.mjs) combines temporary copies of the
[Prisma example lock](../../examples/prisma/package-lock.json) and the
[Inbox entry in the Nest 11 fixture](../../tests/consumers/nest11/package-lock.json).
The runs used Node.js 24.23.0, Actions 0.1.0 from the local build, Outbox
0.5.0, Inbox 0.2.0 and Prisma 7.10.1. The first run may need network access
for npm and Prisma. With those artifacts cached the runs used
`npm_config_offline=true npm run verify:p08-7`.

## Limits

The identity is `(scope_kind, scope_id, source, consumer, message_id)`.
This experiment uses tenant scope, source `members`, consumer
`member-history.v1` and the persisted Outbox UUID as `message_id`.
Keep the identity, original content and Inbox record through the entire
redelivery window. The action ID inside the payload alone did not prevent
the duplicate in the negative control.

[P08-8](retention.md) tests delayed redelivery after payload cleanup and
physical receipt deletion.

These observations cover a receiver that acknowledges after committing its
PostgreSQL work. The test exercises fresh service instances within one Node.js
process. It leaves process crashes during delivery, receipt expiry, exhausted
retry budgets, broker-specific behavior and nontransactional effects such as
email or calls to an external API outside its scope.
