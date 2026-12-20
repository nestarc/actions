# P08-22 lifecycle replay

Run `npm run verify:p08-22` from the Actions root. This stage uses Node.js only.
The [historical study](../../lifecycle/README.md) describes the original assumptions,
ten examples and eight weakened rules. The JSONL files transcribe those 18 schedules
and the expected **safe** behavior by hand. They include intermediate states and
replies so the comparison identifies the first divergent step. The two recovery
examples replay the certified deliveries before trying the delayed edit.

Each event starts with its operation. Member edits carry generation and version,
and issue carries the predecessor. Journal requests carry epoch, position and a
verification boolean. Producer loads and verifications carry a boolean. A null
backup denotes an online producer. Provider submissions carry payload and result
tokens. Counters begin at zero.

## Finite checks

The test names the original claims at their corresponding assertions.

| Scope          | Claims                                                                                                                   | Checked cases                                                                                                                             |
| -------------- | ------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Member         | `erase_current`, `renew_current`, `retired_isolation`, `stale_version`, `one_successor`                                  | Initial generation and version 0–2, deletion, reissue and delayed operations against retired and successor lifetimes.                     |
| Journal        | `visible_is_durable`, `no_read_rollback`, `ack_survives`, `observation_covered`                                          | Every ordered state with counters 0–2, checking bounds and monotonicity at each accepted transition.                                      |
| Journal guards | `gap_rejected`, `stale_candidate`, `digest_rejected`, `stale_epoch`, `old_writer_silent`, `restore_exact`, `elect_exact` | Adjacent invalid positions, failed verification, earlier epochs, exact restoration and two successive elections.                          |
| Recovery       | `recovery_isolation`                                                                                                     | Published deletion, certified reissue, private suffix, restore and promotion. Both edit types at versions 0–2 and a missing-record check. |
| Producer       | `backup_private`, `withdrawal_final`, `immutable_expiry`, `no_second_write`                                              | All prefixes of up to four tasks from seven choices, followed by execution, with deadlines 0–2.                                           |
| Provider       | `retry_keeps_receipt`, `single_application`, `same_result`, `content_conflict`                                           | First submission followed by up to five matching or conflicting attempts, disconnects or restarts.                                        |

Each control also runs with a single altered rule. The corresponding named
assertion must fail and the final state and reply must match the specific
counterexample. These bounded checks assume serialized decisions, a trusted
verified history and provider storage. They do not establish the historical
unbounded theorems or test database locks and transports.
