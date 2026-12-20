# P08-20 · Detecting missed deliveries without a later message

**An independent end position detected five missing events after restore.**
The last event was a deletion. No subsequent message arrived to signal a gap.
The receiver recovered all ten post-backup changes in order, retained the
deletion and rejected attempts to use earlier grants.

Run `npm run verify:p08-20` with the [delivery prerequisites](delivery.md#reproduce).
Two disposable PostgreSQL servers run the [source test](gaps.integration.mjs) and
the [recovery test](gaps-restore.integration.mjs) in different processes.

## Detection and repair

The trusted producer exports two batches of five Actions and host lifecycle
events from Outbox to a separate log on B. Each append transaction locks the
seal, validates the prior prefix, and commits both the bodies and the new
end position. SHA-256 covers the baseline digest, positions and exact
serialized envelopes. The receiver's own journal and its confirmed recovery
point are independent of that export.

The [scanner](gaps.mjs) runs one sweep whenever invoked. It takes a transaction
advisory lock per stream, reads a consistent producer snapshot and checks
the entire local prefix against the projected business fields. It derives
the missing suffix without a caller-supplied range or list of missing IDs.
Each missing event gets a fresh transport ID because a previous delivery
can have a completed Inbox receipt for a rejected out-of-order edit. Each
successful handler commits the business change, journal position and Inbox
completion together. The scanner checks the resulting prefix again before
advancing the [confirmed publication](generation-archive.mjs).

| Boundary                                             | Observation                                                                                                               |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| Baseline                                             | The checkpoint contained generation A at version 2 with an admin grant.                                                   |
| Out-of-order updates and early recreation            | Three Inbox completions failed to advance the business journal. Only the next valid edit advanced it to 1.                |
| Export unavailable, missing entry 3 or changed bytes | The scanner stopped at 1. It could not make a partial publication.                                                        |
| First interruption                                   | The receiver had committed position 3. Two competing sweeps resumed at 3 and 5, publishing the new generation B once.     |
| Second interruption                                  | Local progress reached 7. The last published archive was at 5 and the separate producer export was at 10.                 |
| Source volume deleted, B killed and restarted        | A fresh scanner recovered 5 through the confirmed archive and applied 6–10 from the export. A repeated scan applied zero. |

On recovery a fresh database gate hides the restored admin through the
restricted HTTP view and blocks the guarded write even when the producer
database refuses connections. The gate opens only after the published
position and digest match the fully reconciled snapshot. Ten reverse-order
redeliveries with new transport IDs left exactly ten distinct action IDs in
the journal and no live member.

## Conditions

The fixture serializes cooperating scanners for one stream. It assumes
a complete, authenticated, retained producer export at a quiet cut.
The harness copies polled events into the export before fault injection.
Loss between Outbox publication and export, an omitted event before sealing,
or coordinated rollback of the seal and log on B is outside the guarantee.
The lock does not exclude unrelated writers. During ordinary scans the
previous confirmed state remains readable. Restore starts behind a closed
gate. The experiment exercises repeated sweeps and forced interruptions,
without scheduling a daemon or promising a detection deadline.
