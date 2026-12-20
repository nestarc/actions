# @nestarc/actions verification

- Do not introduce or extend Rattle or AnTT in new work, including proofs,
  path generation, tests, CI, builds and releases. Use independent models
  and tests against the actual implementation.
- Preserve the existing P08 experiments, proofs, counterexamples, provenance
  and results. Original tool instructions are for historical reproduction.
- Run `npm run verify:p08:all` for the [current replay](verification/p08/frozen/README.md).
  The P08-3 and P08-22 npm commands now run JavaScript checks. Use
  `b2308be` to interpret historical command names. Keep the reviewed JSONL
  expectations separate from every live observation directory.
