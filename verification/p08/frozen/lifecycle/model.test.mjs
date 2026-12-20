import assert from 'node:assert/strict';
import { test } from 'node:test';
import { check, load } from '../replay.mjs';
import { initial, member, journal, producer, provider, replay } from './model.mjs';

const { inputs } = load('lifecycle');
const witnesses = [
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

const ordered = ({ visible, certified, staged }) => visible <= certified && certified <= staged;
const barred = ({ steps }, deadline) =>
  steps.every(({ state }) => !state.authorized || state.time >= deadline);
const unsafeWrite = { state: { time: 0, authorized: false, backup: null }, reply: 'wrote' };

// A control must violate the named condition and reach its specific unsafe outcome.
const controls = [
  [
    'reuse-generation',
    'renew_closed',
    ({ steps }) => steps[1].state.generation > steps[0].state.generation,
    { state: { generation: 0, version: 1, retired: false }, reply: 'updated' },
  ],
  [
    'publish-unconfirmed',
    'decide_ordered',
    ({ steps }) => steps.every(({ state }) => ordered(state)),
    { state: { epoch: 0, staged: 1, certified: 0, visible: 1 }, reply: 'published' },
  ],
  [
    'reuse-epoch',
    'election_fences',
    ({ steps }) => steps[0].state.epoch > initial.journal.epoch,
    { state: { epoch: 0, staged: 1, certified: 0, visible: 0 }, reply: 'staged' },
  ],
  [
    'skip-position',
    'gap_rejected',
    ({ steps }) => steps[0].reply === 'rejected',
    { state: initial.journal, reply: 'acknowledged' },
  ],
  [
    'skip-digest',
    'digest_rejected',
    ({ steps }) => steps[0].reply === 'rejected',
    { state: { epoch: 1, staged: 0, certified: 0, visible: 0 }, reply: 'elected' },
  ],
  [
    'forget-provider-receipt',
    'retry_keeps_receipt',
    ({ steps }) =>
      steps.every(({ state }) => state.receipt?.payload === 0 && state.receipt.result === 0),
    { state: { receipt: { payload: 0, result: 1 }, applications: 2 }, reply: 'applied', result: 1 },
  ],
  ['trust-backup-authority', 'remain_barred', barred, unsafeWrite],
  ['reset-clock', 'remain_barred', barred, unsafeWrite],
];

test('P08-22 / ten witnesses and eight safe control runs match every pinned step', () => {
  assert.deepEqual(
    inputs.map((r) => r.key),
    [...witnesses, ...controls.map(([name]) => name)],
  );
  check(
    'lifecycle',
    inputs,
    inputs.map((input) => replay(input)),
  );
});

for (const [name, claim, holds, unsafe] of controls) {
  test(`P08-22 / ${name} violates ${claim}`, () => {
    const input = inputs.find((r) => r.key === name);
    const validate = (run) => assert.ok(holds(run, input.deadline), claim);
    validate(replay(input));
    const mutant = replay(input, name);
    assert.throws(() => validate(mutant), { name: 'AssertionError', message: claim });
    assert.deepEqual(mutant.steps.at(-1), unsafe);
  });
}

const ranks = [0, 1, 2];

test('P08-22 / member lifetimes reject stale edits and repeat issuance', () => {
  for (const generation of ranks) {
    for (const version of ranks) {
      const live = { generation, version, retired: false };
      const retired = { generation, version: version + 1, retired: true };
      assert.deepEqual(
        member(live, ['erase', generation, version]),
        { state: retired, reply: 'deleted' },
        'erase_current',
      );
      const next = { generation: generation + 1, version: 0, retired: false };
      assert.deepEqual(
        member(retired, ['issue', generation]),
        { state: next, reply: 'created' },
        'renew_current',
      );
      for (const op of ['update', 'erase']) {
        for (const v of ranks) {
          if (v < version) {
            assert.deepEqual(
              member(live, [op, generation, v]),
              { state: live, reply: 'ignored' },
              'stale_version',
            );
          }
          for (const state of [retired, next, { ...next, version: 1, retired: true }]) {
            assert.deepEqual(
              member(state, [op, generation, v]),
              { state, reply: 'ignored' },
              'retired_isolation',
            );
            if (state !== retired)
              assert.deepEqual(
                member(state, ['issue', generation]),
                { state, reply: 'ignored' },
                'one_successor',
              );
          }
        }
      }
    }
  }
});

test('P08-22 / every ordered journal state through position two', () => {
  for (const epoch of ranks) {
    for (const staged of ranks) {
      for (const certified of ranks.filter((n) => n <= staged)) {
        for (const visible of ranks.filter((n) => n <= certified)) {
          const before = { epoch, staged, certified, visible };
          const recovered = { epoch, staged: certified, certified, visible: certified };
          const elect = journal(before, ['promote', epoch, certified, true]);
          assert.deepEqual(
            journal(before, ['restore', epoch, certified, true]),
            { state: recovered, reply: 'restored' },
            'restore_exact',
          );
          assert.deepEqual(
            elect,
            { state: { ...recovered, epoch: epoch + 1 }, reply: 'elected' },
            'elect_exact',
          );
          const again = journal(elect.state, ['promote', epoch + 1, certified, true]);
          for (const [op, n] of Object.entries({
            append: staged + 1,
            confirm: staged,
            expose: certified,
            restore: certified,
            promote: certified,
          })) {
            const rejected = { state: before, reply: 'rejected' };
            assert.deepEqual(journal(before, [op, epoch, n, false]), rejected, 'digest_rejected');
            assert.deepEqual(journal(before, [op, epoch, n + 1, true]), rejected, 'gap_rejected');
            if (n > 0)
              assert.deepEqual(
                journal(before, [op, epoch, n - 1, true]),
                rejected,
                'stale_candidate',
              );
            if (epoch > 0)
              assert.deepEqual(journal(before, [op, epoch - 1, n, true]), rejected, 'stale_epoch');
            const position = op === 'append' ? certified + 1 : certified;
            assert.deepEqual(
              journal(again.state, [op, epoch, position, true]),
              { state: again.state, reply: 'rejected' },
              'old_writer_silent',
            );
            const { state, reply } = journal(before, [op, epoch, n, true]);
            assert.notEqual(reply, 'rejected');
            assert.ok(ordered(state), 'visible_is_durable');
            assert.ok(state.visible >= visible, 'no_read_rollback');
            assert.ok(state.certified >= visible, 'observation_covered');
            assert.ok(state.certified >= certified, 'ack_survives');
            if (op === 'confirm') assert.equal(state.certified, n, 'ack_survives');
          }
        }
      }
    }
  }
});

test('P08-22 / recovery_isolation only consumes a complete certified prefix', () => {
  const input = inputs.find(({ key }) => key === 'example_isolation');
  assert.throws(
    () => replay({ ...input, records: input.records.slice(0, 1) }),
    /Missing certified record/,
  );
  const records = [...input.records, ['erase', 1, 0]];
  const events = [
    ...input.events,
    ['append', 1, 3, true],
    ['restore', 1, 2, true],
    ['promote', 1, 2, true],
  ];
  for (const op of ['update', 'erase']) {
    for (const v of ranks) {
      const { steps } = replay({ ...input, events, records, edit: [op, 0, v] });
      assert.equal(steps[2].state.visible, 1);
      assert.equal(steps[events.length].state.retired, true);
      assert.deepEqual(steps.at(-1), {
        state: { generation: 1, version: 0, retired: false },
        reply: 'ignored',
      });
    }
  }
});

// Enumerate all suffixes up to the requested length, including the empty suffix.
function* suffixes(events, remaining) {
  yield [];
  if (remaining === 0) return;
  for (const event of events) {
    for (const rest of suffixes(events, remaining - 1)) yield [event, ...rest];
  }
}

test('P08-22 / execution respects the verified grant, deadline and prior writes', () => {
  const tasks = [
    ['wait'],
    ['withdraw'],
    ['execute'],
    ['load', true],
    ['load', false],
    ['verify', true],
    ['verify', false],
  ];
  for (const deadline of ranks) {
    for (const events of suffixes(tasks, 4)) {
      let state = initial.producer;
      let privateCopy = false;
      let withdrew = false;
      let wrote = false;
      let elapsed = 0;
      for (const event of [...events, ['execute']]) {
        const result = producer(state, event, deadline);
        if (event[0] === 'execute') {
          const denied = { state, reply: 'skipped' };
          if (privateCopy) assert.deepEqual(result, denied, 'backup_private');
          if (withdrew) assert.deepEqual(result, denied, 'withdrawal_final');
          if (elapsed >= deadline) assert.deepEqual(result, denied, 'immutable_expiry');
          if (wrote) assert.deepEqual(result, denied, 'no_second_write');
        }
        if (event[0] === 'load') privateCopy = true;
        if (event[0] === 'verify' && event[1]) privateCopy = false;
        assert.equal(result.state.backup !== null, privateCopy, 'backup_private');
        if (event[0] === 'wait') elapsed++;
        if (event[0] === 'withdraw') withdrew = true;
        if (result.reply === 'wrote') wrote = true;
        state = result.state;
      }
    }
  }
});

test('P08-22 / keyed provider retains the first result across retry and restart', () => {
  const attempts = [['disconnect'], ['restart'], ['submit', 0, 1], ['submit', 1, 1]];
  for (const suffix of suffixes(attempts, 5)) {
    let state = initial.provider;
    let applications = 0;
    for (const event of [['submit', 0, 0], ...suffix]) {
      const step = provider(state, event);
      if (event[0] === 'submit' && state.receipt) {
        if (event[1] === 0)
          assert.deepEqual(step, { state, reply: 'replayed', result: 0 }, 'same_result');
        else assert.deepEqual(step, { state, reply: 'conflict' }, 'content_conflict');
      }
      if (step.reply === 'applied') applications++;
      state = step.state;
      assert.deepEqual(state.receipt, { payload: 0, result: 0 }, 'retry_keeps_receipt');
    }
    assert.equal(applications, 1, 'single_application');
    assert.equal(state.applications, applications, 'single_application');
  }
});
