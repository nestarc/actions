# P08 replay without Rattle or AnTT

The current suite checks the 23 P08 studies with Node.js and disposable
PostgreSQL servers. [SHA256SUMS](SHA256SUMS) pins **341 input and expectation
pairs** in 11 groups. The live tests check the Actions implementation,
including a local package installation. Two model stages check abstract
witnesses separately. See the [run record](results.json) for the hashes
and environment and the [historical report](../completion.md) for the
original findings.

## Reproduce

From the Actions root, run `node --test` before installing dependencies.
The 28 checks in five files use only Node.js and the checked-in data. Node
22 and 24 discover the same checks. Package tests in `tests/`, the compiled
NestJS example and the live P08 studies run through their npm commands.
If an older checkout still has `examples/nest12/dist/tools.test.js`, move that
stale build output outside the repository before testing. The example now
compiles to `tools.spec.js`.

For all 23 stages, use Node.js 24.23.0 from `.nvmrc`, npm, Docker,
a POSIX shell and local port access. The delivery and consumption tests
install locked dependencies in temporary directories. Allow npm registry
access or populate its cache. No sibling repository or proof tool is required.

```sh
set -eu
npm ci --strict-peer-deps --ignore-scripts
(cd verification/p08/frozen && shasum -a 256 -c SHA256SUMS)
export P08_OUTPUT_DIR="$(mktemp -d)"
npm run verify:p08:all
cat "$P08_OUTPUT_DIR/report.json"
```

The [runner](../complete.sh) builds once, checks the models and hashes,
then runs the live suites. It ignores `ACTIONS_TEST_DATABASE_URL` and uses
fresh PostgreSQL 16 containers. Later stages kill local fixture processes,
restart disposable servers, remove test volumes and use a simulated
HTTP provider. A new directory is created automatically if the output
variable is unset. Evidence files are create-only. Use a fresh directory
for each run and check the exit status before using its report.

To inspect just the model checks, or repeat the two PostgreSQL comparisons
of the four-command histories, use individual commands. Unset the database
URL to force the disposable runner for these commands.

```sh
unset ACTIONS_TEST_DATABASE_URL P08_OUTPUT_DIR
node --test
npm run verify:p08-3
npm run verify:p08-4
npm run verify:p08-22
```

The [stage index](../../README.md) lists every individual command.
The original commands in `antt/` and `lifecycle/` describe commit
`b2308be`. The current npm scripts do not import those modules.

## What a match means

Each group has an ordered `inputs.jsonl` and `expected.jsonl`. Each row has
a unique key within its group. Files use compact JSON, UTF-8, fixed field
order and a final LF. [replay.mjs](replay.mjs) checks the exact manifest
paths, byte hashes, encoding and row alignment. The [integrity tests](replay.test.mjs)
exercise truncation, malformed data, reordered inputs, missing observations
and intermediate-step changes.

- P08-1, P08-2 and P08-4 use commands or named schedules as input. The
  database runs compare actual service replies, committed state and related
  writes with the frozen traces. P08-4 runs the same input rows twice, once
  with the issuance candidate and once with the released role-change example.
  The legacy policy gets its own failing example.
- P08-3 and P08-22 use independent JS transitions to inspect the specified
  finite traces and deliberately weakened rules. These files contain model
  observations. The SQL tests exercise related scenarios separately.
- P08-5 through P08-21 and P08-23 keep the original driver in charge of
  locks, process lifetimes, HTTP requests, publication and recovery.
  Each input row is the ordered checkpoint sequence for one driver. The
  [checkpoint recorder](checkpoints.mjs) matches each operation name and
  result as it occurs and requires the full sequence. A restore in another
  process has its own row. The drivers retain their direct assertions about
  SQL contents and identities. The JSONL describes selected observations,
  not the exact timing or every internal query.

The [report](report.mjs) reads actual files back from disk and compares SHA-256
for each group. Multi-process groups concatenate their files in input order.
Both P08-4 hashes must independently match. No output can update the pins.
The manifest is a review baseline. Replacing both it and the data needs
independent review.

## Coverage and evidence

| Study            | Rows |   Points per run | What is recorded                                                                                                            |
| ---------------- | ---: | ---------------: | --------------------------------------------------------------------------------------------------------------------------- |
| 1 · baseline     |   47 |              244 | Three policies, nine states each and 20 controls. Proposal, approval, permission revision, response and ledger counts.      |
| 2 · concurrency  |    6 |               30 | Blocking lookup, replacement, withdrawal, rollback and replay. Separate connections verify the lock order.                  |
| 3 · continuity   |   11 |               42 | Normal write, six concurrent examples and two pairs of guarded and weakened transitions.                                    |
| 4 · approval     |  232 | 1,333 per policy | Four commands per path, seven states, 23 state/event pairs and nine replies.                                                |
| 4 · legacy       |    1 |                2 | The former check permits a commit on a replaced issuance.                                                                   |
| 5–8 · requests   |    4 |              200 | 2, 8 or 20 workers, interrupted execution, lost acknowledgements, Inbox delivery, conflict and retention.                   |
| 9–12 · receipts  |    4 |              140 | Business keys, fingerprints, rollback, competing consumers, backup selection and 100 post-backup effects with 21 deletions. |
| 13–16 · archive  |    8 |              115 | Source loss and archive restart, confirmed reads, revisions, deletion markers and four lifetimes of a member ID.            |
| 17–21 · producer |    9 |              151 | 11 restored actions, 28 changes, witness fencing, a five-event silent suffix and ambiguous provider calls.                  |
| 22 · lifecycle   |   18 |               72 | Ten witnesses and eight safe reference traces with separate checks for the corresponding unsafe outcomes.                   |
| 23 · adoption    |    1 |               36 | Local tarball, v1 cutover, RLS, reapproval, generation checks, quarantine and the Prisma smoke result.                      |

A point is a transition or a checkpoint, which can summarize multiple
concurrent calls. The tests compare **3,584 implementation observations**
and **114 model observations** per complete run. This counts both policies
in P08-4. It counts each repeated prefix as observed and does not measure
the number of independent histories. The total includes 642 checkpoint
records from the later integration suites.

### Where expectations came from

- The baseline reconstructs the [nine-state model](../model.mts) and
  original controls. The [concurrency reference](concurrency/model.mjs)
  follows the six PostgreSQL lock schedules.
- The [approval model](approval/model.mjs) encodes the documented permission
  transitions and enumerates all four-command paths in historical order.
  Both the model and the actual database traces reproduce the original
  compact JSON array SHA-256
  `79b42e1d3141e0ec4af7abf3dc9f6378a1cc3117dc45b2d65d0159f82bcbd385`
  from [P08-4](../refinement.md). JSONL uses a different encoding and
  therefore a different digest.
- Continuity witnesses use the corresponding approval path prefixes and
  the [documented rules](../antt/README.md). The transition tests cover
  all seven events from each of the seven reachable states. The
  [lifecycle checks](lifecycle/README.md) map the 25 original claims to
  bounded checks for members, journals, recovery, producers and providers.
- The remaining expectations transcribe the scenarios, asserted outcomes
  and invariants in the original drivers. These are new pins. They do not
  claim that historical runs exported identical JSONL. The comparison
  preserves identity relations and temporal predicates while omitting
  random identifiers, backend PIDs, elapsed times, credentials and tarball
  hashes. For open races the pin specifies allowed outcomes and ledger
  consistency. Either legal winner can pass. The original SQL and response
  checks still verify the individual results.

### Failure controls

After `replace → execute`, both protected policies return `stale` with the
action ready. The legacy worker commits and leaves the action done. This
is a real PostgreSQL counterexample. In the JS model, removing the issuance
check allows `change replaced → lookup current → finish` to commit after
loss. Removing lock exclusion allows `lookup current → change absent →
finish` to commit after withdrawal. The latter mutant is model-only.

The lifecycle tests require each weakened rule to fail its named assertion
and reach the specified unsafe result. Database controls also distinguish
receipt deletion from payload cleanup, loss of unconfirmed writes from
confirmed history, and blind provider retries from keyed retries. Six lost
keyed responses recovered their original results. Blind retries repeated
all three simulated effect types.

## Package checks and limits

```sh
unset ACTIONS_TEST_DATABASE_URL
npm run typecheck
npm run check
```

The 2026-12-20 run passed TypeScript, Prettier, 14 unit tests, 42 standard
PostgreSQL tests and three installed consumer combinations. The standard
suite includes [P01–P07](../../approval-rules.md). The P08 evidence covers
the current checkout and a separate copy without the two historical proof
directories. The [record](results.json) lists test totals separately from
observation counts. Both complete runs passed 765 Node tests, including
enclosing tests and subtests, with zero failures, skips, cancellations or
todos. All 33 normalized files matched between the runs. In a preliminary
run a change to the manifest inventory stopped P08-15 at the integrity
check. The stage passed on rerun with the complete inventory. After
strengthening the rejection, pre-execution state and backup checks, we
also repeated P08-1, P08-2, P08-3 and P08-22 in both environments. Their
outputs remained identical. These repeats are excluded from the 765.

The archived proofs have not been rechecked. The finite suite does not
prove implementation equivalence for arbitrary histories, all possible
interleavings or eventual progress. All database servers ran on one Docker
host. Recovery assumes the experiment's trusted journal or witness. Receipt
retention, certified publication and provider deduplication remain host
requirements. No production migration, external effect, release or CI
matrix was performed.
