# P08-18 and P08-19 · Archive promotion and concurrent writers

A standby that still listed an administrator could have restored a permission
from a retired generation. The witness refused that standby. After catch-up,
the same standby recovered the exact four certified entries ending with a
new, unprivileged member, even after the primary volume was deleted.

## Which copy may serve reads?

The [fixture](cluster.mjs) uses three independent PostgreSQL 16.16 clusters
on one Docker host. It checks different system identifiers, `fsync=on` and
`synchronous_commit=on`. A and B store application events. W stores one row
with the writer, epoch, certified position and SHA-256 digest. It holds no
event bodies. Each digest covers the position, previous digest and exact
serialized body. The initial digest is the literal `root`.

1. Lock W's row with `FOR UPDATE`. Compare the caller's owner and epoch.
2. Walk the active copy from the certified digest to the root. Reject a
   missing link, modified body or conflicting reuse of an event ID.
3. For a new entry, commit the body on the active server. The mirrored
   mode also commits it on the standby. Check each required chain through
   the new position. Even a retry of an existing ID must verify the
   requested level of redundancy.
4. Compare the original owner, epoch, position and digest in the final
   update on W. Only a commit on W certifies a new head. Reads use the same
   lock and follow the certified chain. A raw insert can survive a failed
   transaction on W and remain invisible indefinitely.
5. A promotion needs the same lock, the expected current token and the
   entire matching chain on the candidate. It changes the owner and
   increments the epoch while preserving the certified position and digest.

## P08-18

Run `npm run verify:p08-18`. The [first process](failover.integration.mjs) tests
the following decisions. Outages during this phase refuse new connections
to the selected disposable database. Every operation opens a new connection.

| Fault                                                                | Observed outcome                                                                                                              |
| -------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| B unavailable during mirrored retirement                             | W stayed at 2. The staged retirement on A stayed private.                                                                     |
| A unreachable after two single-copy commits                          | B still showed the old admin at 2. W required 4. Promotion and reads stopped until the complete copy returned.                |
| Mirrored retry of a single-copy commit                               | It failed before catch-up and returned position 4 after verification.                                                         |
| Missing intermediate deletion or altered body at an earlier position | Promotion failed even though the final row matched. The test removed the corrupt row before copying the verified chain again. |
| W unavailable                                                        | Read, promotion and append all failed.                                                                                        |

The runner removes A and its volume, then sends `SIGKILL` to B and W in
turn and restarts them. A [second process](failover-restore.integration.mjs)
promotes B to epoch 2, compares the entire history and checks the old token,
a duplicate and a conflicting retry. With A missing, a new mirrored write
and a mirrored retry both fail. A deliberate single-copy write can advance
to 5 but cannot survive the subsequent loss of B.

## P08-19

Run `npm run verify:p08-19`. The [race tests](fencing.integration.mjs) wait for
`pg_blocking_pids` to report the actual conflicting sessions before letting
the first transaction proceed.

- The writer that locked W first advanced the head. The waiting promotion
  then saw an incomplete candidate and failed.
- When promotion locked W first, the waiting writer failed before staging
  any payload. The old token also lost read access.
- Terminating the witness backend after a payload commit left two physical
  candidates at position 3 after retry. Just one was in the certified chain.
- Two promotions using the same token produced one new owner. After
  A → B → A, the first token for A still failed.
- Among 24 concurrent calls, 16 obsolete tokens failed. All eight retries
  with the current token received position 4. Each copy held one entry there.

## Limits

This is application-level replication between independent databases.
It assumes cooperative readers and writers, authenticated operations, a
single trusted W that never rolls back, and retained immutable payloads.
W is a single point of failure. If all copies lack a certified body, recovery
must stop. A digest cannot reconstruct the data. The fixture checks ordered
bytes for one stream. It assumes valid domain events and uses a full-chain
scan, with no throughput claim. Native WAL failover, consensus, direct table
access and simultaneous loss of W and the archives are outside this result.
See [P08-22](lifecycle/README.md) for the abstract epoch and replay proofs.
