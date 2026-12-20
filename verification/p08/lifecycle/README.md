# P08-22 · Approval, replay and failover in AnTT

**A generation observed as deleted stays closed after recovery from a later
certified prefix.** The proof allows arbitrarily many retries, promotions,
deletions and reissues. It requires one trusted history of certified entries.
A separate provider proof counts one business application across retries when
the provider keeps its receipt through every restart.

[Lib.antt](src/Lib.antt) defines four state machines and proves safety by
induction on finite event lists. All counters are unbounded natural numbers.
The [original approval proof](../antt/README.md) handles row locks and reviewer
issuance. This module adds producer recovery, member lifetimes, journal
certification and keyed provider calls. The recovery theorem combines the
member and journal machines. The producer and provider results are separate
conditional statements.

## How recovery preserves deletion

Fix a tenant and member, their state at a trusted baseline and one ordered
sequence of certified deliveries. Write `replay(n)` for applying its first
`n` entries. A generation is closed when it is retired or a later generation
has taken its place.

1. `retired_isolation` proves that every edit to a retired generation returns
   the same state and `ignored` after **any** further deliveries. `one_successor`
   rules out a second reissue from the same retired predecessor.
2. `visible_is_durable` proves `visible ≤ certified ≤ staged` after every
   prefix from the empty journal. `no_read_rollback` proves that the visible
   position never decreases. Hence `observation_covered` bounds every past
   public observation by the later certified position.
3. `replay_closed` transfers closure at an earlier replay position to every
   later one covered by the same stream. `recovery_isolation` uses that bound
   to reject any update or deletion carrying the old generation after
   recovering the later certified prefix.

The checked `example_isolation` publishes a deletion, certifies the next
creation, changes epoch and rejects a former writer. Replaying the two
certified deliveries rejects the old deletion. `example_new_edit` accepts
an update at the same version from the new generation.

## Transition rules and assumptions

### Member identity

The [generation experiment](../generation.md) binds a fresh generation and
grant to each lifetime. The model numbers these pairs in lineage order,
starting at `base`. This assumes authenticated bindings, a retained registry
and freshness. It never compares UUID values for order. An ordinary edit
carries the bound generation and the expected prior version. Both must match
a live member. The version starts at `base` for v1 and advances once per
accepted edit. A deletion retires the lifetime. Only a matching predecessor
can start a new one. `erase_current`, `renew_current` and `stale_version`
check these boundaries.

### Publication and failover

The journal state `store f p c v` records epoch, contiguous staged end,
certified end and visible end. Each request carries its epoch, proposed
position and a verification result. A failed check leaves the state unchanged.

| Operation | Required position | Accepted result                                    |
| --------- | ----------------- | -------------------------------------------------- |
| Append    | `p + 1`           | Stage the next contiguous entry                    |
| Confirm   | `p`               | Certify the contiguous end and acknowledge it      |
| Expose    | `c`               | Publish exactly the certified prefix               |
| Restore   | `c`               | Recover that prefix and discard any private suffix |
| Promote   | `c`               | Recover that prefix and advance the epoch          |

`ack_survives` proves every acknowledged position stays certified through
any suffix. `restore_exact` and `elect_exact` prove the accepted recovery and
promotion outcomes. `old_writer_silent` fences the former epoch through every
subsequent election, even if ownership returns to the same server.
`stale_epoch`, `stale_candidate`, `gap_rejected` and `digest_rejected` cover
failed checks.

- The [archive experiment](../failover.integration.mjs) relies on a durable witness
  holding owner, epoch, position and digest. Each epoch identifies exactly one
  owner. A successful verification input stands for validating the full
  chain against the trusted witness, including its base and every body.
  Missing witnesses, unavailable payloads and mismatched candidates cannot
  authorize a publication or election. The proof assumes this verifier works.
- [Concurrent publication and election](../fencing.integration.mjs) serialize the
  current epoch check, witness update and promotion under the witness lock.
  The model takes those atomic decisions as events. Acknowledgement occurs
  at confirmation. Reads expose only certified history. Uncertified orphan
  payloads may exist at the same physical position as a future certified one.
  Only the unique certified chain supplies the replay stream.
- [Gap repair](../gaps.mjs) can stage the missing next position and retry.
  The model prevents jumping over the gap. It does not prove eventual repair.
  `Covers` requires all entries through the recovery point. Neither the
  position nor the digest can reconstruct lost payloads.

### Producer recovery

For one immutable approval, `gate n a m` tracks the clock, authority in the
verified history and whether the host is serving or loading a private copy.
The copy may claim stale authority. Verification reopens the host with its
trusted authority. Clock ticks only advance. The absolute deadline is the
earlier of the action and grant deadlines.

- `backup_private` blocks execution while the copy is private.
- `withdrawal_final` and `no_second_write` forbid new writes after withdrawal
  or a previous successful write, even across arbitrary backup loads.
- `immutable_expiry` blocks a new write at the deadline and thereafter.

These claims assume the [producer recovery point](../producer.md) retains
the complete authority history, including revocation, original deadlines
and execution status. Regranting permission cannot reactivate the approval.
A new approval starts a new instance. A skipped write abstracts both a denial
and a read of an existing receipt. The clock comparison represents the final
authorization check. Database timekeeping and clock rollback are outside
the proof.

### External requests

Fix one [provider reference](../external.md) for a tenant, action and effect
kind. A token represents the exact kind and payload, another the proposed
result UUID. The provider atomically stores the receipt and applies the first
request. Each `applied` response counts one committed effect, even if the
caller never receives it. A disconnect before provider commit contributes no
submission. A lost response after commit leaves the receipt intact.

`single_application` counts exactly one application for a first submission
followed by any combination of retries, conflicting requests, disconnects
and restarts. `retry_keeps_receipt`, `same_result` and `content_conflict`
prove receipt stability, return of the original result on matching content
and rejection of a conflicting body. This requires a stable key and atomic
provider storage for the entire retry window. The result covers acceptance
by the keyed provider. Legacy endpoints, later email delivery, settlement
and loss of the provider's own durable state are outside the guarantee.

## Reproduce

Install the [pinned AnTT tools](../antt/README.md#reproduce) used for P08-3.
From the Actions root, run `npm run verify:p08-22`. The same `ANTT_BIN_DIR`
override applies. The [runner](verify.mjs) checks the source without caching,
prints the core terms and passes them to `antt-core` with 25 named claims
and 10 reachability witnesses. Linux selects both kernels. Other platforms
select the new kernel.

On macOS arm64 with Node.js 24.23.0 the checker admitted 149 declarations
with zero holes and zero rejections. The new kernel accepted 552 core items
with no native extensions. The core text SHA-256 was
`1969729b056f88a84c2b2a91173ac73bf67cd31f9b7c41355d32db9575c668fc`.

The runner changes one rule at a time in temporary copies. Each of these
eight mutations failed the designated proof with a type mismatch. For each
mutant AnTT then checked a concrete counterexample by reduction against the
same changed transition function.

| Changed rule            | Checked counterexample                                    |
| ----------------------- | --------------------------------------------------------- |
| Reuse generation        | An old edit updates the recreated member.                 |
| Publish staged suffix   | Position 1 becomes visible while position 0 is certified. |
| Reuse epoch             | The old writer stages another entry after promotion.      |
| Skip position check     | The empty archive acknowledges position 1.                |
| Skip digest check       | A mismatched candidate wins promotion.                    |
| Forget provider receipt | A restart and retry cause two applications.               |
| Trust backup authority  | A revoked approval writes after loading a stale backup.   |
| Reset clock on restore  | An expired approval writes after recovery.                |

These are model proofs. PostgreSQL and Actions tests exercise particular
schedules. The module supplies no general refinement proof for the
TypeScript, SQL, transport, digest implementation or AnTT toolchain, and
does not show that a failed system eventually makes progress.
