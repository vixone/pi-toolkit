import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, statSync, symlinkSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = realpathSync(fileURLToPath(new URL('../', import.meta.url)));

function sandbox(t) {
  const home = mkdtempSync(join(tmpdir(), 'pi-toolkit-install-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = { ...process.env, HOME: home };
  delete env.PI_CODING_AGENT_DIR;
  const run = (...args) => spawnSync(join(root, 'install.sh'), args, { cwd: home, env, encoding: 'utf8' });
  return { home, env, run };
}

function succeeds(result) {
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
}

test('installer previews by default and adds only settings on explicit install', (t) => {
  const { home, run } = sandbox(t);
  succeeds(run());
  succeeds(run('--dry-run'));
  assert.deepEqual(readdirSync(home), []);
  succeeds(run('--install'));
  const agentDir = join(home, '.pi', 'agent');
  const settings = join(agentDir, 'settings.json');
  assert.deepEqual(JSON.parse(readFileSync(settings, 'utf8')), { packages: [root] });
  assert.equal(statSync(settings).mode & 0o777, 0o600);
  const inode = statSync(settings).ino;
  succeeds(run('--install'));
  assert.equal(statSync(settings).ino, inode);
  assert.deepEqual(readdirSync(agentDir), ['settings.json']);
});

test('opt-in preserves existing settings and respects the agent directory override', (t) => {
  const { home, env, run } = sandbox(t);
  const dir = env.PI_CODING_AGENT_DIR = join(home, 'agent profile');
  mkdirSync(dir);
  mkdirSync(join(dir, 'extensions'));
  writeFileSync(join(dir, 'extensions', 'keep.ts'), 'keep');
  const settings = join(dir, 'settings.json');
  const previous = { theme: 'dark', packages: [{ source: 'npm:other', skills: [] }] };
  writeFileSync(settings, JSON.stringify(previous));
  succeeds(run('--install'));
  assert.deepEqual(JSON.parse(readFileSync(settings, 'utf8')), { ...previous, packages: [...previous.packages, root] });
  assert.equal(readFileSync(join(dir, 'extensions', 'keep.ts'), 'utf8'), 'keep');
  assert.equal(existsSync(join(home, '.pi')), false);
});

test('a filtered registration through a relative symlink is left intact', (t) => {
  const { home, env, run } = sandbox(t);
  env.PI_CODING_AGENT_DIR = home;
  symlinkSync(root, join(home, 'toolkit'));
  const settings = join(home, 'settings.json');
  const raw = '{"packages":[{"source":"./toolkit","extensions":[]}]}';
  writeFileSync(settings, raw);
  succeeds(run('--install'));
  assert.equal(readFileSync(settings, 'utf8'), raw);
});

test('invalid settings and symlinked settings are never replaced', (t) => {
  const { home, env, run } = sandbox(t);
  env.PI_CODING_AGENT_DIR = home;
  const settings = join(home, 'settings.json');
  for (const raw of ['{', '[]', '{"packages":{}}']) {
    writeFileSync(settings, raw);
    assert.equal(run('--install').status, 1);
    assert.equal(readFileSync(settings, 'utf8'), raw);
  }
  const target = join(home, 'other.json');
  rmSync(settings);
  writeFileSync(target, '{}');
  symlinkSync(target, settings);
  assert.equal(run('--install').status, 1);
  assert.equal(readFileSync(target, 'utf8'), '{}');
  assert.equal(readFileSync(settings, 'utf8'), '{}');
});
