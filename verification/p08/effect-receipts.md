# P08-10 · Detect retries and conflicts after deleting receiver data

**The receiver remembered each committed effect using its business key and a
32-byte fingerprint.** After deleting the receiver's history and Inbox rows,
a matching delivery completed without a second business write. A different
member or role under the same key was rejected. Deleting the remaining
receipt allowed both identical and changed deliveries to write again.

## What survives cleanup

The [candidate](effect-receipts.mjs) stores exactly four application columns
in `effect_receipts`. Its primary key is `(tenant_id, action_id, effect_type)`.
The fourth column, `fingerprint`, is a non-null `bytea` of exactly 32 bytes.
There is no member ID, role, message ID, Inbox ID, timestamp, payload or
stored response in this table.

The receiver takes the tenant from the scope and the action UUID from the
validated event. Its handler specifies `member.role.history`. The fingerprint
is SHA-256 over the UTF-8 encoding of a fixed-order JSON array. This example
also serves as the independently computed test vector.

```text
["member-role/v1","tenant-a","00000000-0000-4000-8000-000000000001","member.role.history","member-1","admin"]
```

The expected hex digest is
`bcaff1c40ac00ab4635dbfc2682ba0df94dfa738d395ffd09b0c00a19853b537`.
The JSON has no extra whitespace or trailing newline. Transport IDs and object
field order do not affect the digest. The tested schema accepts exactly
`actionId`, `memberId` and `role`. Changing the encoding or adding meaningful
fields requires a versioning and migration plan for retained fingerprints.

## Decision and transaction

1. Within the Inbox handler's `ctx.tx`, insert the receipt using
   `ON CONFLICT (tenant_id, action_id, effect_type) DO NOTHING`.
2. An inserted row permits one history write. The receipt, write and Inbox
   completion commit in the same PostgreSQL transaction.
3. For an existing key, compare the fingerprint in a separate
   `READ COMMITTED` statement so a concurrent winner is visible. Equal
   content completes the new Inbox receipt with zero business writes.
   A mismatch raises `EFFECT_CONFLICT`. A missing receipt during comparison
   raises a retryable error.
4. The [fixture](receipt-fixture.mjs) deletes history and completed Inbox rows
   together. Independent reads require both tables to be empty and the
   retained receipt to be unchanged before redelivery.

The history table has no uniqueness constraint. A trigger increments one
test-only, identifier-free integer on every history insert. The handler
never reads it. A second commit remains visible in this counter even after
deleting history. The test compares PostgreSQL writer IDs (`xmin`) on the
initial receipt, history, counter and Inbox completion. It checks the full
receipt and counter again after retries.

## Results

Five fresh PostgreSQL 16.16 containers passed all 75 [cases](effect-receipts.integration.mjs).
The counts below are scenarios. Several scenarios deliver more than one message.

| Scenario                                                | Cases | Observed outcome                                                                    |
| ------------------------------------------------------- | ----: | ----------------------------------------------------------------------------------- |
| Lost HTTP response, delete originals, real Outbox retry |    10 | 5 original IDs and 5 replacement IDs completed with zero extra writes.              |
| Change the member or role, same or new message ID       |    20 | All 20 conflicts were rejected. The valid original still matched afterward.         |
| Reorder fields, change transport IDs, repeat cleanup    |     5 | All 15 valid copies matched. Unknown fields and malformed action IDs were rejected. |
| Also delete the effect receipt                          |    10 | All 5 identical and 5 changed messages produced a second business commit.           |
| Roll back before or after the history insert            |    10 | No orphan receipt. Retrying committed once.                                         |
| Vary tenant, action ID or effect type independently     |     5 | Four distinct keys each admitted one write.                                         |
| Eight workers compete for a new key                     |    10 | One write per race, including five first-writer rollbacks.                          |
| Eight workers compare content after cleanup             |     5 | 20 matching copies completed and 20 conflicts were rejected. No new business write. |

In the first rollback schedule a PostgreSQL trigger saw the staged receipt,
advanced a test sequence and rejected the history insert. In the second
schedule the handler threw after the history insert. Both returned the
message to `RETRYABLE`. No effect receipt or increment survived either fault.

For the [initial races](effect-workers.mjs), seven workers per race held write
locks on `effect_receipts` while waiting on the first worker's transaction.
None had acquired a lock on `member_history`. If the first worker rolled back,
one waiting worker took over. Each race ended with eight completed Inbox
receipts. In the separate post-cleanup test eight distinct backends met at a
barrier before comparing content against the committed receipt.

The 40 changed-content deliveries across the sequential and concurrent cases
all reached the handler as fresh Inbox records. The test observed the specific
handler error and the persisted `DEAD` status. Inbox 0.2.0 stores the generic
`PERMANENT_ERROR` code. The original receipt stayed intact.

## Operational limits

- The four-column receipt is the receiver's only retained deduplication
  evidence after cleanup. The original sender and test driver retain data to
  resend. SQL deletion here means rows are absent from live queries. It says
  nothing about storage reclamation, backups or copies outside this receiver.
- **Redelivery can store the payload again.** The test observed new Inbox
  payloads on both completed and rejected deliveries. Apply retention to
  subsequent arrivals too. The [payload purge](retention.md) covers completed
  records. Rejected records require a separate policy.
- A digest allows equality checks. It cannot recover the original result or
  authenticate the original sender. Predictable values may be guessable.
  Use trusted routing and stable action IDs. Assume the first valid writer
  is authoritative and keep the receipt across the full redelivery horizon.
- These tests cover effects in the receiver transaction and independent
  service instances in one Node.js process. [P08-11](restore.md) examines
  mismatched restores of history, receipts and Inbox. Simultaneous receipt
  deletion and external services remain open.

## Reproduce

Use the [P08-7 prerequisites](delivery.md#reproduce) and run
`npm run verify:p08-10` from the Actions root with
`ACTIONS_TEST_DATABASE_URL` unset. Each run starts a disposable PostgreSQL
container and a new receiver database per case. The runs used Node.js 24.23.0,
local Actions 0.1.0, Outbox 0.5.0, Inbox 0.2.0 and Prisma 7.10.1.
The package's shipped schema, runtime and dependencies are unchanged.
