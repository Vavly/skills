/**
 * The usage gate: before a run starts new work, check how much of the 5-hour usage window of the
 * user's plan is used. A full window stops every agent in the middle of its work.
 *
 * The session cannot read `/usage`. The status line of Claude Code gets the numbers as JSON on
 * stdin (`rate_limits.five_hour` and `rate_limits.seven_day`, each with `used_percentage` and
 * `resets_at` in Unix seconds). `statusLine` saves them to a file, and the gate reads that file.
 *
 * The settings are in `<runs root>/config.json`, which belongs to one user on one machine. They
 * are set one time for all runs (`/task-manager usage-gate`), never by a run:
 *   { "usageGate": { "enabled": true, "threshold": 90, "maxAgeSeconds": 600, "file": "<path>" } }
 * With no `usageGate` key, or with `"enabled": false`, the gate is off.
 *
 * The data file: { "captured_at": <Unix seconds>, "rate_limits": { "five_hour": {...}, ... } }.
 *
 * With the gate on, no data is a fault of the setup (`no_data`, `stale`, `bad_config`): the
 * orchestrator stops new work and tells the user what to fix. It never guesses a number.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import * as path from 'node:path';
import process from 'node:process';
import { configPath } from './task-manager-notify.mjs';

export const GATE_DEFAULTS = { threshold: 90, maxAgeSeconds: 600 };
/** The listener waits this long after the reset, so that the new window is surely open. */
export const RESUME_MARGIN_SECONDS = 300;
/** The reasons of a fault: the gate is on, and it has no number that it can use. */
export const GATE_FAULTS = ['no_data', 'stale', 'bad_config'];

const defaultFile = (root) => path.join(root, 'rate-limits.json');

function expandHome(value) {
  return value === '~' || value.startsWith('~/') ? path.join(homedir(), value.slice(1)) : value;
}

function readConfigFile(root) {
  const config = configPath(root);
  if (!existsSync(config)) return { parsed: {} };
  try {
    const parsed = JSON.parse(readFileSync(config, 'utf8'));
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return { error: `${config} is not a JSON object` };
    return { parsed };
  } catch {
    return { error: `${config} is not valid JSON` };
  }
}

/**
 * The `usageGate` settings, on or off: `{ error }` when they cannot be used, else
 * `{ enabled, file, threshold, maxAgeSeconds }`. With no key: `enabled: false` and the defaults.
 */
export function readGateSettings(root) {
  const config = configPath(root);
  const { parsed, error } = readConfigFile(root);
  if (error) return { error };
  const given = parsed.usageGate ?? null;
  if (given !== null && (typeof given !== 'object' || Array.isArray(given))) return { error: `"usageGate" in ${config} must be an object` };
  const value = given ?? {};
  if (value.enabled !== undefined && typeof value.enabled !== 'boolean') return { error: `"usageGate.enabled" in ${config} must be true or false` };
  const threshold = value.threshold ?? GATE_DEFAULTS.threshold;
  if (typeof threshold !== 'number' || !(threshold > 0 && threshold <= 100)) {
    return { error: `"usageGate.threshold" in ${config} must be a percent above 0 and at most 100` };
  }
  const maxAgeSeconds = value.maxAgeSeconds ?? GATE_DEFAULTS.maxAgeSeconds;
  if (typeof maxAgeSeconds !== 'number' || !(maxAgeSeconds > 0)) {
    return { error: `"usageGate.maxAgeSeconds" in ${config} must be a number of seconds above 0` };
  }
  if (value.file !== undefined && (typeof value.file !== 'string' || value.file.trim() === '')) {
    return { error: `"usageGate.file" in ${config} must be a path, as text` };
  }
  const file = value.file === undefined ? defaultFile(root) : expandHome(value.file);
  // A relative path would depend on the folder of each session.
  if (!path.isAbsolute(file)) return { error: `"usageGate.file" in ${config} must be an absolute path, or start with ~/` };
  return { enabled: given !== null && value.enabled !== false, file, threshold, maxAgeSeconds };
}

/** The settings of a gate that is on: `null` when it is off, `{ error }`, or the settings. */
export function readGateConfig(root) {
  const settings = readGateSettings(root);
  if (settings.error) {
    // A broken file is a fault only for a user who turned the gate on, or may have.
    const { parsed } = readConfigFile(root);
    return parsed && (parsed.usageGate === undefined || parsed.usageGate?.enabled === false) ? null : settings;
  }
  if (!settings.enabled) return null;
  const { file, threshold, maxAgeSeconds } = settings;
  return { file, threshold, maxAgeSeconds };
}

/**
 * Turn the gate on or off for every later run, and keep every other setting of config.json.
 * The orchestrator never calls it in a run: only the user's `/task-manager usage-gate` does.
 */
export function writeGateSettings(root, { enable, threshold }) {
  const config = configPath(root);
  const { parsed, error } = readConfigFile(root);
  if (error) throw new Error(`${error}; correct it by hand first`);
  if (threshold !== undefined && !(Number.isFinite(threshold) && threshold > 0 && threshold <= 100)) {
    throw new Error(`--threshold must be a percent above 0 and at most 100; got ${JSON.stringify(threshold)}`);
  }
  const old = parsed.usageGate && typeof parsed.usageGate === 'object' && !Array.isArray(parsed.usageGate) ? parsed.usageGate : {};
  const next = { ...parsed, usageGate: { ...old, enabled: enable, ...(threshold !== undefined ? { threshold } : {}) } };
  mkdirSync(root, { recursive: true });
  const tmp = `${config}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`);
  renameSync(tmp, config);
  return readGateSettings(root);
}

const pad = (n) => String(n).padStart(2, '0');

/** A time of this machine, as `YYYY-MM-DD HH:MM`, for the user. */
export function localTime(seconds) {
  const d = new Date(seconds * 1000);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

const finite = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null);

/** What to fix for each fault. The orchestrator gives this text to the user. */
const FIXES = {
  no_data:
    'no status line saved the usage numbers. Set the statusLine of the README ("The usage gate"), or point usageGate.file at the file of your own status line, and keep one Claude Code session open where the status line shows.',
  stale:
    'the saved usage numbers are old: no status line saved them in the last minutes. Check that a Claude Code session with the status line is open, and that the status line shows the numbers.',
  bad_config: 'the usageGate settings in config.json cannot be used. Run /task-manager usage-gate to see them, and correct them.',
};

/**
 * The gate: `{ ok, reason, threshold, ... }`. `ok` is true for `off`, `below_threshold` and
 * `new_window`. `near_limit`: no new work until the reset; it gives `resetsAtSeconds`. A fault
 * (`GATE_FAULTS`): no new work, and the user fixes the setup with the text in `fix`.
 */
export function usageGate(root, { now = Date.now() } = {}) {
  const config = readGateConfig(root);
  if (config === null) return { ok: true, reason: 'off', note: 'the usage gate is off: /task-manager usage-gate on turns it on' };
  if (config.error) return { ok: false, reason: 'bad_config', error: config.error, fix: FIXES.bad_config };
  const { file, threshold, maxAgeSeconds } = config;
  const base = { threshold, file };
  const fault = (reason, note, extra = {}) => ({ ok: false, reason, ...base, ...extra, note, fix: FIXES[reason] });
  if (!existsSync(file)) return fault('no_data', 'the file does not exist');
  let data;
  try {
    data = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return fault('no_data', 'the file is not valid JSON');
  }
  const nowSeconds = Math.floor(now / 1000);
  const pct = finite(data?.rate_limits?.five_hour?.used_percentage);
  const resets = finite(data?.rate_limits?.five_hour?.resets_at);
  const captured = finite(data?.captured_at);
  if (pct === null || resets === null || captured === null) return fault('no_data', 'the file has no 5-hour percent, reset time or capture time');
  const numbers = {
    fiveHourPct: pct,
    resetsAt: localTime(resets),
    resetsAtSeconds: resets,
    ...(finite(data?.rate_limits?.seven_day?.used_percentage) !== null ? { sevenDayPct: data.rate_limits.seven_day.used_percentage } : {}),
    ageSeconds: nowSeconds - captured,
  };
  if (nowSeconds - captured > maxAgeSeconds) return fault('stale', `the numbers are ${nowSeconds - captured} s old; the limit is ${maxAgeSeconds} s`, { ...numbers, maxAgeSeconds });
  // The saved window ended: a new window started, and the status line saves its numbers at its
  // next refresh. Nobody worked in the new window before this moment, so new work can start.
  if (resets <= nowSeconds) return { ok: true, reason: 'new_window', ...base, ...numbers };
  if (pct >= threshold) return { ok: false, reason: 'near_limit', ...base, ...numbers, resumeAt: localTime(resets + RESUME_MARGIN_SECONDS) };
  return { ok: true, reason: 'below_threshold', ...base, ...numbers };
}

function windowText(label, window, withDate) {
  const pct = finite(window?.used_percentage);
  if (pct === null) return '';
  const resets = finite(window?.resets_at);
  // The 5-hour window resets today or tonight: the hour is enough. The weekly window needs its date.
  return resets === null ? `${label} ${Math.round(pct)}%` : `${label} ${Math.round(pct)}% (resets ${localTime(resets).slice(withDate ? 5 : 11)})`;
}

/** Two values of `resets_at` within this many seconds name the same window. */
const SAME_WINDOW_SECONDS = 60;

/**
 * One window (`five_hour` or `seven_day`) to save. Every open session runs the status line, and
 * an idle session gives the numbers of its last request, which can be hours old. Use in a window
 * only grows, so a lower percent for the same window is old data: keep the saved one.
 */
function mergeWindow(saved, given, nowSeconds) {
  const savedPct = finite(saved?.used_percentage);
  const savedReset = finite(saved?.resets_at);
  if (savedPct === null || savedReset === null || savedReset <= nowSeconds) return given;
  const givenPct = finite(given?.used_percentage);
  if (givenPct === null) return saved;
  const givenReset = finite(given?.resets_at);
  // A later reset is a new window: its numbers replace the old ones.
  if (givenReset !== null && givenReset > savedReset + SAME_WINDOW_SECONDS) return given;
  // An earlier reset is an older window, from a session that is idle since then.
  if (givenReset !== null && givenReset < savedReset - SAME_WINDOW_SECONDS) return saved;
  return givenPct >= savedPct ? given : saved;
}

function mergeLimits(file, limits, nowSeconds) {
  let saved = null;
  try {
    saved = JSON.parse(readFileSync(file, 'utf8'))?.rate_limits ?? null;
  } catch {
    saved = null;
  }
  if (!saved || typeof saved !== 'object') return limits;
  const merged = { ...limits };
  for (const key of ['five_hour', 'seven_day']) {
    const value = mergeWindow(saved[key], limits[key], nowSeconds);
    if (value !== undefined) merged[key] = value;
  }
  return merged;
}

/**
 * The status line: save `rate_limits` of the status line JSON for the gate, and give one short
 * line to show. It never throws: a status line that fails shows nothing at all.
 */
export function statusLine(root, input, { now = Date.now() } = {}) {
  let limits = null;
  try {
    limits = JSON.parse(input)?.rate_limits ?? null;
  } catch {
    limits = null;
  }
  if (limits && typeof limits === 'object') {
    try {
      // Save also while the gate is off: the data is then ready when the user turns it on.
      const settings = readGateSettings(root);
      const file = settings.error ? defaultFile(root) : settings.file;
      limits = mergeLimits(file, limits, Math.floor(now / 1000));
      mkdirSync(path.dirname(file), { recursive: true });
      // Write a new file and rename it: the gate must never read half a file.
      const tmp = `${file}.${process.pid}.tmp`;
      writeFileSync(tmp, `${JSON.stringify({ captured_at: Math.floor(now / 1000), rate_limits: limits })}\n`);
      renameSync(tmp, file);
    } catch {
      // The line still shows. The gate then finds old data, and says `stale`.
    }
  }
  const parts = [windowText('5h', limits?.five_hour, false), windowText('week', limits?.seven_day, true)].filter(Boolean);
  return parts.length ? parts.join(' · ') : 'usage: n/a';
}
