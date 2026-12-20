import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { load, pins, sha256, stages, suites } from './replay.mjs';

// The two approval policies use the same expectations. For multi-process
// experiments join the source and restore files in manifest order.
const dir = process.argv[2];
assert.ok(dir, 'Pass the directory with P08 observation files');
const manifest = pins();
const rows = [];
for (const stage of stages) {
  const { inputs, expected } = load(stage);
  const runs =
    stage === 'approval'
      ? [['approval-issuance'], ['approval-example']]
      : [suites[stage] ?? [stage]];
  const observedSHA256 = runs.map((files) => {
    const bytes = Buffer.concat(
      files.map((name) => readFileSync(join(dir, name + '.observed.jsonl'))),
    );
    const digest = sha256(bytes);
    assert.equal(digest, manifest.get(stage + '/expected.jsonl'), stage + ' ' + files.join(', '));
    return digest;
  });
  const steps = expected.flatMap((row) => row.steps);
  const observations =
    stage === 'approval' || stage === 'legacy'
      ? steps.flatMap((s) => s.steps).length
      : steps.length;
  rows.push({
    stage,
    rows: inputs.length,
    observations,
    inputsSHA256: manifest.get(stage + '/inputs.jsonl'),
    expectedSHA256: manifest.get(stage + '/expected.jsonl'),
    observedSHA256,
  });
  console.log(
    stage,
    inputs.length,
    'rows,',
    observations,
    'observations per run,',
    runs.length,
    'run(s) matched',
  );
}
writeFileSync(join(dir, 'report.json'), JSON.stringify(rows, null, 2) + '\n', { flag: 'wx' });
