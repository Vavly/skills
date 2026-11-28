import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { initRun } from '../lib/task-manager-core.mjs';
import { directoryOf, moveRule, permissionSync, repoKey } from '../lib/task-manager-permissions.mjs';
import { main } from '../task-manager-ledger.mjs';

const ORIGIN_SSH = 'git@github.com:Owner/App.git';
const ORIGIN_HTTPS = 'https://github.com/owner/app';

/** A real path: the command prints the real path of each clone, and on macOS the temp folder is under a symlink. */
function temp() {
  return realpathSync(mkdtempSync(path.join(tmpdir(), 'task-manager-perms-')));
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
  assert.equal(repoKey('/srv/git/App.git'), 'file:/srv/git/App.git', 'a local path keeps its case and its name');
  assert.equal(repoKey('../up.git', '/one/app'), 'file:/one/up.git');
  assert.notEqual(repoKey('../up.git', '/one/app'), repoKey('../up.git', '/two/app'), 'a relative origin is relative to its clone');
  assert.equal(directoryOf('~/runs', '/c', '/home/me'), '/home/me/runs');
  assert.equal(directoryOf('../shared', '/x/app', '/home/me'), '/x/shared');
  assert.equal(moveRule('Bash(cat /x/link/f /x/app/g)', ['/x/app', '/x/link'], '/y/b'), 'Bash(cat /y/b/f /y/b/g)');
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
    { checkout: other, reason: 'a clone of another repository' },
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

test('P7. a ~ or a relative additional directory means the same folder in every clone, not a folder of the current directory', () => {
  const { base, root, a, b } = world();
  const home = path.join(base, 'home');
  settings(a, { permissions: { additionalDirectories: ['~/runs', '../shared', 'docs'] } });
  settings(b, { permissions: { additionalDirectories: [path.join(home, 'runs')] } });

  const result = permissionSync(root, { checkout: b, home, write: true });
  assert.deepEqual(result.proposedDirectories, [], 'nothing is left to propose after the write');
  assert.deepEqual(result.written, [path.join(b, '.claude', 'settings.local.json')]);
  assert.deepEqual(readLocal(b).permissions.additionalDirectories, [path.join(home, 'runs'), path.join(base, 'shared'), path.join(b, 'docs')]);
  assert.equal(result.inSync, true);
});

test('P8. a symlink to a clone is the same clone, and a subfolder of a clone is not a clone', () => {
  const { base, root, a, b } = world();
  const link = path.join(base, 'b-link');
  symlinkSync(b, link);
  runIn(root, link, 'four');
  mkdirSync(path.join(a, 'packages', 'web'), { recursive: true });
  runIn(root, path.join(a, 'packages', 'web'), 'five');
  settings(a, { permissions: { allow: [`Bash(git -C ${a} show HEAD)`] } });
  settings(b, { permissions: { allow: [`Bash(git -C ${link} log)`] } });

  const result = permissionSync(root, { checkout: link, write: true });
  assert.equal(result.checkout, b);
  assert.deepEqual(result.clones.map((c) => c.checkout).sort(), [a, b].sort());
  assert.deepEqual(result.written.sort(), [a, b].map((d) => path.join(d, '.claude', 'settings.local.json')).sort());
  // b names itself through the link: the same rule with its real path is not missing there.
  assert.deepEqual(readLocal(b).permissions.allow, [`Bash(git -C ${link} log)`, `Bash(git -C ${b} show HEAD)`]);
  assert.deepEqual(readLocal(a).permissions.allow, [`Bash(git -C ${a} show HEAD)`, `Bash(git -C ${a} log)`]);
  assert.equal(existsSync(path.join(a, 'packages', 'web', '.claude')), false);
  assert.equal(result.inSync, true);
});

test('P9. a rule that any clone denies goes to no clone, and the proposal lists every item that a write adds', () => {
  const { base, root, a, b } = world();
  const c = clone(path.join(base, 'app-c'), ORIGIN_SSH);
  settings(a, { permissions: { allow: ['Bash(rm -rf build)', 'Bash(gh pr *)', `Read(/${a}/**)`], additionalDirectories: ['/data'] } });
  settings(b, { permissions: { allow: [], ask: ['Bash(git push *)'] } });
  settings(c, { permissions: { deny: ['Bash(rm -rf build)'] } });

  const result = permissionSync(root, { checkout: b, clones: [c] });
  assert.deepEqual(of(result, b).denied, [{ rule: 'Bash(rm -rf build)', from: [a] }]);
  assert.deepEqual(result.proposed, [
    { rule: 'Bash(gh pr *)', from: [a], to: [b, c] },
    { rule: `Read(/${a}/**)`, from: [a], to: [b, c] },
  ]);
  assert.deepEqual(result.proposedDirectories, [{ directory: '/data', from: [a], to: [b, c] }]);

  permissionSync(root, { checkout: b, clones: [c], write: true });
  assert.deepEqual(readLocal(b).permissions, { allow: ['Bash(gh pr *)', `Read(/${b}/**)`], ask: ['Bash(git push *)'], additionalDirectories: ['/data'] });
  assert.deepEqual(readLocal(c).permissions.deny, ['Bash(rm -rf build)'], 'a deny rule stays');
  assert.equal(readLocal(c).permissions.allow.includes('Bash(rm -rf build)'), false);
});

test('P10. an unreadable settings path is an error, not a crash; a symlinked file is never replaced; the mode of a file stays', () => {
  const { base, root, a, b } = world();
  const dirAsFile = clone(path.join(base, 'app-dir'), ORIGIN_SSH);
  mkdirSync(path.join(dirAsFile, '.claude', 'settings.local.json'), { recursive: true });
  const linked = clone(path.join(base, 'app-linked'), ORIGIN_SSH);
  mkdirSync(path.join(linked, '.claude'));
  writeFileSync(path.join(base, 'real.json'), '{}');
  symlinkSync(path.join(base, 'real.json'), path.join(linked, '.claude', 'settings.local.json'));
  settings(a, { permissions: { allow: ['Bash(gh pr *)'] } });
  settings(b, { env: { TOKEN: 'x' } });
  // A file that holds secrets keeps its mode after the write.
  spawnSync('chmod', ['600', path.join(b, '.claude', 'settings.local.json')]);

  const result = permissionSync(root, { checkout: a, clones: [dirAsFile, linked], write: true });
  assert.match(of(result, dirAsFile).error, /cannot read/);
  assert.match(result.refused.find((r) => r.checkout === linked).reason, /symlink/);
  assert.equal(readFileSync(path.join(base, 'real.json'), 'utf8'), '{}');
  assert.deepEqual(result.written, [path.join(b, '.claude', 'settings.local.json')]);
  assert.equal(statSync(path.join(b, '.claude', 'settings.local.json')).mode & 0o777, 0o600);
  assert.deepEqual(readLocal(b), { env: { TOKEN: 'x' }, permissions: { allow: ['Bash(gh pr *)'] } });
  assert.deepEqual(result.proposed, [], 'a blocked clone gets no proposal: a yes cannot change it');
  assert.equal(result.inSync, false);
});

test('P11. the CLI writes with several --clone flags, and resume.checkouts is a source of clones', () => {
  const { base, root, a } = world();
  const c = clone(path.join(base, 'app-c'), ORIGIN_SSH);
  const d = clone(path.join(base, 'app-d'), ORIGIN_SSH);
  const e = clone(path.join(base, 'app-e'), ORIGIN_SSH);
  writeFileSync(path.join(root, 'config.json'), JSON.stringify({ resume: { checkouts: [e] } }));
  settings(e, { permissions: { allow: ['Bash(gh run view *)'] } });
  const env = { TASK_MANAGER_RUNS: root, CLAUDE_CONFIG_DIR: path.join(base, 'user') };

  const out = main(['permissions', '--checkout', a, '--clone', c, '--clone', d, '--write'], env);
  assert.equal(out.code, 0, out.stderr);
  const result = JSON.parse(out.stdout);
  assert.equal(result.inSync, true);
  assert.equal(result.written.length, 4, 'a, b, c and d get the rule of e');
  assert.deepEqual(readLocal(d).permissions.allow, ['Bash(gh run view *)']);
});

test('P12. a link to a missing settings file is still a link, and a deny rule of the user goes to no clone', () => {
  const { base, root, a, b } = world();
  const dangling = clone(path.join(base, 'app-dangling'), ORIGIN_SSH);
  mkdirSync(path.join(dangling, '.claude'));
  symlinkSync(path.join(base, 'no-such.json'), path.join(dangling, '.claude', 'settings.local.json'));
  const userDir = path.join(base, 'user');
  mkdirSync(userDir);
  writeFileSync(path.join(userDir, 'settings.json'), JSON.stringify({ permissions: { deny: ['Bash(curl *)'] } }));
  settings(a, { permissions: { allow: ['Bash(gh pr *)', 'Bash(curl *)'] } });

  const result = permissionSync(root, { checkout: a, clones: [dangling], userDir, write: true });
  assert.match(of(result, dangling).blocked, /symlink/);
  assert.deepEqual(result.refused.map((r) => r.checkout), [dangling]);
  assert.equal(lstatSync(path.join(dangling, '.claude', 'settings.local.json')).isSymbolicLink(), true);
  assert.deepEqual(readLocal(b).permissions.allow, ['Bash(gh pr *)']);
  assert.deepEqual(of(result, b).denied, [{ rule: 'Bash(curl *)', from: [a] }]);
});
