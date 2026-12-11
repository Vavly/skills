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
 * A plugin cannot set a status line, and not every client runs one, so the numbers are optional.
 * The hooks of the plugin give the second source, which needs no setup: `StopFailure` with
 * `error: rate_limit` records a limit hit, and the Notification types `quota_auto_resume_*`
 * record that Claude Code continued (or did not) after the reset. They go to
 * `<runs root>/usage-events.jsonl`. With no numbers, the gate still stops new work after a hit,
 * until the window resets. The only fault is `bad_config`: settings that cannot be used.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import * as path from 'node:path';
import process from 'node:process';
import { configPath } from './task-manager-notify.mjs';

export const GATE_DEFAULTS = { threshold: 90, maxAgeSeconds: 600 };
/** The listener waits this long after the reset, so that the new window is surely open. */
export const RESUME_MARGIN_SECONDS = 300;
/** The reasons of a fault: the gate is on, and its settings cannot be used. */
export const GATE_FAULTS = ['bad_config'];
/** The length of the 5-hour window. With no numbers, a hit resets at the latest this long after it. */
export const WINDOW_SECONDS = 5 * 3600;
/**
 * How long a hit counts for a live turn. The orchestrator runs the gate from a turn whose last
 * model request worked, so the API answers now: an older hit is over. A recent hit is an agent
 * that stopped at the limit a moment ago, while the orchestrator still worked.
 */
export const LIVE_HIT_SECONDS = 120;

const defaultFile = (root) => path.join(root, 'rate-limits.json');
export const eventsFile = (root) => path.join(root, 'usage-events.jsonl');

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
  bad_config: 'the usageGate settings in config.json cannot be used. Run /task-manager usage-gate to see them, and correct them.',
};

/**
 * The numbers that a status line saved: `{ numbers }`, or `{ none: <why> }`. Old numbers come
 * with `none` too, and still give the window: its reset time is a fact also when the percent is old.
 */
function readNumbers(file, nowSeconds, maxAgeSeconds) {
  if (!existsSync(file)) return { none: 'no status line saved the usage numbers' };
  let data;
  try {
    data = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return { none: 'the file of the usage numbers is not valid JSON' };
  }
  const pct = finite(data?.rate_limits?.five_hour?.used_percentage);
  const resets = finite(data?.rate_limits?.five_hour?.resets_at);
  const captured = finite(data?.captured_at);
  if (pct === null || resets === null || captured === null) return { none: 'the file has no 5-hour percent, reset time or capture time' };
  const numbers = {
    fiveHourPct: pct,
    resetsAt: localTime(resets),
    resetsAtSeconds: resets,
    ...(finite(data?.rate_limits?.seven_day?.used_percentage) !== null ? { sevenDayPct: data.rate_limits.seven_day.used_percentage } : {}),
    ageSeconds: nowSeconds - captured,
  };
  if (nowSeconds - captured > maxAgeSeconds) return { none: `the usage numbers are ${nowSeconds - captured} s old; the limit is ${maxAgeSeconds} s`, numbers };
  return { numbers };
}

/** The events that the hooks recorded, oldest first. A line that does not parse is skipped. */
export function readUsageEvents(root) {
  let text;
  try {
    text = readFileSync(eventsFile(root), 'utf8');
  } catch {
    return [];
  }
  const events = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const event = JSON.parse(line);
      if (event && typeof event.event === 'string' && finite(event.at) !== null) events.push(event);
    } catch {
      // A torn line from a write that a crash cut. The other lines still count.
    }
  }
  return events;
}

/** True when Claude Code reports that the window reset after this time, with one of `kinds`. */
export function resumedAfter(root, atSeconds, kinds = ['auto_resume_fired', 'auto_resume_stale']) {
  return readUsageEvents(root).some((e) => kinds.includes(e.event) && e.at > atSeconds);
}

/**
 * The latest limit hit whose window did not reset yet: `{ at, resetsAtSeconds, estimated }`, or
 * `null`. The reset is the reset of the numbers when their window holds the hit. Else it is the
 * latest time possible: the hit plus 5 hours (`estimated`). A hit is over at its reset, and when
 * Claude Code reports that it continued after the hit, or that the limit reset in a sleep.
 */
function activeHit(root, nowSeconds, numbers, live) {
  const hits = readUsageEvents(root).filter((e) => e.event === 'limit_hit');
  if (!hits.length) return null;
  const at = hits[hits.length - 1].at;
  if (live && nowSeconds - at > LIVE_HIT_SECONDS) return null;
  if (resumedAfter(root, at)) return null;
  const known = numbers && numbers.resetsAtSeconds > at && numbers.resetsAtSeconds <= at + WINDOW_SECONDS + 60;
  const resetsAtSeconds = known ? numbers.resetsAtSeconds : at + WINDOW_SECONDS;
  if (resetsAtSeconds <= nowSeconds) return null;
  return { at, resetsAtSeconds, estimated: !known };
}

/**
 * The gate: `{ ok, reason, threshold, ... }`.
 * - `ok: true`: `off`; `below_threshold`; `new_window` (the window of the numbers reset);
 *   `no_numbers` (no current numbers: no stop before the limit, only after a hit).
 * - `ok: false`: `limit_hit` (a hook recorded a hit, and its window did not reset yet);
 *   `near_limit` (the numbers are at the threshold); `bad_config` (a fault, with `fix`).
 * `limit_hit` and `near_limit` give `resetsAtSeconds` and `resumeAt`.
 * `live` (the default) is the call of a running turn: a hit counts only for `LIVE_HIT_SECONDS`.
 * The listener gives `live: false`: it needs the hit until its reset, for its wake time.
 */
export function usageGate(root, { now = Date.now(), live = true } = {}) {
  const config = readGateConfig(root);
  if (config === null) return { ok: true, reason: 'off', note: 'the usage gate is off: /task-manager usage-gate on turns it on' };
  if (config.error) return { ok: false, reason: 'bad_config', error: config.error, fix: FIXES.bad_config };
  const { file, threshold, maxAgeSeconds } = config;
  const base = { threshold, file };
  const nowSeconds = Math.floor(now / 1000);
  const read = readNumbers(file, nowSeconds, maxAgeSeconds);
  const hit = activeHit(root, nowSeconds, read.numbers, live);
  if (hit) {
    return {
      ok: false,
      reason: 'limit_hit',
      ...base,
      ...(read.numbers ?? {}),
      hitAt: localTime(hit.at),
      hitAtSeconds: hit.at,
      resetsAt: localTime(hit.resetsAtSeconds),
      resetsAtSeconds: hit.resetsAtSeconds,
      estimated: hit.estimated,
      resumeAt: localTime(hit.resetsAtSeconds + RESUME_MARGIN_SECONDS),
    };
  }
  if (read.none) return { ok: true, reason: 'no_numbers', ...base, ...(read.numbers ?? {}), note: read.none };
  const { numbers } = read;
  // The saved window ended: a new window started, and the status line saves its numbers at its
  // next refresh. Nobody worked in the new window before this moment, so new work can start.
  if (numbers.resetsAtSeconds <= nowSeconds) return { ok: true, reason: 'new_window', ...base, ...numbers };
  if (numbers.fiveHourPct >= threshold) {
    return { ok: false, reason: 'near_limit', ...base, ...numbers, resumeAt: localTime(numbers.resetsAtSeconds + RESUME_MARGIN_SECONDS) };
  }
  return { ok: true, reason: 'below_threshold', ...base, ...numbers };
}

const EVENT_OF_NOTIFICATION = {
  quota_auto_resume_fired: 'auto_resume_fired',
  quota_auto_resume_stale: 'auto_resume_stale',
  quota_auto_resume_disabled: 'auto_resume_disabled',
};

/**
 * The hook of the plugin: record a limit hit (`StopFailure` with `error: rate_limit`), or what
 * Claude Code did at the reset (Notification `quota_auto_resume_*`), in `usage-events.jsonl`.
 * Only while the gate is on. It never throws: a hook must not disturb the session.
 */
export function recordUsageEvent(root, input, { now = Date.now() } = {}) {
  try {
    let data;
    try {
      data = JSON.parse(input);
    } catch {
      return { recorded: false, reason: 'the input is not JSON' };
    }
    const config = readGateConfig(root);
    if (config === null || config.error) return { recorded: false, reason: 'the usage gate is off' };
    let event = null;
    if (data?.hook_event_name === 'StopFailure' && data.error === 'rate_limit') event = 'limit_hit';
    if (data?.hook_event_name === 'Notification') event = EVENT_OF_NOTIFICATION[data.notification_type] ?? null;
    if (event === null) return { recorded: false, reason: 'not a usage event' };
    const details = [data.error_details, data.last_assistant_message, data.message].filter((v) => typeof v === 'string' && v.trim()).join(' | ');
    const line = {
      ts: new Date(now).toISOString(),
      at: Math.floor(now / 1000),
      event,
      session: typeof data.session_id === 'string' ? data.session_id : null,
      ...(details ? { details: details.slice(0, 300) } : {}),
    };
    mkdirSync(root, { recursive: true });
    appendFileSync(eventsFile(root), `${JSON.stringify(line)}\n`);
    return { recorded: true, event };
  } catch (error) {
    return { recorded: false, reason: String(error?.message ?? error) };
  }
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
