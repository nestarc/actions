import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const project = import.meta.dirname;
const local = join(project, '.tools');
const tools = process.env.ANTT_BIN_DIR || (existsSync(local) ? local : null);
const check = ['check', '--no-cache', 'src'];
const claims = [
  'reachable_safe',
  'lock_exclusion',
  'abort_releases',
  'authorized_commit',
  'no_revival',
  'no_second_commit',
  'replay_forever',
  'normal_write',
  'applied_change',
  'normal_commit',
  'withdraw_first',
  'replace_while_waiting',
  'withdraw_rolls_back',
  'replace_before_lookup',
  'worker_first',
  'worker_rolls_back',
];

function run(name, args, cwd = project, expected = 0) {
  const bin = tools ? resolve(tools, name) : name;
  const result = spawnSync(bin, args, { cwd, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
  if (result.error?.code === 'ENOENT') {
    throw new Error(`Missing ${bin}. See verification/p08/antt/README.md for AnTT setup.`);
  }
  if (result.error) throw result.error;
  if (result.status !== expected) {
    throw new Error(
      `${name} exited with ${result.status ?? result.signal}\n${result.stderr}${result.stdout}`,
    );
  }
  return result;
}

// Introduce one higher-priority clause only in a disposable copy. A syntax
// error or a missing checker must never count as rejection of the proof.
function negativeControl(temp, { name, before, clause, claim, prefix, loss }) {
  const source = readFileSync(join(project, 'src/Lib.antt'), 'utf8');
  assert.equal(source.split(before).length, 2, `Expected one rule matching ${before}`);
  const copy = join(temp, name);
  mkdirSync(join(copy, 'src'), { recursive: true });
  copyFileSync(join(project, 'antt-project.json'), join(copy, 'antt-project.json'));
  const mutated = source.replace(before, clause + '\n' + before);
  const file = join(copy, 'src/Lib.antt');
  writeFileSync(file, mutated);
  const { stdout, stderr } = run('antt', check, copy, 1);
  for (const theorem of ['preserve', claim]) {
    assert.ok((stdout + stderr).includes('TypeMismatch: in `' + theorem + '`'), stdout + stderr);
  }

  // A failed proof alone could just mean the proof needs rewriting. Check
  // a concrete unauthorized commit against the same modified step function.
  const [model] = mutated.split('abbrev Safe :');
  writeFileSync(
    file,
    model +
      `
counterexample : Id (State × Reply)
  (step (run initial [ ${prefix} ]) finish) (done (lost ${loss}), committed)
counterexample = refl
`,
  );
  run('antt', check, copy);
  console.log(
    `${name} rejected at preserve and ${claim}. Confirmed [${prefix}, finish] commits after loss.`,
  );
}

const temp = mkdtempSync(join(tmpdir(), 'actions-p08-3-'));
try {
  const result = run('antt', check);
  process.stdout.write(result.stdout + result.stderr);
  const core = run('antt', ['print', '--no-cache', 'src/Lib.antt']).stdout;
  const file = join(temp, 'P08.core.antt');
  writeFileSync(file, core);
  console.log('Core SHA-256', createHash('sha256').update(core).digest('hex'));

  // --show also fails if a required theorem disappears from the core text.
  const kernel = process.platform === 'linux' ? 'both' : 'new';
  const show = claims.flatMap((name) => ['--show', 'p08.' + name]);
  const report = run('antt-core', ['--kernel', kernel, ...show, file]);
  console.log((report.stdout + report.stderr).split('\n\n')[0]);
  console.log(`Checked ${claims.length} named claims`);

  negativeControl(temp, {
    name: 'ignore-issuance',
    before: 'step (ready (lost x)) (lookup v) =',
    clause: 'step (ready (lost replaced)) (lookup current) = (held (lost replaced), acquired)',
    claim: 'replace_before_lookup',
    prefix: 'change replaced, lookup current',
    loss: 'replaced',
  });
  negativeControl(temp, {
    name: 'ignore-lock',
    before: 'step (held g) e =',
    clause: 'step (held g) (change x) = (held (lost x), changed)',
    claim: 'lock_exclusion',
    prefix: 'lookup current, change absent',
    loss: 'absent',
  });
} finally {
  rmSync(temp, { recursive: true, force: true });
}
