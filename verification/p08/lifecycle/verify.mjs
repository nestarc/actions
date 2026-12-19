import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { run } from '../antt/cli.mjs';

const project = import.meta.dirname;
const check = ['check', '--no-cache', 'src'];
const claims = [
  'erase_current',
  'renew_current',
  'retired_isolation',
  'stale_version',
  'one_successor',
  'visible_is_durable',
  'no_read_rollback',
  'ack_survives',
  'observation_covered',
  'gap_rejected',
  'stale_candidate',
  'digest_rejected',
  'stale_epoch',
  'old_writer_silent',
  'restore_exact',
  'elect_exact',
  'recovery_isolation',
  'backup_private',
  'withdrawal_final',
  'immutable_expiry',
  'no_second_write',
  'retry_keeps_receipt',
  'single_application',
  'same_result',
  'content_conflict',
];
const examples = [
  'ack',
  'election',
  'promoted',
  'isolation',
  'new_edit',
  'valid',
  'revoked',
  'expired',
  'lost_response',
  'conflict',
].map((name) => 'example_' + name);

const send =
  'send j (request x w n d) = decide j w (Both (same x (epoch j)) (Both (same n (required j w)) d))';
const load = 'run t (gate n a m) (load b) = (gate n a (privateCopy b), skipped)';
const mutations = [
  {
    name: 'reuse-generation',
    from: 'renew g v pass = (live (tick g) base, created)',
    to: 'renew g v pass = (live g base, created)',
    claim: 'renew_closed',
    stop: 'abbrev Closed :',
    violation: `Id (Member × MemberReply)
      (receive (receiveAll (live base base) [ applyEdit base base erase, issue base ])
        (applyEdit base base update)) (live base (tick base), updated)`,
  },
  {
    name: 'publish-unconfirmed',
    from: 'decide (store f p c v) expose pass = (store f p c c, published)',
    to: 'decide (store f p c v) expose pass = (store f p c p, published)',
    claim: 'decide_ordered',
    stop: 'abbrev Ordered :',
    violation: `Id Journal
      (history root [ request base append (tick base) pass, request base expose base pass ])
      (store base (tick base) base (tick base))`,
  },
  {
    name: 'reuse-epoch',
    from: 'decide (store f p c v) promote pass = (store (tick f) c c c, elected)',
    to: 'decide (store f p c v) promote pass = (store f c c c, elected)',
    claim: 'election_fences',
    stop: 'abbrev Ordered :',
    violation: `Id Journal
      (history root [ request base promote base pass, request base append (tick base) pass ])
      (store base (tick base) base base)`,
  },
  {
    name: 'skip-position',
    from: send,
    to: send.replace('(same n (required j w))', 'pass'),
    claim: 'gap_rejected',
    stop: 'abbrev Ordered :',
    violation: `Id (Journal × Verdict)
      (send root (request base confirm (tick base) pass)) (root, acknowledged)`,
  },
  {
    name: 'skip-digest',
    from: send,
    to: send.replace(' d))', ' pass))'),
    claim: 'digest_rejected',
    stop: 'abbrev Ordered :',
    violation: `Id (Journal × Verdict)
      (send root (request base promote base fail)) (store (tick base) base base base, elected)`,
  },
  {
    name: 'forget-provider-receipt',
    from: 'provider s restart = (s, silent)',
    to: 'provider s restart = (empty, silent)',
    claim: 'retry_keeps_receipt',
    stop: 'retry_keeps_receipt :',
    violation: `Id Counter
      (count empty [ submit base base, disconnect, restart, submit base (tick base) ])
      (tick (tick base))`,
  },
  {
    name: 'trust-backup-authority',
    from: load,
    to: load.replace('gate n a (privateCopy b)', 'gate n b (privateCopy b)'),
    claim: 'remain_barred',
    stop: 'abbrev Barred :',
    violation: `Id (Producer × Outcome)
      (run (tick base) (tasks (tick base) (gate base pass online)
        [ withdraw, load pass, verify pass ]) execute) (gate base fail online, wrote)`,
  },
  {
    name: 'reset-clock',
    from: load,
    to: load.replace('gate n a (privateCopy b)', 'gate base a (privateCopy b)'),
    claim: 'remain_barred',
    stop: 'abbrev Barred :',
    violation: `Id (Producer × Outcome)
      (run (tick base) (tasks (tick base) (gate base pass online)
        [ wait, load pass, verify pass ]) execute) (gate base fail online, wrote)`,
  },
];

// Require the specific theorem to fail, then check the unsafe execution
// by reduction in a copy containing the same modified transition function.
function negativeControl(temp, source, { name, from, to, claim, stop, violation }) {
  assert.equal(source.split(from).length, 2, name);
  const changed = source.replace(from, to);
  assert.equal(changed.split(stop).length, 2, name);
  const model = changed.slice(0, changed.indexOf(stop));
  assert.ok(model.includes(to), name);
  const copy = join(temp, name);
  mkdirSync(join(copy, 'src'), { recursive: true });
  copyFileSync(join(project, 'antt-project.json'), join(copy, 'antt-project.json'));
  const file = join(copy, 'src/Lib.antt');
  writeFileSync(file, changed);
  const { stdout, stderr } = run('antt', check, copy, 1);
  assert.match(stdout + stderr, new RegExp('TypeMismatch: .*in `' + claim + '`'));
  writeFileSync(file, model + '\ncounterexample : ' + violation + '\ncounterexample = refl\n');
  run('antt', check, copy);
  console.log(`${name} rejected at ${claim}. Counterexample checked.`);
}

const temp = mkdtempSync(join(tmpdir(), 'actions-p08-22-'));
try {
  const result = run('antt', check, project);
  process.stdout.write(result.stdout + result.stderr);
  assert.match(result.stdout + result.stderr, /0 rejected, 0 with holes/);
  const core = run('antt', ['print', '--no-cache', 'src/Lib.antt'], project).stdout;
  const file = join(temp, 'lifecycle.core.antt');
  writeFileSync(file, core);
  console.log('Core SHA-256', createHash('sha256').update(core).digest('hex'));
  const kernel = process.platform === 'linux' ? 'both' : 'new';
  const show = [...claims, ...examples].flatMap((name) => ['--show', 'lifecycle.' + name]);
  const report = run('antt-core', ['--kernel', kernel, ...show, file], project);
  console.log((report.stdout + report.stderr).split('\n\n')[0]);
  console.log(`Checked ${claims.length} named claims and ${examples.length} witnesses`);
  const source = readFileSync(join(project, 'src/Lib.antt'), 'utf8');
  for (const mutation of mutations) negativeControl(temp, source, mutation);
} finally {
  rmSync(temp, { recursive: true, force: true });
}
