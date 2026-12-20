# P08-9 · One business effect across multiple Inbox receipts

**An identical role change committed once per retained business key.**
Deleting the Inbox receipt, replacing the message ID, or doing both caused
Inbox to accept a fresh delivery. The receiver handled that delivery and
completed its new receipt without incrementing the member's counter again.

This is a receiver policy in a disposable test schema. The experiment uses
the local Actions build and the released Outbox and Inbox packages.

## Results

Five runs on fresh PostgreSQL 16.16 containers passed 85 cases. The
[paired tests](effects.integration.mjs) ran each schedule five times with the key
and five times without it. The table counts committed increments per action,
including the original increment.

| After the first successful receiver commit           | Without key | With key |
| ---------------------------------------------------- | ----------: | -------: |
| Delete the receipt and redeliver the same message ID |           2 |        1 |
| Keep the receipt and send a new message ID           |           2 |        1 |
| Delete the receipt and send a new message ID         |           2 |        1 |

The [HTTP relay](delivery-http.mjs) dropped the first 204 after the
receiver committed. The real Outbox poller retried its pending event.
All 30 retries reached the handler with a new Inbox receipt. All 15
unprotected retries added a second history row and incremented the counter.
All 15 protected retries left both rows and their writer transaction IDs
unchanged. Each new receipt reached `COMPLETED` and each Outbox event
reached `SENT`. Replaying the original Actions call returned its saved
receipt and produced no new event.

## Receiver rule

The [candidate](effects.mjs) makes the following composite primary key
part of the receiver's `member_history` table.

```sql
PRIMARY KEY (tenant_id, action_id, effect_type)
```

- The tenant comes from the Inbox scope. The original action ID travels in
  the event payload. The receiver chooses the stable effect type
  `member.role.history`. Message and Inbox IDs identify the first writer.
- The handler tries `INSERT ... ON CONFLICT (tenant_id, action_id, effect_type)
DO NOTHING` through `ctx.tx`. Only a successful insert increments
  `member_totals.applied`. The counter has no deduplication by action.
- On a conflict, a separate `READ COMMITTED` statement reads the winning
  row. A matching member and role complete the new receipt with zero
  business writes. A different member or role raises `InboxPermanentError`.
  All ten conflicting deliveries ended in `DEAD` with `PERMANENT_ERROR`.
- A separate PostgreSQL session checks that the original history row,
  counter and completed receipt have the same `xmin`. The test checks the
  durable rows and counter independently of the surviving Inbox receipts.

Synthetic controls varied the tenant, action ID and effect type one at a
time. Each of the four distinct keys admitted one increment. Retrying each
additional key with a fresh message ID produced no further increment.

## Concurrent first deliveries and rollback

The [worker experiment](effect-workers.mjs) uses one original Outbox
envelope and additional copies with distinct message IDs. Each worker runs
its own Inbox service, Prisma client and PostgreSQL transaction in one
Node.js process. Each service claims one receipt.

| Workers per race | Races | Simultaneous waiters per race | First writer commits | First writer rolls back | Increments per race |
| ---------------: | ----: | ----------------------------: | -------------------: | ----------------------: | ------------------: |
|                2 |    10 |                             1 |                    5 |                       5 |                   1 |
|                8 |    10 |                             7 |                    5 |                       5 |                   1 |
|               20 |    10 |                            19 |                    5 |                       5 |                   1 |

The first worker pauses after both writes. An observer requires every other
backend to hold a write lock on the history table, have no lock on the
counter table and wait on the first transaction ID. It checks
`pg_locks`, `pg_blocking_pids`, distinct worker IDs and zero visible effects
before releasing the first worker.

Across 30 races, 300 distinct receipts reached completion. When the first
writer committed, it kept the key. When it rolled back, one waiting
transaction inserted the key and incremented the counter. The failed worker's
receipt moved through `RETRYABLE` and completed on its second attempt with
zero new writes. In the first 20-worker rollback run, 19 backends waited on
PID 251. PID 267 committed the effect in transaction 1388.

Five separate HTTP cases injected failure after both writes. Neither row
survived rollback. The Outbox retry committed once. Deleting that receipt
and changing the message ID after another lost response left the counter at one.

## Retention boundary

After successful delivery, five archive cases each deleted the current
receipt and reposted the event four times using original and replacement
message IDs. All 20 copies completed without another business write.

In five additional controls the test also removed the business history
row, leaving the counter intact. The same archived event then incremented
the counter to **two**. The history table held one row afterward. This
explains why counting only the remaining unique rows can miss a duplicate.

[P08-10](effect-receipts.md) separates the key and content fingerprint from
the deletable business history. Retain the key for the entire redelivery horizon.
The receiver assumes authenticated routing, trusted and stable action IDs, and one
intended effect of each type per tenant and action. Multiple intended
effects of the same type would need an additional stable discriminator.
A first delivery with incorrect data can still win. All tested effects
commit inside the Inbox transaction. External calls and restoration of
older backups remain outside this experiment.

## Reproduce

Follow the [P08-7 prerequisites](delivery.md#reproduce), leave
`ACTIONS_TEST_DATABASE_URL` unset and run `npm run verify:p08-9` from the
Actions root. Each run creates a disposable PostgreSQL container and a
separate receiver database per case. The 17 cases include controls that
expect duplicates. The runs used Node.js 24.23.0, Actions 0.1.0, Outbox
0.5.0, Inbox 0.2.0 and Prisma 7.10.1 with cached dependencies.
