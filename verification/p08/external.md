# P08-21 · Recovering external requests after losing the response

**A provider that remembered each business key returned all six missing
results without repeating a charge, queuing another email or adding another
seat.** Blind retry at an endpoint that ignored the key repeated all three
operations. Holding ambiguous requests for reconciliation avoided duplicates
but left three operations undone.

## Results

Each row used a different approved action and member. Each action produced a
USD 10 charge, an email to an address under `example.invalid` and an API
request to add one seat. The counts cover these three operations together.

| Schedule                                           | Provider policy  | Applications before loss of A | Applications after recovery, cumulative | Sender after recovery            |
| -------------------------------------------------- | ---------------- | ----------------------------: | --------------------------------------: | -------------------------------- |
| Eight simultaneous first submissions per operation | Keyed            |                             3 |                                       3 | Three original results           |
| Reset the connection after provider commit         | Keyed            |                             3 |                                       3 | Three original results recovered |
| Kill the sending process after provider commit     | Keyed            |                             3 |                                       3 | Three original results recovered |
| Reset after commit, retry blindly                  | No deduplication |                             3 |                                       6 | Three new results                |
| Reset after commit, quarantine                     | No deduplication |                             3 |                                       3 | Three unknown                    |
| Reset before applying the request, quarantine      | No deduplication |                             0 |                                       0 | Three unknown                    |

The blind retry left two charges of 1,000 cents each, two queued emails and
two extra seats for the same member. The last two rows were indistinguishable
to the sender. Resolving them requires independent evidence of acceptance
or a decision about the risk of a missed or repeated operation.

## What the experiment checks

1. The [source test](external.integration.mjs) uses the [batch sender](batch-sender.mjs)
   on PostgreSQL A. Actions executed six approved role changes. Outbox marked
   all six events `SENT` and a final poll published zero. Here `SENT` means
   [the dispatcher](external-dispatch.mjs) committed three intents per event
   on PostgreSQL B. Provider acceptance is a later step.
2. The dispatcher hashes the JSON array
   `["external/v1", tenantId, actionId, kind]` with SHA-256. Replacing the
   Outbox message ID preserves all three keys. A changed role on the same
   action fails the intent transaction. Each [HTTP POST](external-post.mjs)
   uses a new connection and transport UUID. Keyed calls carry the reference
   as `Idempotency-Key`. Legacy calls carry only an audit reference.
3. The [loopback provider](external-provider.mjs) atomically reserves a key,
   stores the kind, JSONB payload and result UUID, records an application
   and changes its business table. The first request gets HTTP 201. A matching
   retry gets HTTP 200 and the original result. A changed amount, template
   or seat count gets HTTP 409. All three conflicts before loss and all nine
   after recovery left provider state unchanged. The assertions inspect the
   charge ledger, mail queue and seat counts independently of the result log.
4. In each eight-client race the winning transaction waits until
   `pg_stat_activity` and `pg_blocking_pids` show seven blocked inserts on
   the provider reservation. Each race returned one 201, seven 200 responses
   and a single distinct result UUID.
5. The sender commits `started` before sending. For nine post-commit resets
   and three `SIGKILL`s a separate PostgreSQL session first observes the
   committed application. The killed processes are child HTTP senders that
   received no reply. Three additional resets occur before the provider
   starts applying the request.
6. The [runner](../../scripts/check-postgres.mjs) removes A and its volume,
   kills B and restarts B with its volume. A new [recovery process](external-restore.integration.mjs)
   moves the six ambiguous legacy requests selected for quarantine to
   `unknown` and retries the keyed requests and the blind control.
   A second pass leaves each completed or quarantined intent alone.
   Recovery uses only sender records for decisions. The test reads its
   observation file afterward to compare result IDs, B's system identifier
   and its changed postmaster start time.

## Reproduce

Follow the [delivery prerequisites](delivery.md#reproduce), leave
`ACTIONS_TEST_DATABASE_URL` unset and run `npm run verify:p08-21` with Docker
available. With the dependencies cached the command is
`npm_config_offline=true npm run verify:p08-21`.

The run used Node.js 24.23.0, Actions 0.1.0, Outbox 0.5.0, Prisma 7.10.1 and
two PostgreSQL 16.16 containers with distinct system identifiers. B reported
`fsync=on` and `synchronous_commit=on`. Node reported eight passing tests
before source loss and four after restart, including the enclosing tests.

## Limits

The provider and dispatcher use separate tables, connections and transactions
on B. They share a failure domain. The experiment requires B's durable intents
and provider records to survive. It assumes stable, unique action IDs within
a tenant, one operation per kind per action, and a provider that retains the
key and response for the whole retry window. Reusing an identifier for a
different operation would require a distinct identity, such as a generation ID.

All requests stay on loopback. The provider simulates payment acceptance,
email queuing and a seat increment. Actual settlement, delivery, downstream
retries and a provider losing its own data remain outside this experiment.
There is no general exactly-once guarantee for external services. The
dispatcher and provider are research fixtures only.
