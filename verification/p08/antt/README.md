# P08-3 · Approval continuity in AnTT

**The worker must lock the permission row, match its issuance ID to the
approval and hold the lock through commit.** If withdrawal commits first, the
old approval cannot authorize a new write, even after any number of reissues.
If the worker acquires the shared lock first, withdrawal waits for commit or
rollback.

[Lib.antt](src/Lib.antt) proves this rule for a model of the
[issuance ID candidate](../candidate.mjs). [P08-2](../concurrency.md) provides
six observations from the real PostgreSQL adapter at `READ COMMITTED`.
[P08-4](../refinement.md) automatically generates paths from this module
and compares their observations with the same adapter.

## Specification

Fix one approved action, its tenant, reviewer and permission. Let **b** be the
immutable issuance ID recorded for that approval. Only equality with **b**
matters. Abstract the current permission row with issuance **u** as follows.

```text
α_b(u) = original        if the row exists and u = b
         lost absent     if there is no row
         lost replaced   if the row exists and u ≠ b
```

Every regrant has a fresh ID. In particular, the original ID can never return
after deletion. Repeated reissues may therefore all map to `lost replaced`.
An update preserving the same issuance leaves this abstraction unchanged.
A new approval starts a separate model instance.

Write **δ(s,e) = (s′,r)** for `step`, with state projections **N(s,e) = s′**
and **R(s,e) = r**. The phase is `ready` (approved), `held` (worker passed the
check and holds the permission lock) or `done` (receipt retained). Each phase
carries a grant **g**. The initial state is `ready original`.

| State                   | Event                | Next state               | Reply        |
| ----------------------- | -------------------- | ------------------------ | ------------ |
| `ready original`        | `lookup v`           | `held original`          | `acquired`   |
| `ready (lost absent)`   | `lookup v`           | unchanged                | `forbidden`  |
| `ready (lost replaced)` | `lookup oldRow`      | unchanged                | `forbidden`  |
| `ready (lost replaced)` | `lookup current`     | unchanged                | `stale`      |
| `ready g` or `done g`   | `change x`           | same phase with `lost x` | `changed`    |
| `held g`                | `finish`             | `done g`                 | `committed`  |
| `held g`                | `abort`              | `ready g`                | `rolledBack` |
| `held g`                | any other event      | unchanged                | `waiting`    |
| `done g`                | `lookup v`           | unchanged                | `replay`     |
| `ready g` or `done g`   | all remaining events | unchanged                | `idle`       |

- `lookup` records the outcome of an execution attempt's authorization check.
  The input `oldRow` represents a statement that waited on a deleted row and
  missed its replacement. A new statement uses `current`. Both views are
  allowed in the proofs. The model does not compute PostgreSQL snapshots.
- `change absent` withdraws permission. `change replaced` covers reissue or
  atomic delete and reinsert. Only a `changed` reply represents a committed
  change. A conflicting attempt while held waits and its eventual completion
  is represented by another `change` event. A rolled-back withdrawal or a delay
  before lookup can be projected to `pause`.
- `finish` represents one atomic commit of the promotion, Outbox row, receipt
  and execution event. It checks only the phase. A worker failure maps to
  `abort` and leaves no durable business write.

## Checked properties

For any finite event lists **p**, **q**, event **e**, and loss **x** in
{absent, replaced}, let **s = run(initial,p)**. The recursive predicates
use the following equations.

```text
run(s, [])      = s
run(s, e ∷ q)   = run(N(s,e), q)
Quiet(s, [])    = true
Quiet(s, e ∷ q) = (R(s,e) ≠ committed) ∧ Quiet(N(s,e), q)
Safe(s)         ⇔ ∀x. s ≠ held(lost x)
```

| AnTT declaration    | Proposition                                                       |
| ------------------- | ----------------------------------------------------------------- |
| `reachable_safe`    | Safe(s)                                                           |
| `lock_exclusion`    | δ(held(g), change(x)) = (held(g), waiting)                        |
| `abort_releases`    | δ(held(g), abort) = (ready(g), rolledBack)                        |
| `authorized_commit` | R(s,e) = committed ⇒ s = held(original) ∧ N(s,e) = done(original) |
| `no_revival`        | R(s,change(x)) = changed ⇒ Quiet(N(s,change(x)), q)               |
| `no_second_commit`  | R(s,e) = committed ⇒ Quiet(N(s,e), q)                             |
| `replay_forever`    | R(run(done(g),q), lookup(v)) = replay for either view v           |

**Proof structure.** The state type includes `held (lost x)`. Case analysis
on the transitions proves that every step preserves `Safe`. Induction on **p**
therefore excludes those unsafe states at commit. No second ID check is hidden
in `finish`. A separate invariant `Barred` covers every `ready (lost x)` and
every `done g`. Each step from this set stays in the set and emits no commit.
Induction on **q** proves `quiet_suffix`. Both a committed change and a
successful execution enter the set. The two witnesses `normal_write` and
`applied_change` show that the premises can be satisfied from the initial state.

## Comparison with P08-2

Each row is a checked equality between a concrete trace's replies and the
expected list. The mapping from the [database tests](../concurrency.integration.mjs)
to these traces is manual. The table shows the externally relevant replies.

| AnTT example            | Database order                                   | Execution outcomes                            |
| ----------------------- | ------------------------------------------------ | --------------------------------------------- |
| `withdraw_first`        | Delete commits while lookup waits, later reissue | `FORBIDDEN`, then `STALE_PLAN`                |
| `replace_while_waiting` | Replace commits while lookup waits on old row    | `FORBIDDEN`, then `STALE_PLAN`                |
| `withdraw_rolls_back`   | Delete rolls back                                | Commit, then replay                           |
| `replace_before_lookup` | Replace commits before lookup starts             | `STALE_PLAN`                                  |
| `worker_first`          | Worker commits while delete waits                | Commit, replay after delete and after reissue |
| `worker_rolls_back`     | Ledger insert fails while delete waits           | Rollback, then `FORBIDDEN`, then `STALE_PLAN` |

The [runner](verify.mjs) also changes one rule at a time in temporary copies.
Both versions fail the preservation proof. For each modified transition
function AnTT separately checks an equality witnessing an unauthorized commit.

| Removed condition   | Counterexample from the initial state       | Final state and reply             |
| ------------------- | ------------------------------------------- | --------------------------------- |
| Issuance comparison | `change replaced → lookup current → finish` | `done (lost replaced), committed` |
| Lock exclusion      | `lookup current → change absent → finish`   | `done (lost absent), committed`   |

## Assumptions and limits

The [host policy](../../../examples/role-change.cjs) uses
[`FOR SHARE`](https://www.postgresql.org/docs/16/explicit-locking.html#LOCKING-ROWS)
on the permission row until transaction end. The proof takes this blocking
behavior as a transition rule. It also assumes that the [adapter](../../../src/postgres/index.ts)
serializes workers for one action with `FOR UPDATE`, that the [service](../../../src/service.ts)
commits all writes atomically, and that the approval binding is immutable.
Reusing an ID or reactivating a row without rotating its ID breaks the
freshness assumption.

The caller retains inspection rights, the receipt is retained and all other
authorization, deadline and target checks pass. A replay denotes the receipt
path. The model omits payload identity, explicit action revocation, fairness,
timeouts, external delivery and other actions. It proves no correspondence
theorem for TypeScript, SQL, PostgreSQL or the compiler. The upstream project
documents [known limitations](https://github.com/anthropics/rattle/blob/3237c1496bb7566637d2bacf51c67d8c984d4e56/README.md#security-considerations)
of this research preview.

## Reproduce

Use the repository's Node.js version and the pinned
[AnTT source](https://github.com/anthropics/rattle/tree/3237c1496bb7566637d2bacf51c67d8c984d4e56/antt).
With Git, Rustup and a C toolchain, run from the Actions root.

```sh
work=$(mktemp -d)
git clone --filter=blob:none --sparse https://github.com/anthropics/rattle.git "$work/rattle"
git -C "$work/rattle" checkout --detach 3237c1496bb7566637d2bacf51c67d8c984d4e56
git -C "$work/rattle" sparse-checkout set antt/crates antt/kernels antt/lib antt/third_party antt/tools/agda2antt
(cd "$work/rattle/antt" && cargo build --release --locked -p antt -p antt-core)
ANTT_BIN_DIR="$work/rattle/antt/target/release" npm run verify:p08-3
```

The runner looks in `ANTT_BIN_DIR`, then the ignored local `.tools/` directory
beside this file, then the system path. It runs `antt check --no-cache src`,
prints the core terms without a cache and checks 16 named claims with
[`antt-core`](https://github.com/anthropics/rattle/blob/3237c1496bb7566637d2bacf51c67d8c984d4e56/antt/docs/core-checker.md).
Linux uses `--kernel both`. Other platforms use `--kernel new`. Run
`npm run verify:p08-2` separately for the database schedules.

The macOS arm64 run with Rust `nightly-2026-08-15` accepted 41 declarations
with zero holes or rejections. The same 174 core items passed the main kernel
on macOS and both kernels on Linux arm64 (Rust 1.99.0). No additional axioms
or native extensions were enabled. The kernels share components. The core
text SHA-256 for this run was
`f6da329143586c5a378a23964e2713817c47daddcadbdd632c431af477803a5c`.
