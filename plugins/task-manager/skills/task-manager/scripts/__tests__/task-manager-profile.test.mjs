import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { addDecision, initRun, readRun, setRun } from '../lib/task-manager-core.mjs';
import { lint, profileInfo, profileSnapshot, profileWrite, repoSlug, shaOf } from '../lib/task-manager-profile.mjs';
import { main } from '../task-manager-ledger.mjs';

const PROFILE = '# Task-manager profile\n\n## Project\n\n- Repository: `owner/app`\n\n## Commands\n\n- Package manager: pnpm\n';

function temp() {
  return realpathSync(mkdtempSync(path.join(tmpdir(), 'task-manager-profile-')));
}

function clone(dir, origin) {
  mkdirSync(dir, { recursive: true });
  spawnSync('git', ['init', '-q', dir]);
  if (origin) spawnSync('git', ['-C', dir, 'remote', 'add', 'origin', origin]);
  return dir;
}

function runIn(root, checkout, title) {
  return initRun(root, { title, checkout, request: 'do it', layers: [{ task: 't', source: 's', tier: 'M', tierReason: 'r', dependsOn: [] }], date: '2026-11-28' }).id;
}

/** A runs root with one run in clone A and one in clone B, two clones of one repository. */
function world() {
  const base = temp();
  const root = path.join(base, 'runs');
  mkdirSync(root);
  const a = clone(path.join(base, 'app-a'), 'git@github.com:owner/app.git');
  const b = clone(path.join(base, 'app-b'), 'https://github.com/owner/app');
  const runA = runIn(root, a, 'one');
  const runB = runIn(root, b, 'two');
  return { base, root, a, b, runA, runB };
}

function file(base, name, text) {
  const p = path.join(base, name);
  writeFileSync(p, text);
  return p;
}

test('R1. every clone of one repository reads one repository profile, and the old profile of each clone is listed for an import', () => {
  const { base, root, a, b } = world();
  mkdirSync(path.join(a, '.claude'));
  writeFileSync(path.join(a, '.claude', 'task-manager.md'), PROFILE);

  const before = profileInfo(root, { checkout: a });
  assert.equal(before.repo, 'github.com/owner/app');
  assert.equal(before.file, path.join(root, 'profiles', 'github.com_owner_app', 'profile.md'));
  assert.equal(before.exists, false);
  assert.equal(before.sha, 'none');
  assert.deepEqual(before.checkoutFiles, [{ checkout: a, file: path.join(a, '.claude', 'task-manager.md'), sha: shaOf(PROFILE), same: false, error: null }]);

  const written = profileWrite(root, { checkout: a, source: file(base, 'p.md', PROFILE), expect: 'none', summary: 'import from app-a' });
  assert.equal(written.changed, true);
  const fromB = profileInfo(root, { checkout: b });
  assert.equal(fromB.file, before.file, 'clone B reads the same file');
  assert.equal(fromB.sha, shaOf(PROFILE));
  assert.equal(fromB.checkoutFiles[0].same, true);
  assert.equal(repoSlug('file:/srv/My App.git'), 'file_srv_My_App.git');
});

test('R2. a write that does not start from the current version is refused, so a change of another clone is never lost', () => {
  const { base, root, a, b } = world();
  profileWrite(root, { checkout: a, source: file(base, 'v1.md', PROFILE), expect: 'none', summary: 'first' });
  const v1 = shaOf(PROFILE);
  const v2text = `${PROFILE}\n## Lessons\n\n- from a\n`;
  profileWrite(root, { checkout: a, source: file(base, 'v2.md', v2text), expect: v1, summary: 'lesson of a', run: '2026-11-28-one' });
  // Clone B read v1 before A wrote v2.
  assert.throws(() => profileWrite(root, { checkout: b, source: file(base, 'v3.md', `${PROFILE}\n- from b\n`), expect: v1, summary: 'b' }), /changed since you read it/);
  assert.equal(readFileSync(profileInfo(root, { checkout: b }).file, 'utf8'), v2text);

  const dir = path.join(root, 'profiles', 'github.com_owner_app');
  const history = readFileSync(path.join(dir, 'history.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(history.map((h) => [h.run, h.summary, h.before, h.after]), [
    [null, 'first', 'none', v1],
    ['2026-11-28-one', 'lesson of a', v1, shaOf(v2text)],
  ]);
  assert.equal(readFileSync(path.join(dir, 'versions', `${v1}.md`), 'utf8'), PROFILE, 'the earlier version is kept');
  assert.deepEqual(JSON.parse(readFileSync(path.join(dir, 'repo.json'), 'utf8')), { repo: 'github.com/owner/app' });

  const same = profileWrite(root, { checkout: b, source: file(base, 'v2b.md', v2text), expect: shaOf(v2text), summary: 'no change' });
  assert.equal(same.changed, false);
  assert.equal(readFileSync(path.join(dir, 'history.jsonl'), 'utf8').trim().split('\n').length, 2);
});

test('R3. the repository profile never takes a run section, an empty text or a text with no Project section', () => {
  const { base, root, a } = world();
  const bad = (text) => () => profileWrite(root, { checkout: a, source: file(base, 'bad.md', text), expect: 'none', summary: 's' });
  for (const leak of ['## This run', '## This run (C-1 to C-5)', '## This Run', '   ## this run', '### This run', `<!-- The rules of this run only. They never go into the repository profile. -->`]) {
    assert.throws(bad(`${PROFILE}\n${leak}\n\n- the plan\n`), /belong to the run profile/, leak);
  }
  // A heading that only starts with the same words is a heading of the repository.
  assert.equal(profileWrite(root, { checkout: a, source: file(base, 'ok2.md', `${PROFILE}\n## This running total\n`), expect: 'none', summary: 's' }).changed, true);
  assert.throws(bad('  \n'), /is empty/);
  assert.throws(bad('# Profile\n\n## Commands\n'), /no "## Project" section/);
  assert.throws(() => profileWrite(root, { checkout: a, source: file(base, 'ok.md', PROFILE), expect: 'none', summary: ' ' }), /--summary/);
});

test('R4. the run profile is the repository profile and a "This run" section; a change of the repository profile later does not change it', () => {
  const { base, root, a, b, runA, runB } = world();
  profileWrite(root, { checkout: a, source: file(base, 'p.md', PROFILE), expect: 'none', summary: 'first' });
  const rules = file(base, 'rules.md', '- Read first: the construction plan.\n- Visible checks: C-1 to C-5.\n');
  const snap = profileSnapshot(root, { checkout: a, run: runA, runRules: rules });
  assert.equal(snap.file, path.join(root, runA, 'profile.md'));
  assert.equal(snap.repositorySha, shaOf(PROFILE));
  const text = readFileSync(snap.file, 'utf8');
  assert.ok(text.startsWith(PROFILE.trimEnd()));
  assert.match(text, /\n## This run\n\n<!-- .* -->\n\n- Read first: the construction plan\.\n- Visible checks: C-1 to C-5\.\n$/);

  profileWrite(root, { checkout: a, source: file(base, 'p2.md', `${PROFILE}- more\n`), expect: shaOf(PROFILE), summary: 'later' });
  assert.equal(readFileSync(snap.file, 'utf8'), text, 'a run keeps its rules for its whole life');

  // A new copy with no --run-rules takes the latest repository profile and keeps the run rules.
  const again = profileSnapshot(root, { checkout: a, run: runA });
  const now = readFileSync(again.file, 'utf8');
  assert.ok(now.startsWith(`${PROFILE}- more`));
  assert.match(now, /\n## This run\n\n<!-- .* -->\n\n- Read first: the construction plan\.\n- Visible checks: C-1 to C-5\.\n$/);
  assert.equal(now.match(/## This run/g).length, 1);
  // A run with no run rules gets "none".
  const plain = profileSnapshot(root, { checkout: b, run: runB });
  assert.match(readFileSync(plain.file, 'utf8'), /## This run\n\n<!-- .* -->\n\nnone\n$/);
  assert.throws(() => profileSnapshot(root, { checkout: a, run: runA, runRules: file(base, 'r2.md', '## Other\n') }), /use ### or lower/);
});

test('R5. with no repository profile, a run profile needs --file; with one, --file is refused', () => {
  const { base, root, a, runA } = world();
  assert.throws(() => profileSnapshot(root, { checkout: a, run: runA }), /no repository profile/);
  const derived = profileSnapshot(root, { checkout: a, run: runA, base: file(base, 'derived.md', PROFILE) });
  assert.equal(derived.from, 'file');
  assert.equal(derived.repositorySha, null);
  profileWrite(root, { checkout: a, source: file(base, 'p.md', PROFILE), expect: 'none', summary: 'first' });
  assert.throws(() => profileSnapshot(root, { checkout: a, run: runA, base: file(base, 'derived.md', PROFILE) }), /give no --file/);

  // A checkout with no origin remote has no repository profile, but a run there still gets one.
  const lone = clone(path.join(base, 'lone'), null);
  const loneRun = runIn(root, lone, 'three');
  assert.equal(profileInfo(root, { checkout: lone }).repo, null);
  assert.throws(() => profileWrite(root, { checkout: lone, source: file(base, 'p.md', PROFILE), expect: 'none', summary: 's' }), /no repository profile/);
  assert.equal(profileSnapshot(root, { checkout: lone, run: loneRun, base: file(base, 'derived.md', PROFILE) }).from, 'file');
  // A run of another repository never gets this profile.
  assert.throws(() => profileSnapshot(root, { checkout: a, run: loneRun }), /not a clone of this repository/);
  assert.throws(() => profileSnapshot(root, { checkout: lone, run: runA, base: file(base, 'derived.md', PROFILE) }), /not this checkout/);
});

test('R6. lint warns about an absolute path, and a folder of another repository with the same slug is refused', () => {
  const { root, a } = world();
  assert.deepEqual(lint('- Read first: `README.md`\n- PR URL: `https://github.com/<owner>/<repo>/pull/<N>`\n'), []);
  const warnings = lint('- Read first: the plan (`/Users/me/app/Plan.md`, outside the checkout)\n');
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /^line 1 names the absolute path \/Users\/me\/app\/Plan\.md/);

  const dir = path.join(root, 'profiles', 'github.com_owner_app');
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'repo.json'), JSON.stringify({ repo: 'github.com/owner_app' }));
  assert.throws(() => profileInfo(root, { checkout: a }), /profile folder of github.com\/owner_app/);
});

test('R7. the CLI reads, writes and snapshots; a session with no terminal cannot write; --write and --snapshot together are refused', () => {
  const { base, root, a, runA } = world();
  const env = { TASK_MANAGER_RUNS: root, CLAUDE_CONFIG_DIR: path.join(base, 'user') };
  const p = file(base, 'p.md', PROFILE);
  const info = main(['profile', '--checkout', a], env);
  assert.equal(info.code, 0, info.stderr);
  assert.equal(JSON.parse(info.stdout).sha, 'none');

  const unwatched = main(['profile', '--checkout', a, '--write', '--file', p, '--expect', 'none', '--summary', 's'], { ...env, TASK_MANAGER_NO_TERMINAL: '1' });
  assert.equal(unwatched.code, 1);
  assert.match(unwatched.stderr, /no terminal cannot change the repository profile/);

  const wrote = main(['profile', '--checkout', a, '--write', '--file', p, '--expect', 'none', '--summary', 'import'], env);
  assert.equal(wrote.code, 0, wrote.stderr);
  assert.equal(JSON.parse(wrote.stdout).sha, shaOf(PROFILE));
  assert.equal(main(['profile', '--checkout', a, '--write', '--file', p, '--summary', 'x'], env).code, 1, '--expect is required');

  const snap = main(['profile', '--checkout', a, '--snapshot', '--run', runA], { ...env, TASK_MANAGER_NO_TERMINAL: '1' });
  assert.equal(snap.code, 0, 'a snapshot changes only the run: a resumed session can make one');
  assert.equal(main(['profile', '--checkout', a, '--snapshot', '--write', '--run', runA], env).code, 1);
});

test('R8. a run profile of an earlier version has no "This run" section: a copy with no --run-rules is refused, so its run lines are not lost', () => {
  const { base, root, a, runA } = world();
  profileWrite(root, { checkout: a, source: file(base, 'p.md', PROFILE), expect: 'none', summary: 'first' });
  const old = `${PROFILE}- Read first: the construction plan.\n`;
  writeFileSync(path.join(root, runA, 'profile.md'), old);
  assert.throws(() => profileSnapshot(root, { checkout: a, run: runA }), /no "## This run" section .* give --run-rules/);
  assert.equal(readFileSync(path.join(root, runA, 'profile.md'), 'utf8'), old);

  const env = { TASK_MANAGER_RUNS: root, CLAUDE_CONFIG_DIR: path.join(base, 'user') };
  const out = main(['profile', '--checkout', a, '--snapshot', '--run', runA, '--run-rules', file(base, 'r.md', '- Read first: the construction plan.\n')], env);
  assert.equal(out.code, 0, out.stderr);
  assert.match(readFileSync(path.join(root, runA, 'profile.md'), 'utf8'), /## This run\n\n<!-- .* -->\n\n- Read first: the construction plan\.\n$/);
});

test('R9. a reopen of a finished run records that the profile update must run again', () => {
  const { root, runA } = world();
  addDecision(root, runA, 'Repository profile', 'yes: 2 lessons');
  setRun(root, runA, [['state', 'finished']]);
  setRun(root, runA, [['state', 'paused']]);
  const decisions = readRun(root, runA).run.decisions.filter((d) => d.question === 'Repository profile');
  assert.deepEqual(decisions.map((d) => d.answer), ['yes: 2 lessons', 'reopened: update again'], 'the latest one is the reopen');
  // A change that is not a reopen records nothing.
  setRun(root, runA, [['state', 'active']]);
  assert.equal(readRun(root, runA).run.decisions.length, 2);
});
