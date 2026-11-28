import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { initRun } from '../lib/task-manager-core.mjs';
import { moveRule, permissionSync, repoKey } from '../lib/task-manager-permissions.mjs';
import { main } from '../task-manager-ledger.mjs';

const ORIGIN_SSH = 'git@github.com:Owner/App.git';
const ORIGIN_HTTPS = 'https://github.com/owner/app';

function temp() {
  return mkdtempSync(path.join(tmpdir(), 'task-manager-perms-'));
}

/** A git clone at `dir` with this origin, which ignores the local settings unless `ignore` is false. */
function clone(dir, origin, { ignore = true } = {}) {
  mkdirSync(dir, { recursive: true });
  spawnSync('git', ['init', '-q', dir]);
  if (origin) spawnSync('git', ['-C', dir, 'remote', 'add', 'origin', origin]);
  // `!` undoes a global ignore of this machine (Claude Code can add one), so the test does not depend on it.
  writeFileSync(path.join(dir, '.gitignore'), ignore ? '.claude/settings.local.json\n' : '!.claude/settings.local.json\n');
  return dir;
}

function settings(dir, value, name = 'settings.local.json') {
  mkdirSync(path.join(dir, '.claude'), { recursive: true });
  writeFileSync(path.join(dir, '.claude', name), typeof value === 'string' ? value : JSON.stringify(value));
}

const readLocal = (dir) => JSON.parse(readFileSync(path.join(dir, '.claude', 'settings.local.json'), 'utf8'));

function runIn(root, checkout, title) {
  initRun(root, { title, checkout, request: 'do it', layers: [{ task: 't', source: 's', tier: 'M', tierReason: 'r', dependsOn: [] }], date: '2026-11-28' });
}

/** A runs root with runs in clones A and B (same repository) and in C (another repository). */
function world() {
  const base = temp();
  const root = path.join(base, 'runs');
  mkdirSync(root);
  const a = clone(path.join(base, 'app-a'), ORIGIN_SSH);
  const b = clone(path.join(base, 'app-b'), ORIGIN_HTTPS);
  const other = clone(path.join(base, 'tool'), 'git@github.com:owner/tool.git');
  runIn(root, a, 'one');
  runIn(root, b, 'two');
  runIn(root, other, 'three');
  return { base, root, a, b, other };
}

const of = (result, dir) => result.clones.find((c) => c.checkout === dir);

test('P1. repoKey matches the SSH and the HTTPS URL of one repository, and moveRule keeps a longer path', () => {
  assert.equal(repoKey('git@github.com:Owner/App.git'), 'github.com/owner/app');
  assert.equal(repoKey('https://github.com/owner/app'), 'github.com/owner/app');
  assert.equal(repoKey('ssh://git@github.com:22/owner/app.git/'), 'github.com/owner/app');
  assert.equal(repoKey('/srv/git/app.git'), '/srv/git/app');
  assert.equal(moveRule('Bash(git -C /x/app show HEAD)', '/x/app', '/y/app-b'), 'Bash(git -C /y/app-b show HEAD)');
  assert.equal(moveRule('Read(//x/app/**)', '/x/app', '/y/b'), 'Read(//y/b/**)');
  // The path of another clone that only starts with the same text is not this clone's path.
  assert.equal(moveRule('Bash(ls /x/app-2)', '/x/app', '/y/b'), 'Bash(ls /x/app-2)');
});

test('P2. the check lists what one clone permits and another does not, with the path of that clone, and writes nothing', () => {
  const { root, a, b, other } = world();
  settings(a, { permissions: { allow: ['Bash(gh pr *)', `Bash(git -C ${a} show HEAD)`, 'Bash(rm -rf build)'], additionalDirectories: [path.join(a, '..', 'shared')] } });
  settings(b, { permissions: { allow: ['Bash(git fetch *)'], deny: ['Bash(rm -rf build)'] } });
  settings(other, { permissions: { allow: ['Bash(npm publish)'] } });

  const result = permissionSync(root, { checkout: b });
  assert.equal(result.repo, 'github.com/owner/app');
  assert.deepEqual(result.clones.map((c) => c.checkout).sort(), [a, b].sort(), 'a clone of another repository is never compared');
  assert.equal(result.inSync, false);
  assert.deepEqual(of(result, b).missing, [
    { rule: 'Bash(gh pr *)', from: [a] },
    { rule: `Bash(git -C ${b} show HEAD)`, from: [a] },
  ]);
  assert.deepEqual(of(result, b).denied, [{ rule: 'Bash(rm -rf build)', from: [a] }], 'a deny rule of the clone wins');
  assert.deepEqual(of(result, b).missingDirectories, [{ directory: path.join(a, '..', 'shared'), from: [a] }]);
  assert.deepEqual(of(result, a).missing, [{ rule: 'Bash(git fetch *)', from: [b] }]);
  assert.equal(result.written, undefined);
  assert.deepEqual(readLocal(b), { permissions: { allow: ['Bash(git fetch *)'], deny: ['Bash(rm -rf build)'] } }, 'a check writes nothing');
});

test('P3. --write adds the missing rules to each clone, keeps every other key, and a second run has nothing to do', () => {
  const { base, root, a, b } = world();
  const c = clone(path.join(base, 'app-c'), ORIGIN_SSH);
  settings(a, { model: 'x', permissions: { allow: ['Bash(gh pr *)'], defaultMode: 'acceptEdits' } });
  settings(b, { permissions: { allow: ['Bash(git fetch *)'] } });

  const result = permissionSync(root, { checkout: a, clones: [c], write: true });
  assert.equal(result.inSync, true);
  assert.deepEqual(result.refused, []);
  assert.deepEqual(result.written.sort(), [a, b, c].map((d) => path.join(d, '.claude', 'settings.local.json')).sort());
  assert.deepEqual(readLocal(a), { model: 'x', permissions: { allow: ['Bash(gh pr *)', 'Bash(git fetch *)'], defaultMode: 'acceptEdits' } });
  assert.deepEqual(readLocal(b).permissions.allow, ['Bash(git fetch *)', 'Bash(gh pr *)']);
  assert.deepEqual(readLocal(c).permissions.allow.sort(), ['Bash(gh pr *)', 'Bash(git fetch *)']);

  const again = permissionSync(root, { checkout: a, clones: [c], write: true });
  assert.equal(again.inSync, true);
  assert.deepEqual(again.written, []);
});

test('P4. a rule of the user settings is in every clone already, and a named folder of another repository is skipped', () => {
  const { base, root, a, b, other } = world();
  const userDir = path.join(base, 'user');
  mkdirSync(userDir);
  writeFileSync(path.join(userDir, 'settings.json'), JSON.stringify({ permissions: { allow: ['Bash(gh pr *)'] } }));
  settings(a, { permissions: { allow: ['Bash(gh pr *)'] } });

  const result = permissionSync(root, { checkout: b, clones: [other, path.join(base, 'gone')], userDir });
  assert.equal(result.inSync, true);
  assert.deepEqual(result.skipped, [
    { checkout: other, reason: 'another repository, or no origin remote' },
    { checkout: path.join(base, 'gone'), reason: 'the folder does not exist' },
  ]);
});

test('P5. a write never goes to a file that git does not ignore, nor to a clone whose settings are not valid JSON', () => {
  const { base, root, a, b } = world();
  const open = clone(path.join(base, 'app-open'), ORIGIN_SSH, { ignore: false });
  const bad = clone(path.join(base, 'app-bad'), ORIGIN_SSH);
  settings(a, { permissions: { allow: ['Bash(gh pr *)'] } });
  settings(bad, '{ not json');

  const result = permissionSync(root, { checkout: a, clones: [open, bad], write: true });
  assert.equal(result.inSync, false);
  assert.deepEqual(result.written, [path.join(b, '.claude', 'settings.local.json')]);
  assert.deepEqual(result.refused.map((r) => r.checkout).sort(), [bad, open].sort());
  assert.match(result.refused.find((r) => r.checkout === open).reason, /git does not ignore/);
  assert.match(of(result, bad).error, /not valid JSON/);
  assert.equal(existsSync(path.join(open, '.claude', 'settings.local.json')), false);
  assert.equal(readFileSync(path.join(bad, '.claude', 'settings.local.json'), 'utf8'), '{ not json');
});

test('P6. a checkout with no origin has no clones; the CLI refuses --write in a session with no terminal', () => {
  const base = temp();
  const root = path.join(base, 'runs');
  mkdirSync(root);
  const lone = clone(path.join(base, 'lone'), null);
  const result = permissionSync(root, { checkout: lone });
  assert.equal(result.repo, null);
  assert.equal(result.inSync, true);

  const env = { TASK_MANAGER_RUNS: root, CLAUDE_CONFIG_DIR: path.join(base, 'user') };
  const read = main(['permissions', '--checkout', lone], env);
  assert.equal(read.code, 0);
  assert.equal(JSON.parse(read.stdout).inSync, true);
  const unwatched = main(['permissions', '--checkout', lone, '--write'], { ...env, TASK_MANAGER_NO_TERMINAL: '1' });
  assert.equal(unwatched.code, 1);
  assert.match(unwatched.stderr, /no terminal cannot add permissions/);
  assert.equal(main(['permissions', '--checkout', 'relative/path'], env).code, 1);
  assert.equal(main(['permissions'], env).code, 1);
});
