import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { project, run } from './cli.mjs';

// Check the tree and list structure printed by the pinned AnTT build.
// Command dispatch and tuple comparisons check the constructor names.
export function decodePaths(text) {
  const tokens = text.match(/\[\]|[A-Za-z]+|\S/gu) ?? [];
  let i = 0;
  function take(expected) {
    const value = tokens[i++];
    assert.equal(value, expected, 'Unexpected AnTT token ' + i + ' (' + value + ')');
  }
  function event() {
    if (tokens[i] !== '(') return tokens[i++];
    take('(');
    const label = tokens[i++] + ' ' + tokens[i++];
    take(')');
    return label;
  }
  function samples() {
    const steps = [];
    take('(');
    while (tokens[i] === 'obs') {
      take('obs');
      const label = event();
      const reply = tokens[i++];
      take('(');
      const phase = tokens[i++];
      let grant = 'original';
      if (tokens[i] === '(') {
        take('(');
        take('lost');
        grant = tokens[i++];
        take(')');
      } else take('original');
      take(')');
      take('∷');
      steps.push({ event: label, reply, phase, grant });
    }
    take('[]');
    take(')');
    assert.ok(steps.length);
    return steps;
  }

  const paths = [];
  function visit(prefix) {
    take('branch');
    const op = tokens[i++];
    const path = [...prefix, { op, steps: samples() }];
    if (tokens[i] === 'end') {
      take('end');
      paths.push(path);
    } else {
      take('(');
      visit(path);
      take(')');
    }
    if (tokens[i] === 'end') take('end');
    else {
      take('(');
      visit(prefix);
      take(')');
    }
  }
  visit([]);
  assert.equal(i, tokens.length, 'Trailing AnTT output');
  return paths;
}

export function generatePaths() {
  const temp = mkdtempSync(join(tmpdir(), 'actions-p08-4-'));
  try {
    // Keep the proved module unchanged. The appended definitions can use its
    // private step and run without exporting a second version of the model.
    mkdirSync(join(temp, 'src'));
    copyFileSync(join(project, 'antt-project.json'), join(temp, 'antt-project.json'));
    const source = ['src/Lib.antt', 'Paths.antt']
      .map((file) => readFileSync(join(project, file), 'utf8'))
      .join('\n');
    writeFileSync(join(temp, 'src/Lib.antt'), source);
    run('antt', ['check', '--no-cache', 'src'], temp);
    const { stdout } = run('antt', ['nf', '--whole', '--no-cache', 'src/Lib.antt', 'paths'], temp);
    return decodePaths(stdout);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

if (import.meta.main) console.log(JSON.stringify(generatePaths()));
