import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';

export const project = import.meta.dirname;
const local = join(project, '.tools');
const tools = process.env.ANTT_BIN_DIR || (existsSync(local) ? local : null);

export function run(name, args, cwd = project, expected = 0) {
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
