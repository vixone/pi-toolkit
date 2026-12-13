#!/usr/bin/env bash
set -euo pipefail

case "$#:${1:-}" in
  0:|1:--dry-run) mode=preview ;;
  1:--install) mode=install ;;
  1:--help|1:-h) echo 'Usage: ./install.sh [--dry-run | --install]'; exit 0 ;;
  *) echo 'Usage: ./install.sh [--dry-run | --install]' >&2; exit 2 ;;
esac

root="$(cd -- "$(dirname -- "$0")" && pwd -P)"
node --input-type=module - "$root" "$mode" <<'JS'
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const [root, mode] = process.argv.slice(2);
const expandHome = path => path.replace(/^~(?=$|\/)/, homedir());
const dir = resolve(expandHome(process.env.PI_CODING_AGENT_DIR || '~/.pi/agent'));
const settings = join(dir, 'settings.json');

function loadSettings() {
  let stat;
  try { stat = lstatSync(settings); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (stat && !stat.isFile()) throw new Error('Settings must be a regular file, not a symlink.');
  const raw = stat ? readFileSync(settings, 'utf8') : undefined;
  return { raw, permissions: stat === undefined ? 0o600 : stat.mode & 0o777 };
}

function localPath(entry) {
  const source = typeof entry === 'string' ? entry : entry?.source;
  if (typeof source !== 'string') return undefined;
  try {
    if (source.startsWith('file://')) return realpathSync(fileURLToPath(source));
    if (source.split('/')[0].includes(':')) return undefined;
    return realpathSync(resolve(dir, expandHome(source)));
  } catch { return undefined; }
}

try {
  const { raw, permissions } = loadSettings();
  const data = raw === undefined ? {} : JSON.parse(raw);
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Expected a settings object.');
  if ('packages' in data && !Array.isArray(data.packages)) throw new Error('Expected packages to be an array.');
  const packages = data.packages ?? [];
  if (packages.some(entry => localPath(entry) === root)) {
    console.log(`Already registered in ${settings}: ${root}`);
  } else if (mode === 'preview') {
    console.log(`Would register ${root} in ${settings}. Re-run with --install to apply.`);
  } else {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const staging = mkdtempSync(join(dir, '.pi-toolkit-'));
    try {
      const next = join(staging, 'settings.json');
      data.packages = [...packages, root];
      writeFileSync(next, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
      chmodSync(next, permissions);
      if (loadSettings().raw !== raw) throw new Error('Settings changed during installation; retry.');
      renameSync(next, settings);
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
    console.log(`Registered ${root} in ${settings}`);
  }
} catch (error) {
  console.error(`pi-toolkit: ${settings}: ${error.message}`);
  process.exitCode = 1;
}
JS
