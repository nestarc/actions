# P08-8 · Inbox retention and delayed redelivery

**The lifetime of the completed receipt determines how long Inbox remembers a
message.** Removing only the payload preserved deduplication. After the host
deleted the receipt, the identical event produced a second business commit.
The sender had executed the approved action once and used one Outbox UUID.

Inbox 0.2.0 exposes `admin.forTenant(tenantId).purgeCompletedPayload({ before, limit })`.
This removes eligible payloads and keeps the identity, fingerprint and status.
Physical deletion below is a test-only SQL policy in an isolated receiver
database. All durations are experimental choices. The package did not
automatically expire any receipts.

## Results

Five runs on fresh PostgreSQL 16.16 containers passed 65 cases. The tests
expect a second commit after physical deletion. Across the 65 original actions
there were 85 committed receiver history entries.

### Pending Outbox events

In each of 60 cases the [relay](delivery-http.mjs) dropped a successful
response after the receiver committed. The Outbox poller then retried the
same event after a cleanup pass. Counts below refer to the first unchanged
redelivery after that pass.

| Receipt at redelivery                              | Cases | Inbox result         | Extra business commits |
| -------------------------------------------------- | ----: | -------------------- | ---------------------: |
| Full receipt                                       |    20 | Same ID, `duplicate` |                      0 |
| Payload cleared, identity and fingerprint retained |    25 | Same ID, `duplicate` |                      0 |
| Receipt deleted                                    |    15 | New ID, `accepted`   |                     15 |

All 25 payload-only cases also sent a changed payload under the same message
identity before sending the original. The receiver rejected every change with
`IDENTITY_CONFLICT` and HTTP 409. The relay dropped the response to the
unchanged redelivery once more. The final retry always found a completed
receipt, including the replacement receipt in all 15 deletion cases.

| Age at cleanup                        | Experiment                                              | Total commits per message |
| ------------------------------------- | ------------------------------------------------------- | ------------------------: |
| 7 days − 1 ms or exactly 7 days       | Keep full receipt at 7-day payload cutoff               |                         1 |
| 7 days + 1 ms                         | Purge payload                                           |                         1 |
| 30 days − 1 ms or exactly 30 days     | Purge payload after 7 days, keep receipt through day 30 |                         1 |
| 30 days + 1 ms                        | Purge payload and delete receipt                        |                         2 |
| 31 days                               | Delete receipts older than 30 days                      |                         2 |
| 31 days                               | Delete receipts older than 90 days                      |                         1 |
| 365 days                              | Retain everything or purge only the payload             |                         1 |
| More than 250 ms of real elapsed time | Purge only the payload                                  |                         1 |
| More than 250 ms of real elapsed time | Delete the receipt                                      |                         2 |

### Archived events after successful delivery

In five more cases the sender received HTTP 204 and stored `SENT`. Another
poll published nothing. The test saved the envelope received over HTTP and
posted it directly to a new receiver instance at each stage.

- At day 8, purging the payload left the original receipt. The archived event
  produced no new write.
- At day 31, deleting the receipt let the same archived event commit again in
  all five cases. One more copy found the new receipt and produced no write.
  The Outbox retry count stayed at zero.

For example, in the first run, receiver transactions 1111 and 1119 wrote two
history rows for the same event. The final Inbox table contained one receipt.
Counting only surviving receipts would have missed the duplicate.

## Method and limits

The [test](retention.integration.mjs) reuses the [P08-7 sender and receiver](delivery.mjs)
and keeps tenant, source, consumer, Outbox UUID, event type, schema version
and original content stable for every unchanged resend. Every HTTP delivery
uses a fresh Inbox service and Prisma client. The business table has no
unique constraint or foreign key to the receipt. Each row records the
handler's Inbox ID. Independent queries check the old and new business rows,
their PostgreSQL writer IDs, the receipt and the sender ledger.

For day-scale cases the test backdates `received_at` and `completed_at`
together in the disposable database. It fixes a PostgreSQL reference time
to millisecond precision and verifies the exact elapsed interval in SQL.
The time boundaries describe the cleanup decision. The HTTP retry runs
afterward. Both the package purge and the experimental delete use
`completed_at < before`, so equality retains the row. The two short cases
wait on the PostgreSQL clock with unmodified timestamps and verify that
the 250 ms window has elapsed. Across ten such waits, the measured ages
at cleanup ranged from 314.071 ms to 323.163 ms.

Size receipt retention for the longest possible redelivery path, including
delayed retries and archived messages. If that delay is unbounded, no finite
receipt window covers every resend. [P08-9](effects.md) tests a durable
business key in the same transaction after receipt deletion. This experiment
uses sequential cleanup and delivery. Concurrent cleanup, restoration from
backup, intentional Inbox admin replay and external side effects remain
outside its scope.

## Reproduce

Use the [P08-7 prerequisites](delivery.md#reproduce) and run
`npm run verify:p08-8` from the Actions root. With `ACTIONS_TEST_DATABASE_URL`
unset, each run starts a disposable PostgreSQL container. The test creates
a separate receiver database per case and drops it afterward. The five runs
used Node.js 24.23.0, the local Actions 0.1.0 build, Outbox 0.5.0, Inbox 0.2.0
and Prisma 7.10.1 with cached dependencies.
