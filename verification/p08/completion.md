# P08 · Completion report

> This is the historical study report. For the current Node.js and PostgreSQL
> checks, see the [frozen replay](frozen/README.md). The original runner and
> command meanings are preserved at `b2308be`.

**All 23 stages passed their research checks.** In the development example, a
reviewer's permission must remain the same issuance from approval through
execution. A second grant to the same person cannot revive the first
approval. Previously executed actions still return their stored results
after an authorized retry.

The [stage index](../README.md) links each experiment and its reproduction
command. The findings below distinguish an implemented check from an
assumption a deploying host must supply.

## Decision criteria and results

A stage closes when its stated check passes, the stored outcome is inspected,
and the stated failure cases have a reproducible result. A known failure in a
deliberately weaker control is evidence of a boundary. Unexpected commits,
trace mismatches, missing outcomes, rejected proofs and skipped checks fail
the review.

| Stages                                    | Completion evidence                                                                                                                                                                    | Boundary                                                                                                                                       |
| ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| [P08–4](refinement.md)                    | Both the candidate and the example matched all 232 generated paths and 1,333 observations per policy. The legacy worker committed after reissue in the control.                        | P08-3 proves the abstract permission rule. The two database comparisons cover four-command histories.                                          |
| [5](workers.md)–[6](recovery.md)          | Competing workers committed at most one change. Retrying the action recovered the result across worker loss and a lost commit response.                                                | The ledger, business change and Outbox share one transaction.                                                                                  |
| [7](delivery.md)–[10](effect-receipts.md) | Redelivery after Inbox cleanup reproduced a duplicate in the control. A stable business key and stored fingerprint handled retries and rejected altered content after payload removal. | The receiver must retain trustworthy receipts across the replay horizon.                                                                       |
| [11](restore.md)–[12](catchup.md)         | Recovery checked the backup against external evidence and restored 100 effects while preserving 21 deletions.                                                                          | A backup alone cannot distinguish later changes from omissions.                                                                                |
| [13](durability.md)–[16](generation.md)   | An independent store survived source loss. Publication checks protected observed versions, deletions and four generations of one member ID.                                            | Recovery needs a complete certified prefix with its generation and grant history.                                                              |
| [17](producer.md)                         | 28 post-backup row changes restored 11 producer actions. Nine invalid attempts were rejected. Two stored results replayed exactly.                                                     | A quiet cut and durable remote journal are required. The stale backup control repeated a revoked action and a sent event.                      |
| [18–19](failover.md)                      | An incomplete or divergent standby could not take over. After A → B → A, 16 stale calls failed and eight concurrent current calls shared one position.                                 | One trusted witness orders decisions. Loss of complete event bodies or witness availability stops safe failover.                               |
| [20](gaps.md)                             | After interruption and source removal the restarted receiver found the silent five-event suffix, including the last deletion. Ten reverse deliveries caused no extra write.            | The producer export must already be complete. The scanner is explicitly invoked and unrelated writers are quiescent at recovery.               |
| [21](external.md)                         | Six missing results were recovered without repeating keyed provider operations. Blind retries repeated all three simulated effect types.                                               | Provider-side atomic deduplication and retained results are required. Without independent evidence an ambiguous request can remain unresolved. |
| [22](lifecycle/README.md)                 | AnTT checked 25 claims, 10 witnesses, 149 declarations and 552 core items. All eight weakened rules failed their designated proofs and had checked counterexamples.                    | Theorems concern abstract histories. They assume trustworthy certification and do not prove implementation equivalence or eventual recovery.   |
| [23](adoption.md)                         | A temporary install of the actual npm tarball passed the v1 migration, row-lock, RLS, generation, legacy delivery and Prisma exercises.                                                | The host must opt in, drain old writers and preserve the new issuance history.                                                                 |

## Run record

The run used Node.js 24.23.0, PostgreSQL 16.16 in disposable Docker
containers and the local AnTT new kernel on macOS arm64. The delivery
tests used Outbox 0.5.0, Inbox 0.2.0 and Prisma 7.10.1.

| Check                                                      | Result                                                                        |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------- |
| Node test runner, P08 through P08-16                       | 695 passed, including the model and both generated path comparisons           |
| Node test runner, P08-17 through P08-23                    | 46 passed across the source, recovery, concurrency and installed-package runs |
| Original and extended AnTT runs, separate from Node counts | 16 and 25 named claims, with two and eight negative controls respectively     |
| Actions unit and standard PostgreSQL suites                | 11 and 41 passed                                                              |
| Packed consumer compatibility                              | NestJS 11 with Outbox 0.4.1 and 0.4.2, NestJS 12 with Outbox 0.4.2            |
| Static checks                                              | TypeScript, Prettier and Git whitespace checks passed                         |

Node counts include enclosing tests and subtests. They count each suite once,
including both processes for two-phase runs. No test failed, was cancelled,
was skipped or remained marked TODO. The matching trace SHA-256 was
`79b42e1d3141e0ec4af7abf3dc9f6378a1cc3117dc45b2d65d0159f82bcbd385`.

## Reproduce

Run `npm run verify:p08:all` for the current suite. The following commands
describe the original checkout at `b2308be`.

Use the [repository prerequisites](../README.md#reproduce), Docker and the
[pinned AnTT tools](antt/README.md#reproduce). Run from the repository root.
Some suites install locked integration dependencies in temporary directories.
The tests use local HTTP endpoints and disposable database credentials.

```sh
set -e
unset ACTIONS_TEST_DATABASE_URL
npm run typecheck
npm run check
npm run verify:p08
for stage in $(seq 2 23)
do
  npm run "verify:p08-$stage"
done
```

## Release boundary

The local package adds the PostgreSQL helper and optional SQL migration.
The research fixtures are excluded from the tarball. No package was
published, no live data was migrated and no external email or payment
was sent. A production rollout needs a host-specific recovery authority,
retention and provider contracts, and a cutover plan for old writers.
The tests use one Docker host and simulated provider acceptance. They
do not certify a particular deployment, a multi-site consensus system,
or exactly-once behavior for arbitrary third-party services.
