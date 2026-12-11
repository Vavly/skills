import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { localTime, readGateConfig, readGateSettings, statusLine, usageGate, writeGateSettings } from '../lib/task-manager-usage-gate.mjs';
import { addEventCommand, initRun, listenUsage, setRun } from '../lib/task-manager-core.mjs';
import { main, statusLineCommand, usageListenerCommand } from '../task-manager-ledger.mjs';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'task-manager-ledger.mjs');
const NOW = Date.UTC(2026, 11, 11, 10, 0, 0);
const NOW_S = NOW / 1000;

function tempRoot() {
  return mkdtempSync(path.join(tmpdir(), 'task-manager-gate-'));
}

function config(root, value) {
  writeFileSync(path.join(root, 'config.json'), typeof value === 'string' ? value : JSON.stringify(value));
}

function data(file, { pct = 28, resets = NOW_S + 3600, captured = NOW_S - 30, week } = {}) {
  const limits = { five_hour: { used_percentage: pct, resets_at: resets } };
  if (week !== undefined) limits.seven_day = { used_percentage: week, resets_at: NOW_S + 86400 };
  writeFileSync(file, JSON.stringify({ captured_at: captured, rate_limits: limits }));
}

test('G1. with no config file, and with a config file that has no usageGate key, the gate is off and lets the work start', () => {
  const root = tempRoot();
  assert.equal(readGateConfig(root), null);
  assert.deepEqual([usageGate(root, { now: NOW }).ok, usageGate(root, { now: NOW }).reason], [true, 'off']);
  config(root, { notify: { desktop: true } });
  const result = usageGate(root, { now: NOW });
  assert.equal(result.ok, true);
  assert.equal(result.reason, 'off');
  // The gate is off, so it must not read a data file that happens to exist.
  data(path.join(root, 'rate-limits.json'), { pct: 99 });
  assert.equal(usageGate(root, { now: NOW }).reason, 'off');
});

test('G2. usageGate {} turns the gate on with threshold 90, a 600 s age limit and the file in the runs root; enabled false turns it off', () => {
  const root = tempRoot();
  config(root, { usageGate: {} });
  assert.deepEqual(readGateConfig(root), { file: path.join(root, 'rate-limits.json'), threshold: 90, maxAgeSeconds: 600 });
  config(root, { usageGate: { enabled: false, threshold: 80 } });
  assert.equal(readGateConfig(root), null);
  assert.equal(usageGate(root, { now: NOW }).reason, 'off');
  assert.equal(readGateSettings(root).threshold, 80);
});

test('G3. a bad usageGate setting gives bad_config with the reason, and never ok', () => {
  const cases = [
    ['{not json', /is not valid JSON/],
    [{ usageGate: true }, /must be an object/],
    [{ usageGate: [] }, /must be an object/],
    [{ usageGate: { threshold: 0 } }, /threshold/],
    [{ usageGate: { threshold: 101 } }, /threshold/],
    [{ usageGate: { threshold: '70' } }, /threshold/],
    [{ usageGate: { maxAgeSeconds: 0 } }, /maxAgeSeconds/],
    [{ usageGate: { file: '' } }, /must be a path/],
    [{ usageGate: { file: 'state/rate-limits.json' } }, /absolute path/],
    [{ usageGate: { enabled: 'yes' } }, /true or false/],
  ];
  assert.equal(cases.length, 10);
  for (const [value, reason] of cases) {
    const root = tempRoot();
    config(root, value);
    const result = usageGate(root, { now: NOW });
    assert.equal(result.ok, false, JSON.stringify(value));
    assert.equal(result.reason, 'bad_config', JSON.stringify(value));
    assert.match(result.error, reason);
    assert.match(result.fix, /config\.json/);
  }
});

test('G4. no file, a file that is not JSON, and a file with no 5-hour percent give the fault no_data, with what to fix', () => {
  const root = tempRoot();
  config(root, { usageGate: {} });
  const file = path.join(root, 'rate-limits.json');
  const missing = usageGate(root, { now: NOW });
  assert.equal(missing.reason, 'no_data');
  assert.equal(missing.ok, false);
  assert.match(missing.fix, /statusLine/);
  writeFileSync(file, '{half');
  assert.equal(usageGate(root, { now: NOW }).reason, 'no_data');
  writeFileSync(file, JSON.stringify({ captured_at: NOW_S, rate_limits: { seven_day: { used_percentage: 10 } } }));
  assert.equal(usageGate(root, { now: NOW }).reason, 'no_data');
  writeFileSync(file, JSON.stringify({ rate_limits: { five_hour: { used_percentage: 10, resets_at: NOW_S + 60 } } }));
  const noCapture = usageGate(root, { now: NOW });
  assert.equal(noCapture.reason, 'no_data');
  assert.equal(noCapture.ok, false);
});

test('G5. below the threshold the work starts, and the result gives the numbers', () => {
  const root = tempRoot();
  config(root, { usageGate: {} });
  data(path.join(root, 'rate-limits.json'), { pct: 69.9, week: 41 });
  const result = usageGate(root, { now: NOW });
  assert.equal(result.ok, true);
  assert.equal(result.reason, 'below_threshold');
  assert.equal(result.fiveHourPct, 69.9);
  assert.equal(result.sevenDayPct, 41);
  assert.equal(result.ageSeconds, 30);
  assert.equal(result.resetsAt, localTime(NOW_S + 3600));
});

test('G6. at the threshold and above, the gate stops the work and gives the resume time: the reset plus 5 minutes', () => {
  const root = tempRoot();
  config(root, { usageGate: {} });
  const file = path.join(root, 'rate-limits.json');
  for (const pct of [90, 95]) {
    data(file, { pct });
    const result = usageGate(root, { now: NOW });
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'near_limit');
    assert.equal(result.resumeAt, localTime(NOW_S + 3600 + 300));
  }
  data(file, { pct: 89.9 });
  assert.equal(usageGate(root, { now: NOW }).reason, 'below_threshold');
  // With no reset time in the file, nothing can wake the run: a fault, not a number to guess.
  writeFileSync(file, JSON.stringify({ captured_at: NOW_S, rate_limits: { five_hour: { used_percentage: 95 } } }));
  const noReset = usageGate(root, { now: NOW });
  assert.equal(noReset.ok, false);
  assert.equal(noReset.reason, 'no_data');
});

test('G7. the threshold of the config applies', () => {
  const root = tempRoot();
  config(root, { usageGate: { threshold: 25 } });
  data(path.join(root, 'rate-limits.json'), { pct: 28 });
  assert.equal(usageGate(root, { now: NOW }).reason, 'near_limit');
  config(root, { usageGate: { threshold: 30 } });
  assert.equal(usageGate(root, { now: NOW }).reason, 'below_threshold');
});

test('G8. old data is the fault stale; data of a window that already reset is a new window, where work can start', () => {
  const root = tempRoot();
  config(root, { usageGate: { maxAgeSeconds: 600 } });
  const file = path.join(root, 'rate-limits.json');
  data(file, { pct: 10, captured: NOW_S - 601 });
  const old = usageGate(root, { now: NOW });
  assert.equal(old.ok, false);
  assert.equal(old.reason, 'stale');
  data(file, { pct: 10, captured: NOW_S - 600 });
  assert.equal(usageGate(root, { now: NOW }).reason, 'below_threshold');
  assert.match(old.fix, /status line/);
  // The orchestrator wakes at the reset before the status line saves the new window.
  data(file, { pct: 100, resets: NOW_S - 1, captured: NOW_S - 10 });
  const reset = usageGate(root, { now: NOW });
  assert.equal(reset.ok, true);
  assert.equal(reset.reason, 'new_window');
});

test('G9. usageGate.file takes an absolute path or a path from ~/', () => {
  const root = tempRoot();
  const own = path.join(tempRoot(), 'mine.json');
  config(root, { usageGate: { file: own } });
  data(own, { pct: 50 });
  assert.equal(usageGate(root, { now: NOW }).reason, 'below_threshold');
  config(root, { usageGate: { file: '~/some/where.json' } });
  assert.equal(readGateConfig(root).file, path.join(homedir(), 'some/where.json'));
});

test('G10. the status line saves the rate limits with the capture time, and the gate reads them', () => {
  const root = tempRoot();
  config(root, { usageGate: {} });
  const input = JSON.stringify({
    model: { id: 'x' },
    rate_limits: { five_hour: { used_percentage: 28.4, resets_at: NOW_S + 3600 }, seven_day: { used_percentage: 41, resets_at: NOW_S + 86400 } },
  });
  const line = statusLine(root, input, { now: NOW });
  assert.match(line, /^5h 28% \(resets \d\d:\d\d\) · week 41% \(resets \d\d-\d\d \d\d:\d\d\)$/);
  const saved = JSON.parse(readFileSync(path.join(root, 'rate-limits.json'), 'utf8'));
  assert.equal(saved.captured_at, NOW_S);
  assert.equal(saved.rate_limits.five_hour.used_percentage, 28.4);
  assert.equal(usageGate(root, { now: NOW + 1000 }).reason, 'below_threshold');
  // No temporary file stays behind.
  assert.deepEqual(readdirSync(root).sort(), ['config.json', 'rate-limits.json']);
});

test('G11. the status line writes to usageGate.file, also while the gate is off, and with no setting to the runs root', () => {
  const root = tempRoot();
  const own = path.join(tempRoot(), 'nested', 'limits.json');
  config(root, { usageGate: { file: own } });
  statusLine(root, JSON.stringify({ rate_limits: { five_hour: { used_percentage: 5, resets_at: NOW_S + 60 } } }), { now: NOW });
  assert.equal(existsSync(own), true);
  assert.equal(existsSync(path.join(root, 'rate-limits.json')), false);
  const off = tempRoot();
  statusLine(off, JSON.stringify({ rate_limits: { five_hour: { used_percentage: 5, resets_at: NOW_S + 60 } } }), { now: NOW });
  assert.equal(existsSync(path.join(off, 'rate-limits.json')), true);
  const disabled = tempRoot();
  const ownOff = path.join(tempRoot(), 'off.json');
  config(disabled, { usageGate: { enabled: false, file: ownOff } });
  statusLine(disabled, JSON.stringify({ rate_limits: { five_hour: { used_percentage: 5, resets_at: NOW_S + 60 } } }), { now: NOW });
  assert.equal(existsSync(ownOff), true);
});

test('G12. the status line never fails: bad input, no rate limits, and a runs root it cannot use each give a line and write no file', () => {
  const root = tempRoot();
  assert.equal(statusLine(root, 'not json', { now: NOW }), 'usage: n/a');
  assert.equal(statusLine(root, JSON.stringify({ model: {} }), { now: NOW }), 'usage: n/a');
  assert.equal(statusLine(root, '', { now: NOW }), 'usage: n/a');
  assert.deepEqual(readdirSync(root), []);
  assert.deepEqual(statusLineCommand('{}', { TASK_MANAGER_RUNS: 'relative/root' }), { code: 0, stdout: 'usage: n/a' });
  // A file in the place of the folder: the write fails, and the line still shows.
  const blocked = tempRoot();
  writeFileSync(path.join(blocked, 'file'), '');
  config(blocked, { usageGate: { file: path.join(blocked, 'file', 'limits.json') } });
  assert.equal(statusLine(blocked, JSON.stringify({ rate_limits: { five_hour: { used_percentage: 5 } } }), { now: NOW }), '5h 5%');
});

test('G14. an idle session cannot lower the saved percent of the same window: use in a window only grows', () => {
  const root = tempRoot();
  config(root, { usageGate: { threshold: 70 } });
  const file = path.join(root, 'rate-limits.json');
  const line = (pct, resets, week) =>
    JSON.stringify({ rate_limits: { five_hour: { used_percentage: pct, resets_at: resets }, seven_day: { used_percentage: week, resets_at: NOW_S + 86400 } } });
  const saved = () => JSON.parse(readFileSync(file, 'utf8')).rate_limits;
  statusLine(root, line(85, NOW_S + 3600, 50), { now: NOW });
  // The idle session writes later, with old numbers of the same window (its reset is 30 s off).
  assert.equal(statusLine(root, line(20, NOW_S + 3630, 30), { now: NOW + 60_000 }), `5h 85% (resets ${localTime(NOW_S + 3600).slice(11)}) · week 50% (resets ${localTime(NOW_S + 86400).slice(5)})`);
  assert.equal(saved().five_hour.used_percentage, 85);
  assert.equal(saved().seven_day.used_percentage, 50);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).captured_at, NOW_S + 60);
  assert.equal(usageGate(root, { now: NOW + 61_000 }).reason, 'near_limit');
  // A higher percent of the same window replaces it.
  statusLine(root, line(90, NOW_S + 3600, 55), { now: NOW + 120_000 });
  assert.equal(saved().five_hour.used_percentage, 90);
  // A later reset is a new window: its lower percent replaces the old one.
  statusLine(root, line(3, NOW_S + 3600 + 18000, 55), { now: NOW + 180_000 });
  assert.equal(saved().five_hour.used_percentage, 3);
  // A session idle since the last window gives that window again, with a high percent: it is older.
  statusLine(root, line(95, NOW_S - 600, 55), { now: NOW + 240_000 });
  assert.equal(saved().five_hour.used_percentage, 3);
  assert.equal(usageGate(root, { now: NOW + 241_000 }).reason, 'below_threshold');
  // A saved window that already reset never holds a new number back.
  writeFileSync(file, JSON.stringify({ captured_at: NOW_S, rate_limits: { five_hour: { used_percentage: 99, resets_at: NOW_S - 10 } } }));
  statusLine(root, line(4, NOW_S + 3600, 10), { now: NOW });
  assert.equal(saved().five_hour.used_percentage, 4);
});

test('G13. the CLI: usage-gate prints one JSON line, and statusline reads stdin and exits 0', () => {
  const root = tempRoot();
  const off = main(['usage-gate'], { TASK_MANAGER_RUNS: root });
  assert.equal(off.code, 0);
  assert.equal(JSON.parse(off.stdout).check.reason, 'off');
  assert.equal(JSON.parse(off.stdout).settings.enabled, false);
  config(root, { usageGate: {} });
  const input = JSON.stringify({ rate_limits: { five_hour: { used_percentage: 12, resets_at: Math.floor(Date.now() / 1000) + 3600 } } });
  const run = spawnSync(process.execPath, [CLI, 'statusline'], { input, env: { ...process.env, TASK_MANAGER_RUNS: root }, encoding: 'utf8' });
  assert.equal(run.status, 0);
  assert.match(run.stdout, /^5h 12% \(resets \d\d:\d\d\)\n$/);
  const gate = spawnSync(process.execPath, [CLI, 'usage-gate'], { env: { ...process.env, TASK_MANAGER_RUNS: root }, encoding: 'utf8' });
  assert.equal(gate.status, 0);
  assert.equal(JSON.parse(gate.stdout).check.reason, 'below_threshold');
  assert.match(main(['nothing'], { TASK_MANAGER_RUNS: root }).stderr, /usage-gate.*statusline/);
});

test('S1. usage-gate --enable and --disable change only the usageGate key, keep its other settings, and check the data', () => {
  const root = tempRoot();
  config(root, { notify: { desktop: true }, usageGate: { file: '~/x.json', maxAgeSeconds: 300 } });
  const env = { TASK_MANAGER_RUNS: root };
  const on = JSON.parse(main(['usage-gate', '--enable', '--threshold', '85'], env).stdout);
  assert.equal(on.settings.enabled, true);
  assert.equal(on.settings.threshold, 85);
  // Turning it on checks the data at once: here no status line saved any.
  assert.equal(on.check.reason, 'no_data');
  const saved = JSON.parse(readFileSync(path.join(root, 'config.json'), 'utf8'));
  assert.deepEqual(saved, { notify: { desktop: true }, usageGate: { file: '~/x.json', maxAgeSeconds: 300, enabled: true, threshold: 85 } });
  const off = JSON.parse(main(['usage-gate', '--disable'], env).stdout);
  assert.equal(off.settings.enabled, false);
  assert.equal(off.settings.threshold, 85);
  assert.equal(off.check.reason, 'off');
  // On again with no --threshold keeps the threshold.
  assert.equal(JSON.parse(main(['usage-gate', '--enable'], env).stdout).settings.threshold, 85);
});

test('S2. usage-gate refuses bad flags, a bad threshold, a broken config.json, and any change in a session with no terminal', () => {
  const root = tempRoot();
  const env = { TASK_MANAGER_RUNS: root };
  const refusals = [
    [['usage-gate', '--enable', '--disable'], /not both/],
    [['usage-gate', '--threshold', '80'], /goes with --enable/],
    [['usage-gate', '--enable', '--threshold', '0'], /percent/],
    [['usage-gate', '--enable', '--threshold', 'high'], /percent/],
  ];
  assert.equal(refusals.length, 4);
  for (const [args, reason] of refusals) {
    const out = main(args, env);
    assert.equal(out.code, 1, args.join(' '));
    assert.match(out.stderr, reason);
  }
  assert.equal(existsSync(path.join(root, 'config.json')), false);
  const noTerminal = main(['usage-gate', '--enable'], { ...env, TASK_MANAGER_NO_TERMINAL: '1' });
  assert.match(noTerminal.stderr, /no terminal/);
  assert.equal(existsSync(path.join(root, 'config.json')), false);
  config(root, '{broken');
  assert.match(main(['usage-gate', '--enable'], env).stderr, /correct it by hand/);
  assert.equal(readFileSync(path.join(root, 'config.json'), 'utf8'), '{broken');
  // A first write makes the runs root when it does not exist yet.
  const fresh = path.join(tempRoot(), 'runs');
  assert.equal(writeGateSettings(fresh, { enable: true }).enabled, true);
});

function newRunIn(root) {
  const layers = [{ task: 'task 1', source: '#1', tier: 'M', tierReason: 'feature work', dependsOn: [] }];
  return initRun(root, { title: 'Usage listener', checkout: '/Users/someone/app', request: 'do it', layers, date: '2026-12-11' }).id;
}

/** A clock that the test moves. */
function clock(start) {
  const c = { t: start };
  c.now = () => c.t;
  return c;
}

test('L1. the listener arms at the threshold, and ends at the reset plus 5 minutes, not before', async () => {
  const root = tempRoot();
  config(root, { usageGate: {} });
  const file = path.join(root, 'rate-limits.json');
  const id = newRunIn(root);
  const c = clock(NOW);
  data(file, { pct: 40 });
  let ended = null;
  const listening = listenUsage(root, id, { pollMs: 5, now: c.now }).then((value) => (ended = value));
  await new Promise((done) => setTimeout(done, 30));
  assert.equal(ended, null, 'the listener ended below the threshold');
  data(file, { pct: 92, captured: NOW_S });
  await new Promise((done) => setTimeout(done, 30));
  // The limit hits: the status line can stop, and the data gets old. The armed listener must wait on.
  c.t = NOW + 3600_000 + 299_000;
  await new Promise((done) => setTimeout(done, 30));
  assert.equal(ended, null, 'the listener ended before the reset plus the margin');
  c.t = NOW + 3600_000 + 300_000;
  assert.deepEqual(await listening, { reason: 'reset', armed: true, fiveHourPct: 92, resetsAt: localTime(NOW_S + 3600) });
});

test('L1b. a window that jumps past the threshold between two saves still wakes the run at its reset, unarmed', async () => {
  const root = tempRoot();
  config(root, { usageGate: {} });
  const file = path.join(root, 'rate-limits.json');
  const id = newRunIn(root);
  const c = clock(NOW);
  // The last save says 87%. Then the limit hits, and no save says more.
  data(file, { pct: 87, captured: NOW_S });
  let ended = null;
  const listening = listenUsage(root, id, { pollMs: 5, now: c.now }).then((value) => (ended = value));
  await new Promise((done) => setTimeout(done, 30));
  // The data gets old while everything waits at the limit. The watched window is still a fact.
  c.t = NOW + 3000_000;
  await new Promise((done) => setTimeout(done, 30));
  assert.equal(ended, null, `the listener ended before the reset: ${JSON.stringify(ended)}`);
  c.t = NOW + 3600_000 + 300_000;
  assert.deepEqual(await listening, { reason: 'reset', armed: false, fiveHourPct: 87, resetsAt: localTime(NOW_S + 3600) });
});

test('L1c. only a newer live listener supersedes a listener: not a resume event, not a dead marker, not an older listener', async () => {
  const root = tempRoot();
  config(root, { usageGate: {} });
  data(path.join(root, 'rate-limits.json'), { pct: 95, resets: Math.floor(Date.now() / 1000) + 3600, captured: Math.floor(Date.now() / 1000) });
  const id = newRunIn(root);
  const markers = path.join(root, id, 'usage-listeners');
  const wait = (ms) => new Promise((done) => setTimeout(done, ms));
  let first = null;
  const listening = listenUsage(root, id, { pollMs: 5 }).then((value) => (first = value));
  await wait(30);
  assert.equal(readdirSync(markers).length, 1, 'a running listener has one marker');
  // A session with no terminal resumes the run: it writes a resume event, and starts no listener.
  addEventCommand(root, id, { type: 'resume', summary: 'a session with no terminal' });
  // A newer marker of a process that is dead: a session that crashed.
  writeFileSync(path.join(markers, `${Date.now() + 1000}-999999-1`), JSON.stringify({ pid: 999999, lstart: null, started: Date.now() + 1000 }));
  await wait(30);
  assert.equal(first, null, `the listener ended with no newer live listener: ${JSON.stringify(first)}`);
  // A newer listener starts, in this session or in another one: it watches from now on.
  let second = null;
  const newer = listenUsage(root, id, { pollMs: 5 }).then((value) => (second = value));
  assert.deepEqual(await listening, { reason: 'superseded' });
  await wait(30);
  assert.equal(second, null, `the newer listener ended: ${JSON.stringify(second)}`);
  setRun(root, id, [['state', 'finished']]);
  assert.deepEqual(await newer, { reason: 'run_finished' });
  // Each listener removes its own marker when it ends; the dead marker stays for no one to read.
  const left = readdirSync(markers);
  assert.equal(left.length, 1);
  assert.match(left[0], /-999999-1$/);
});

test('L2. with no window to watch, no data ends the listener only after it lasts maxAgeSeconds; bad settings end it at once', async () => {
  const root = tempRoot();
  config(root, { usageGate: { maxAgeSeconds: 600 } });
  const file = path.join(root, 'rate-limits.json');
  const id = newRunIn(root);
  const c = clock(NOW);
  let ended = null;
  const listening = listenUsage(root, id, { pollMs: 5, now: c.now }).then((value) => (ended = value));
  await new Promise((done) => setTimeout(done, 30));
  c.t = NOW + 599_000;
  await new Promise((done) => setTimeout(done, 30));
  assert.equal(ended, null, 'a short gap ended the listener');
  c.t = NOW + 600_000;
  const missing = await listening;
  assert.equal(missing.reason, 'no_data');
  assert.match(missing.fix, /statusLine/);
  // A gap that ends in time is no fault: the data comes back before the grace is over.
  const c2 = clock(NOW);
  ended = null;
  const again = listenUsage(root, id, { pollMs: 5, now: c2.now }).then((value) => (ended = value));
  await new Promise((done) => setTimeout(done, 30));
  c2.t = NOW + 500_000;
  data(file, { pct: 10, resets: NOW_S + 3600, captured: NOW_S + 500 });
  await new Promise((done) => setTimeout(done, 30));
  c2.t = NOW + 1200_000;
  await new Promise((done) => setTimeout(done, 30));
  assert.equal(ended, null, `the listener ended on a gap that closed: ${JSON.stringify(ended)}`);
  c2.t = NOW + 3600_000 + 300_000;
  assert.equal((await again).reason, 'reset');
  config(root, { usageGate: { threshold: 'x' } });
  assert.equal((await listenUsage(root, id, { pollMs: 5, now: () => NOW })).reason, 'bad_config');
});

test('L3. the listener ends with off when the user turns the gate off, with run_finished, and with timeout', async () => {
  const root = tempRoot();
  const id = newRunIn(root);
  assert.deepEqual(await listenUsage(root, id, { pollMs: 5, now: () => NOW }), { reason: 'off' });
  config(root, { usageGate: {} });
  data(path.join(root, 'rate-limits.json'), { pct: 10 });
  const c = clock(NOW);
  const timedOut = await listenUsage(root, id, { pollMs: 5, timeoutMs: 20, now: () => (c.t += 5) });
  assert.deepEqual(timedOut, { reason: 'timeout' });
  // The user turns the gate off while the listener waits below the threshold.
  data(path.join(root, 'rate-limits.json'), { pct: 10 });
  const waiting = listenUsage(root, id, { pollMs: 5, now: () => NOW });
  setTimeout(() => config(root, { usageGate: { enabled: false } }), 20);
  assert.deepEqual(await waiting, { reason: 'off' });
  setRun(root, id, [['state', 'finished']]);
  assert.deepEqual(await listenUsage(root, id, { pollMs: 5, now: () => NOW }), { reason: 'run_finished' });
});

test('L4. the CLI: usage-listener needs --run, refuses a bad timeout, and prints one JSON line', async () => {
  const root = tempRoot();
  const id = newRunIn(root);
  const env = { TASK_MANAGER_RUNS: root };
  assert.match((await usageListenerCommand([], env)).stderr, /--run is required/);
  assert.match((await usageListenerCommand(['--run', id, '--timeout', '-1'], env)).stderr, /--timeout/);
  const ok = await usageListenerCommand(['--run', id], env);
  assert.equal(ok.code, 0);
  assert.equal(JSON.parse(ok.stdout).reason, 'off');
  const run = spawnSync(process.execPath, [CLI, 'usage-listener', '--run', id], { env: { ...process.env, ...env }, encoding: 'utf8' });
  assert.equal(run.status, 0);
  assert.equal(JSON.parse(run.stdout).reason, 'off');
});
