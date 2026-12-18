/**
 * Run state of a task-manager run: read, validate, write.
 *
 * Every write to a run folder goes through this module (through `task-manager-ledger.mjs`), so that
 * no agent edits run JSON by hand. `run.json` is written atomically; the logs are JSON Lines and
 * only get new lines. The board column, the blocking layers and the next layer are derived here,
 * never stored, so the skill, `show` and a later admin UI all read one answer.
 *
 * Layout of a run folder (see "Run folder and the ledger" in core.md):
 *   run.json, events.jsonl, questions.jsonl, followups.jsonl, findings/<layer-id>.jsonl
 */
import {
  accessSync,
  appendFileSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { Buffer } from 'node:buffer';
import { homedir } from 'node:os';
import * as path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { configPath, notify, notifyNow } from './task-manager-notify.mjs';
import { GATE_FAULTS, RESUME_MARGIN_SECONDS, localTime, resumedAfter, usageGate } from './task-manager-usage-gate.mjs';

export const SCHEMA = 1;

export const PHASES = [
  'queued',
  'implementing',
  'review',
  'fixing',
  'final_checks',
  'opening_pr',
  'pr_open',
  'merged',
  'delivered',
  'discarded',
];
/**
 * The phase of a layer that the user discarded: the task ends with no outcome. Only `discard`
 * sets it, and only on the user's own ask (hard rule 11 in core.md). It is final: no command
 * changes the layer after it. The layer and its history stay in the run, so no id is given twice.
 */
export const DISCARDED = 'discarded';
/** Phases in which the work of a layer is over: an outcome, or a discard. */
const OVER = new Set(['merged', 'delivered', DISCARDED]);
export const IN_PROGRESS = new Set(['implementing', 'review', 'fixing', 'final_checks', 'opening_pr']);
/** Phases of a layer whose branch can be the base of another layer, or whose work is finished. */
const ANCHOR = new Set(['pr_open', 'merged', 'delivered']);

/**
 * The outcome of a layer. A `pr` layer changes the repository and ends as a pull request. A
 * `report` layer (an investigation, a plan, a debug session, a code execution) changes nothing in
 * the repository: it ends as a reviewed report file in the run folder, at phase `delivered`. An
 * `issue` layer and a `comment` layer are report layers with one more step: after the review of
 * their draft file, and after the user's yes, the orchestrator files the issues, or posts the
 * comment on a pull request. Their `delivery` field records what went out. A layer with no
 * `outcome` key is a `pr` layer: runs made before the key existed stay valid.
 */
export const OUTCOMES = ['pr', 'report', 'issue', 'comment'];
/** Outcomes whose reviewed draft goes out of this machine: `delivered` needs a `delivery` record. */
const SENT_OUTCOMES = new Set(['issue', 'comment']);

/** The outcome of a layer with its article, for a message: "an issue", "a report". */
function aLayer(layer) {
  const outcome = outcomeOf(layer);
  return `${outcome === 'issue' ? 'an' : 'a'} ${outcome} layer`;
}

/** True for every layer that changes nothing in the repository: it follows the report loop. */
export function isReportLike(layer) {
  return outcomeOf(layer) !== 'pr';
}
/** Phases that only a `pr` layer has. */
const PR_PHASES = new Set(['final_checks', 'opening_pr', 'pr_open', 'merged']);

export function outcomeOf(layer) {
  return layer.outcome ?? 'pr';
}

/**
 * The kind of a run. A `stack` run puts each PR on the PR below it. A `tasks`
 * run holds independent tasks, each with its own outcome and no stack. A run.json with no `kind` key is
 * a stack run: runs made before the key existed stay valid at schema 1.
 */
export const KINDS = ['stack', 'tasks'];
export const RUN_STATES = ['active', 'paused', 'finished'];
export const STAGES = ['intake', 'layers', 'restack', 'ci', 'finish'];
export const CI_RESULTS = ['pending', 'pass', 'fail', 'no_e2e'];
export const TIERS = ['S', 'M', 'L'];
export const SEVERITIES = ['blocker', 'should_fix', 'nit'];
export const RULINGS = ['relay', 'closed', 'out_of_scope'];
export const FINDING_STATES = ['open', 'fixed', 'not_fixed', 'closed', 'known_limitation'];
export const EVENT_TYPES = [
  'run_created',
  'run_update',
  'decision',
  'layer_phase',
  'layer_update',
  'report',
  'review',
  'ruling',
  'escalation',
  'final_checks',
  'pr_opened',
  'pr_verified',
  'question',
  'answer',
  'park',
  'unpark',
  'followup',
  'restack',
  'ci_started',
  'ci_result',
  'merge',
  'resume',
  'main_plan',
  'state',
  'discard',
  'note',
];

const RUN_ID = /^[0-9]{4}-[0-9]{2}-[0-9]{2}-[a-z0-9]+(-[a-z0-9]+)*$/;
const LAYER_ID = /^l[1-9][0-9]*$/;
/** A layer's plan file, relative to its run folder. No `..`, no absolute path. */
export const PLAN_PATH = /^plans\/[a-z0-9-]+\.md$/;
/** The report file of a report layer, relative to its run folder. */
export const REPORT_PATH = /^reports\/report-[a-z0-9-]+\.md$/;
export class LedgerError extends Error {}

/** The decision that records the end of "Update the repository profile" in core.md. */
export const PROFILE_DECISION = 'Repository profile';

function fail(message) {
  throw new LedgerError(message);
}

export function now() {
  return new Date().toISOString();
}

/** The folder that holds every run folder: `$TASK_MANAGER_RUNS`, or `~/.task-manager/runs`. */
export function resolveRoot(env = process.env) {
  const given = env.TASK_MANAGER_RUNS;
  if (!given) return path.join(homedir(), '.task-manager', 'runs');
  // A settings file gives the value with no shell, so `~` is not expanded there.
  const value = given === '~' || given.startsWith('~/') ? path.join(homedir(), given.slice(1)) : given;
  // A relative root would land in the current directory: the checkout, where a commit can carry it.
  if (!path.isAbsolute(value)) fail(`TASK_MANAGER_RUNS must be an absolute path; got ${JSON.stringify(given)}`);
  return value;
}

export function assertRunId(id) {
  if (typeof id !== 'string' || !RUN_ID.test(id)) fail(`invalid run id: ${JSON.stringify(id)}`);
  return id;
}

export function assertLayerId(id) {
  if (typeof id !== 'string' || !LAYER_ID.test(id)) fail(`invalid layer id: ${JSON.stringify(id)}`);
  return id;
}

export function slugify(title) {
  const slug = String(title)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/g, '');
  if (!slug) fail('the title must contain at least one letter or digit');
  return slug;
}

function runDir(root, id) {
  return path.join(root, assertRunId(id));
}

// ── Files ────────────────────────────────────────────────────────────────────────────────────────

/** Write a file through a temp file and a rename, so a reader never sees half of it. */
function writeAtomic(file, text) {
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, text);
  renameSync(tmp, file);
}

/** Append one record. If the file ends in a torn line (no newline), start on a new line. */
function appendLine(file, record) {
  mkdirSync(path.dirname(file), { recursive: true });
  let prefix = '';
  if (existsSync(file)) {
    const size = statSync(file).size;
    if (size > 0) {
      const fd = openSync(file, 'r');
      const last = Buffer.alloc(1);
      readSync(fd, last, 0, 1, size - 1);
      closeSync(fd);
      if (last[0] !== 0x0a) prefix = '\n';
    }
  }
  appendFileSync(file, `${prefix}${JSON.stringify(record)}\n`);
}

// ── Lock ─────────────────────────────────────────────────────────────────────────────────────────

const LOCK_WAIT_MS = 10_000;
const LOCK_STALE_MS = 60_000;

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** True when a process with this PID runs. EPERM means it runs under another user. */
function processRuns(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

/**
 * Run `fn` while this process holds the run's lock file. Two `L` commands on one run never
 * interleave their read and write, so no id is given twice and no field is lost. The lock holds
 * the PID of its process. A lock whose process no longer runs, or that is older than
 * LOCK_STALE_MS, is left from a crash and is removed.
 */
function withLock(dir, fn, { needsRun = true } = {}) {
  if (needsRun && !existsSync(path.join(dir, 'run.json'))) fail(`no run ${path.basename(dir)}`);
  const lock = path.join(dir, '.lock');
  const start = Date.now();
  let fd;
  for (;;) {
    try {
      fd = openSync(lock, 'wx');
      writeSync(fd, String(process.pid));
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      let owner;
      let age;
      try {
        owner = Number.parseInt(readFileSync(lock, 'utf8'), 10);
        age = Date.now() - statSync(lock).mtimeMs;
      } catch {
        continue;
      }
      const ownerGone = Number.isInteger(owner) && owner > 0 && !processRuns(owner);
      if (ownerGone || age > LOCK_STALE_MS) {
        rmSync(lock, { force: true });
        continue;
      }
      if (Date.now() - start > LOCK_WAIT_MS) {
        fail(
          `run ${path.basename(dir)} is locked by process ${Number.isInteger(owner) ? owner : '(unknown)'} ` +
            `for ${Math.round(age / 1000)} s; run L commands one at a time, or retry when that process ends`,
        );
      }
      sleep(25);
    }
  }
  try {
    return fn();
  } finally {
    closeSync(fd);
    rmSync(lock, { force: true });
  }
}

/** Run `fn` under the lock of a folder that is not a run folder, for example a repository profile. */
export function withFolderLock(dir, fn) {
  mkdirSync(dir, { recursive: true });
  return withLock(dir, fn, { needsRun: false });
}

/** Run `fn(dir)` under the lock of a run, for a module that writes one file of the run folder. */
export function withRunLock(root, runId, fn) {
  const dir = runDir(root, runId);
  return withLock(dir, () => fn(dir));
}

/** Wrap a command `(root, runId, ...args)` so that it runs under the run's lock. */
function locked(fn) {
  return (root, runId, ...args) => withLock(runDir(root, runId), () => fn(root, runId, ...args));
}

/** Read a JSON Lines file. A line that does not parse is skipped and reported in `errors`. */
export function readJsonl(file, errors = []) {
  if (!existsSync(file)) return [];
  const records = [];
  const lines = readFileSync(file, 'utf8').split('\n');
  lines.forEach((line, index) => {
    if (!line.trim()) return;
    try {
      records.push(JSON.parse(line));
    } catch {
      errors.push(`${path.basename(file)}:${index + 1}: line does not parse, skipped`);
    }
  });
  return records;
}

/** The latest record for each id, in the order each id first appeared. */
export function foldLatest(records) {
  const byId = new Map();
  for (const record of records) {
    const previous = byId.get(record.id);
    byId.set(record.id, previous ? { ...previous, ...record } : record);
  }
  return [...byId.values()];
}

function readRunJson(dir) {
  const file = path.join(dir, 'run.json');
  if (!existsSync(file)) {
    if (existsSync(path.join(dir, 'ledger.md'))) fail('old format: this run has ledger.md and no run.json');
    fail('no run.json in this folder');
  }
  let run;
  try {
    run = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    fail('run.json does not parse');
  }
  if (run === null || typeof run !== 'object' || Array.isArray(run)) fail('run.json is not a JSON object');
  if (run.schema !== SCHEMA) fail(`unsupported schema version ${JSON.stringify(run.schema)}; this helper reads version ${SCHEMA}`);
  if (typeof run.id !== 'string' || typeof run.state !== 'string' || typeof run.checkout !== 'string') {
    fail('run.json has no id, state or checkout');
  }
  if (run.kind !== undefined && !KINDS.includes(run.kind)) fail(`run.json has an unknown kind ${JSON.stringify(run.kind)}`);
  const validLayer = (l) =>
    l !== null &&
    typeof l === 'object' &&
    typeof l.id === 'string' &&
    typeof l.phase === 'string' &&
    Number.isInteger(l.position) &&
    Array.isArray(l.dependsOn) &&
    l.dependsOn.every((d) => typeof d === 'string');
  if (!Array.isArray(run.layers) || !run.layers.every(validLayer)) {
    fail('run.json has no valid layers array');
  }
  return run;
}

// ── Derived state ────────────────────────────────────────────────────────────────────────────────

export function kindOf(run) {
  return run.kind ?? 'stack';
}

/** Refuse a command that only a stack run has. */
function stackOnly(run, what) {
  if (kindOf(run) === 'tasks') fail(`run ${run.id} is a tasks run: ${what} applies to a stack run only`);
}

/**
 * True when a question has no answer and the run still waits for one. An archive withdraws the
 * open questions of its run: a withdrawn question has no answer, but nothing waits for it.
 */
export function isOpenQuestion(q) {
  return (q.answer === null || q.answer === undefined) && !q.withdrawn;
}

export function openQuestions(questions) {
  return questions.filter(isOpenQuestion);
}

/**
 * True for the merge yes of a stack run. `L ask --merge` marks it. A question of 0.1.2 or earlier
 * has no `merge` key: then the text that `stack.md` gives for the merge question marks it.
 */
export function isMergeQuestion(q) {
  if (q.merge !== undefined) return q.merge === true;
  return !q.layer && Boolean(q.sessionOnly) && /^Merge the stack\?/.test(q.question ?? '');
}

/** True when the events have the note "acted on <id>" for a run-level answer. */
function actedOn(events, id) {
  return events.some((e) => e.type === 'note' && new RegExp(`^acted on ${id}\\b`).test(e.summary ?? ''));
}

/** Why a question was withdrawn, for a message. A record of 0.1.2 has no `by`: an archive wrote it. */
export function withdrawalCause(q) {
  if (q.by === 'discard') return 'a task was discarded';
  return q.by === 'add' ? 'new tasks were added to the run' : 'the run was archived';
}

/** Withdraw questions: each one then has no answer, and nothing waits for it. Gives their ids. */
function withdrawQuestions(file, questions, by) {
  for (const q of questions) appendLine(file, { ts: now(), id: q.id, withdrawn: true, by });
  return questions.map((q) => q.id);
}

export function columnOf(layer, open) {
  if (layer.parked || open.some((q) => q.layer === layer.id)) return 'needs_input';
  if (layer.phase === 'queued') return 'todo';
  if (IN_PROGRESS.has(layer.phase)) return 'in_progress';
  return 'done';
}

/** The parked layers that `layerId` depends on, directly or through other layers. */
export function blockedBy(run, layerId) {
  const byId = new Map(run.layers.map((l) => [l.id, l]));
  const seen = new Set();
  const blocking = [];
  const stack = [...(byId.get(layerId)?.dependsOn ?? [])];
  while (stack.length) {
    const id = stack.pop();
    if (seen.has(id)) continue;
    seen.add(id);
    const dep = byId.get(id);
    if (!dep) continue;
    if (dep.parked) blocking.push(id);
    stack.push(...dep.dependsOn);
  }
  return blocking.sort(byLayerNumber);
}

function byLayerNumber(a, b) {
  return Number(a.slice(1)) - Number(b.slice(1));
}

function byPosition(layers) {
  return [...layers].sort((a, b) => a.position - b.position);
}

/** The layers that `layerId` depends on, directly or through other layers, with no PR open or merged yet. */
export function waitsFor(run, layerId) {
  const byId = new Map(run.layers.map((l) => [l.id, l]));
  const seen = new Set();
  const waiting = [];
  const stack = [...(byId.get(layerId)?.dependsOn ?? [])];
  while (stack.length) {
    const id = stack.pop();
    if (seen.has(id)) continue;
    seen.add(id);
    const dep = byId.get(id);
    if (!dep) continue;
    if (!ANCHOR.has(dep.phase)) waiting.push(id);
    stack.push(...dep.dependsOn);
  }
  return waiting.sort(byLayerNumber);
}

/** Every layer id that `ids` reach through dependsOn, `ids` included. */
function dependencyClosure(layers, ids) {
  const byId = new Map(layers.map((l) => [l.id, l]));
  const seen = new Set();
  const stack = [...ids];
  while (stack.length) {
    const id = stack.pop();
    if (seen.has(id)) continue;
    seen.add(id);
    stack.push(...(byId.get(id)?.dependsOn ?? []));
  }
  return seen;
}

/**
 * A shortest dependsOn chain from one of `ids` to `target`, both ends included, or null. A
 * breadth-first walk, so the chain in a message is the shortest one.
 */
function dependencyPath(layers, ids, target) {
  const byId = new Map(layers.map((l) => [l.id, l]));
  const from = new Map(ids.map((id) => [id, null]));
  const queue = [...ids];
  while (queue.length) {
    const id = queue.shift();
    if (id === target) {
      const chain = [];
      for (let at = id; at !== null; at = from.get(at)) chain.unshift(at);
      return chain;
    }
    for (const dep of byId.get(id)?.dependsOn ?? []) {
      if (from.has(dep)) continue;
      from.set(dep, id);
      queue.push(dep);
    }
  }
  return null;
}

/** "directly", or "through l3, l2": the layers between the two ends of a dependsOn chain. */
function throughText(chain) {
  const between = chain.slice(1, -1);
  return between.length ? `through ${between.join(', ')}` : 'directly';
}

/**
 * The discarded layers that a new dependsOn on `ids` would reach, directly or through other
 * layers. A discarded layer never gets its outcome, so a layer that waits for one waits for ever.
 */
function discardedReach(layers, ids) {
  const byId = new Map(layers.map((l) => [l.id, l]));
  return [...dependencyClosure(layers, ids)].filter((id) => byId.get(id)?.phase === DISCARDED).sort(byLayerNumber);
}

/** Fail when a new dependsOn on `ids` reaches a discarded layer. The message names the chain. */
function refuseDiscardedDeps(layers, ids, who) {
  const reached = discardedReach(layers, ids);
  if (!reached.length) return;
  const how = reached.map((id) => {
    const chain = dependencyPath(layers, ids, id);
    return `${id} (${chain.length === 1 ? 'named in dependsOn' : `through ${chain.slice(0, -1).join(' -> ')}`})`;
  });
  fail(`${who}: dependsOn reaches the discarded ${how.join(', ')}, which never gets its outcome; leave ${reached.length === 1 ? 'it' : 'them'} out`);
}

/**
 * True for a layer that did not start and that waits for the user: a `queued` layer with an open
 * question of its own. A layer cannot park before it starts, so the question is its only mark.
 */
export function heldByQuestion(layer, open = []) {
  return layer.phase === 'queued' && open.some((q) => q.layer === layer.id);
}

/**
 * The lowest-position `queued` layer that can start, or null: its dependencies all have their
 * outcome, and no question of its own is open. `open` is the list of the open questions.
 */
export function nextLayer(run, open = []) {
  return readyLayers(run, open)[0]?.id ?? null;
}

/** Phases in which an agent works on a layer. A parked layer in one of them waits: nobody works on it. */
const WORKING = new Set(['implementing', 'review', 'fixing', 'final_checks', 'opening_pr']);
/** The most report layers that can work at the same time. 1 means one at a time. */
export const MAX_PARALLEL = 4;

/** The layers that an agent works on now, in stack order. */
export function workingLayers(run) {
  return byPosition(run.layers).filter((l) => WORKING.has(l.phase) && !l.parked);
}

/** Every `queued` layer whose dependencies are complete, in stack order: the layers that can start. */
export function readyLayers(run, open = []) {
  return byPosition(run.layers).filter((l) => l.phase === 'queued' && waitsFor(run, l.id).length === 0 && !heldByQuestion(l, open));
}

/**
 * True for a layer whose work needs the checkout for itself: a `pr` layer, and a report layer
 * that depends on a `pr` layer (in a stack run, its worker reads the code of that layer, so the
 * checkout is on that branch). Such a layer is never in a group.
 */
export function worksAlone(run, layer) {
  if (!isReportLike(layer)) return true;
  const byId = new Map(run.layers.map((l) => [l.id, l]));
  const seen = new Set();
  const stack = [...layer.dependsOn];
  while (stack.length) {
    const id = stack.pop();
    if (seen.has(id)) continue;
    seen.add(id);
    const dep = byId.get(id);
    if (!dep) continue;
    if (!isReportLike(dep)) return true;
    stack.push(...dep.dependsOn);
  }
  return false;
}

/**
 * Hard rule 1: one checkout has one writer. A layer goes into work (a start, or the resume of a
 * parked layer) only when no agent works on another layer, and no restack runs. The one exception
 * is a group of report layers that do not work alone: they change nothing in the checkout, so up
 * to `run.parallel` of them can work at the same time. `overLimit` is false for a resume: a
 * parked report layer was in the group before, and its answer must not wait for a free place.
 */
function assertCanWork(run, layer, { verb = 'start', overLimit = true } = {}) {
  if (run.stage === 'restack') fail(`layer ${layer.id} cannot ${verb}: a restack runs, and it rewrites the branches of the checkout`);
  const others = workingLayers(run).filter((l) => l.id !== layer.id);
  if (!others.length) return;
  const names = others.map((l) => l.id).sort(byLayerNumber).join(', ');
  if (worksAlone(run, layer) || others.some((l) => worksAlone(run, l))) {
    fail(
      `layer ${layer.id} cannot ${verb}: ${names} ${others.length === 1 ? 'is' : 'are'} in work, and one checkout has one writer. ` +
        'Only report layers that depend on no pr layer can work at the same time. Wait until no layer is in work',
    );
  }
  const limit = run.parallel ?? 1;
  if (overLimit && others.length >= limit) {
    fail(
      `layer ${layer.id} cannot ${verb}: ${others.length} report layer${others.length === 1 ? '' : 's'} work${others.length === 1 ? 's' : ''} now (${names}), ` +
        `and this run permits ${limit} at the same time. The limit comes from the profile ("Parallel report tasks"): wait for a delivery`,
    );
  }
}

/**
 * Move a layer directly above the highest layer whose PR is open or merged, or that is discarded.
 * Every other layer (parked, or not started) stays above it. A discarded layer counts here for the
 * place only, never as a base: it sits with the work that is over (sinkDiscarded), so a new start
 * goes above it, and the top of the order is never a discarded layer. This is the place of a layer that starts, and of a
 * parked layer that resumes, so the stack stays linear.
 */
function placeAboveBase(run, layerId) {
  const ordered = byPosition(run.layers);
  const self = ordered.find((l) => l.id === layerId);
  const rest = ordered.filter((l) => l.id !== layerId);
  let anchor = -1;
  rest.forEach((l, index) => {
    if ((ANCHOR.has(l.phase) || l.phase === DISCARDED) && !l.parked) anchor = index;
  });
  // A group of report layers keeps the order in which its layers started.
  if (isReportLike(self)) {
    while (rest[anchor + 1] && isReportLike(rest[anchor + 1]) && WORKING.has(rest[anchor + 1].phase) && !rest[anchor + 1].parked) anchor += 1;
  }
  rest.splice(anchor + 1, 0, self);
  rest.forEach((l, index) => {
    l.position = index + 1;
  });
}

export function readRun(root, id) {
  const dir = runDir(root, id);
  const errors = [];
  const run = readRunJson(dir);
  const events = readJsonl(path.join(dir, 'events.jsonl'), errors);
  const questions = foldLatest(readJsonl(path.join(dir, 'questions.jsonl'), errors));
  const followups = foldLatest(readJsonl(path.join(dir, 'followups.jsonl'), errors));
  const findings = {};
  for (const layer of run.layers) {
    findings[layer.id] = foldLatest(readJsonl(path.join(dir, 'findings', `${layer.id}.jsonl`), errors));
  }
  const open = openQuestions(questions);
  const layers = byPosition(run.layers).map((layer) => ({
    ...layer,
    // Runs made before the plan field existed have no key: read it as null.
    plan: layer.plan ?? null,
    // The CI of one task. Only a tasks run records it; a stack run has one CI record on the run.
    ci: layer.ci ?? null,
    column: columnOf(layer, open),
    blockedBy: blockedBy(run, layer.id),
    waitsFor: waitsFor(run, layer.id),
    openFindings: findings[layer.id].filter((f) => f.state === 'open' || f.state === 'not_fixed').length,
  }));
  // Only records: a line such as `null` is valid JSON, and it must not break `show`.
  const ready = readyLayers(run, open);
  const usage = readJsonl(path.join(dir, 'usage.jsonl'), errors).filter((r) => r !== null && typeof r === 'object' && !Array.isArray(r));
  return { run: { ...run, kind: kindOf(run), mainPlans: run.mainPlans ?? [] }, layers, events, questions, openQuestions: open, followups, findings, usage, next: ready[0]?.id ?? null, held: byPosition(run.layers).filter((l) => heldByQuestion(l, open)).map((l) => l.id), ready: ready.map((l) => ({ id: l.id, outcome: outcomeOf(l), alone: worksAlone(run, l) })), working: workingLayers(run).map((l) => ({ id: l.id, outcome: outcomeOf(l), phase: l.phase })), errors };
}

// ── Writes ───────────────────────────────────────────────────────────────────────────────────────

function saveRun(dir, run) {
  run.updated = now();
  writeAtomic(path.join(dir, 'run.json'), `${JSON.stringify(run, null, 2)}\n`);
}

function addEvent(dir, event) {
  if (!EVENT_TYPES.includes(event.type)) fail(`unknown event type: ${event.type}`);
  appendLine(path.join(dir, 'events.jsonl'), {
    ts: now(),
    layer: event.layer ?? null,
    type: event.type,
    round: event.round ?? null,
    summary: event.summary,
    refs: event.refs ?? {},
  });
}

function layerOf(run, layerId) {
  assertLayerId(layerId);
  const layer = run.layers.find((l) => l.id === layerId);
  if (!layer) fail(`no layer ${layerId} in run ${run.id}`);
  return layer;
}

/**
 * Read a run for a write. A finished run refuses writes, so that a late command cannot change a
 * closed record. `finishedOk` allows the few writes that can come after the end: reopening the run,
 * recording a merge, recording a filed follow-up issue, and answering a question that was still
 * open at the end.
 */
function load(root, runId, { finishedOk = false } = {}) {
  const dir = runDir(root, runId);
  const run = readRunJson(dir);
  if (run.state === 'finished' && !finishedOk) {
    fail(`run ${run.id} is finished; reopen it first with: run --run ${run.id} --set state=paused`);
  }
  return { dir, run };
}

function oneOf(name, value, allowed) {
  if (!allowed.includes(value)) fail(`${name} must be one of ${allowed.join(', ')}; got ${JSON.stringify(value)}`);
  return value;
}

function intIn(name, value, min, max) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) fail(`${name} must be an integer from ${min} to ${max}; got ${JSON.stringify(value)}`);
  return n;
}

function text(name, value) {
  if (typeof value !== 'string' || !value.trim()) fail(`${name} is required`);
  return value;
}

/** An optional text option: absent is null; given, it cannot be empty. */
function optionalText(name, value) {
  if (value === undefined) return null;
  if (typeof value !== 'string' || !value.trim()) fail(`${name} cannot be empty`);
  return value;
}

function nullableText(value) {
  return value === 'null' || value === '' ? null : value;
}

function nextId(records, prefix) {
  const ids = new Set(records.map((r) => r.id));
  let n = 1;
  while (ids.has(`${prefix}${n}`)) n += 1;
  return `${prefix}${n}`;
}

export function listRuns(root, { checkout, states } = {}) {
  if (!existsSync(root)) return { runs: [], broken: [] };
  const runs = [];
  const broken = [];
  for (const name of readdirSync(root).sort()) {
    const dir = path.join(root, name);
    if (!statSync(dir).isDirectory() || !RUN_ID.test(name)) continue;
    if (!existsSync(path.join(dir, 'run.json')) && !existsSync(path.join(dir, 'ledger.md'))) continue;
    try {
      const { run, layers, openQuestions: open } = readRun(root, name);
      if (checkout && path.resolve(run.checkout) !== path.resolve(checkout)) continue;
      if (states && !states.includes(run.state)) continue;
      runs.push({
        id: run.id,
        title: run.title,
        kind: run.kind,
        state: run.state,
        checkout: run.checkout,
        layers: layers.length,
        done: layers.filter((l) => l.column === 'done').length,
        openQuestions: open.length,
        updated: run.updated,
        archived: run.archived === true,
      });
    } catch (error) {
      // One bad folder must never stop `list`, or `init` for every checkout.
      broken.push({ id: name, error: error instanceof LedgerError ? error.message : `unexpected error: ${error.message}` });
    }
  }
  return { runs, broken };
}

/** Phases in which the work of a layer is complete, so its usage records are complete too. */
const COMPLETE = new Set(['pr_open', 'merged', 'delivered']);

/**
 * The mean tokens that a layer used in the earlier runs of this root, for each tier and outcome:
 * `{ "S/report": { layers, tokensPerLayer }, "M/pr": ... }`. It reads the usage records.
 *   - Only a layer whose work is complete counts: a layer in progress has a part of its usage.
 *   - Only the records of a layer count: its workers and reviewers. A restacker and a stack
 *     verifier have no layer.
 *   - Every project of the root counts, not only one checkout.
 * A run that cannot be read is skipped, and so is a link to a run folder.
 */
export function tierHistory(root) {
  const sums = {};
  if (!existsSync(root)) return sums;
  for (const name of readdirSync(root)) {
    const dir = path.join(root, name);
    if (!RUN_ID.test(name) || lstatSync(dir).isSymbolicLink() || !existsSync(path.join(dir, 'usage.jsonl'))) continue;
    let run;
    try {
      run = readRunJson(dir);
    } catch {
      continue;
    }
    const records = readJsonl(path.join(dir, 'usage.jsonl')).filter((r) => r !== null && typeof r === 'object' && typeof r.tokens === 'number');
    for (const layer of run.layers) {
      if (!COMPLETE.has(layer.phase)) continue;
      const tokens = records.filter((r) => r.layer === layer.id).reduce((sum, r) => sum + r.tokens, 0);
      if (!tokens) continue;
      const key = `${layer.tier}/${outcomeOf(layer)}`;
      sums[key] ??= { layers: 0, tokens: 0 };
      sums[key].layers += 1;
      sums[key].tokens += tokens;
    }
  }
  return Object.fromEntries(Object.entries(sums).map(([key, sum]) => [key, { layers: sum.layers, tokensPerLayer: Math.round(sum.tokens / sum.layers) }]));
}

/** The id of the next run with this title: the date and the title, with a number when that folder exists. */
function freeRunId(root, base) {
  let id = base;
  for (let n = 2; existsSync(path.join(root, id)); n += 1) id = `${base}-${n}`;
  return id;
}

/** Fail when the runs root cannot be made or written: a real `init` would fail there too. */
function assertRootWritable(root) {
  let dir = root;
  while (!existsSync(dir) && path.dirname(dir) !== dir) dir = path.dirname(dir);
  try {
    if (!statSync(dir).isDirectory()) throw new Error('not a folder');
    accessSync(dir, fsConstants.W_OK);
  } catch {
    fail(`the runs folder ${root} cannot be made: ${dir} is not a folder that you can write`);
  }
}

/**
 * Build the layer records of a layers file. `existing` are the layers that the run has already:
 * the new layers come after them, so the first new layer is `l<existing + 1>`. `dependsOn` holds
 * the numbers of layer ids (3 names `l3`), so an entry can name an existing layer or an earlier
 * entry. It is never a position: a position changes when a layer starts, and an id never changes.
 */
function buildLayers(entries, kind, existing = []) {
  const offset = existing.length;
  const outcomeAt = (number) => (number <= offset ? outcomeOf(existing.find((l) => l.id === `l${number}`)) : (entries[number - offset - 1].outcome ?? 'pr'));
  return entries.map((entry, index) => {
    const number = offset + index + 1;
    const deps = entry.dependsOn ?? [];
    if (!Array.isArray(deps)) fail(`layer ${number}: dependsOn must be an array of layer id numbers`);
    const outcome = entry.outcome === undefined ? 'pr' : oneOf(`layer ${number} outcome`, entry.outcome, OUTCOMES);
    for (const dep of deps) {
      if (!Number.isInteger(dep) || dep < 1 || dep >= number) {
        fail(`layer ${number}: dependsOn may name only earlier layers, by the number of their id (3 for l3); got ${JSON.stringify(dep)}`);
      }
    }
    // A new entry reaches an existing layer only through its own numbers: check those.
    refuseDiscardedDeps(existing, deps.filter((dep) => dep <= offset).map((dep) => `l${dep}`), `layer ${number}`);
    // In a tasks run, no PR is on another PR. A task can wait only for a report.
    if (kind === 'tasks' && deps.some((dep) => outcomeAt(dep) === 'pr')) {
      fail(`task ${number}: in a tasks run, dependsOn may name only report tasks; use a stack run for a task that uses the code of another task`);
    }
    return {
      id: `l${number}`,
      position: number,
      outcome,
      report: null,
      task: text(`layer ${number} task`, entry.task),
      source: text(`layer ${number} source`, entry.source),
      dependsOn: deps.map((d) => `l${d}`),
      parked: null,
      tier: oneOf(`layer ${number} tier`, entry.tier, TIERS),
      tierReason: text(`layer ${number} tierReason`, entry.tierReason),
      escalated: false,
      branch: null,
      base: null,
      baseTip: null,
      head: null,
      lastReviewed: null,
      phase: 'queued',
      round: 0,
      implementer: null,
      reviewer: null,
      pr: null,
      plan: null,
    };
  });
}

/**
 * Create a run. `layers` is an array of `{task, source, tier, tierReason, dependsOn}` in stack
 * order, where `dependsOn` holds 1-based indexes of earlier entries. A `tasks` run takes the same
 * array in work order, and a task of it can wait only for a report task.
 *
 * With `dryRun`, check the same input and write nothing. The result shows the run that `init`
 * would make, the runs of the checkout that a real start meets (`activeRun` blocks it, and a
 * paused run makes a stack run ask "resume it, or start a new run"), and an estimate of the
 * tokens from the earlier runs of this root.
 */
export function initRun(root, { title, checkout, request, layers, kind = 'stack', date = now().slice(0, 10), dryRun = false }) {
  oneOf('kind', kind, KINDS);
  text('title', title);
  text('checkout', checkout);
  if (!path.isAbsolute(checkout)) fail('checkout must be an absolute path');
  checkout = path.resolve(checkout);
  text('request', request);
  if (!Array.isArray(layers) || layers.length === 0) fail('the layers file must be a non-empty JSON array');
  const active = listRuns(root, { checkout, states: ['active'] }).runs;
  if (active.length && !dryRun) fail(`run ${active[0].id} is active for this checkout; set it to paused or finished first`);

  const built = buildLayers(layers, kind);

  if (dryRun) {
    assertRootWritable(root);
    const history = tierHistory(root);
    const past = (l) => history[`${l.tier}/${l.outcome}`];
    return {
      dryRun: true,
      id: freeRunId(root, `${date}-${slugify(title)}`),
      kind,
      checkout,
      activeRun: active[0]?.id ?? null,
      pausedRuns: listRuns(root, { checkout, states: ['paused'] }).runs.map((r) => r.id),
      layers: built.map((l) => ({ id: l.id, task: l.task, outcome: l.outcome, tier: l.tier, dependsOn: l.dependsOn, tokens: past(l)?.tokensPerLayer ?? null })),
      // A total only when the earlier runs have a record for every tier and outcome of this plan.
      estimate: { tokens: built.every(past) ? built.reduce((sum, l) => sum + past(l).tokensPerLayer, 0) : null, history },
    };
  }

  mkdirSync(root, { recursive: true });
  const base = `${date}-${slugify(title)}`;
  let id = base;
  for (let n = 2; ; n += 1) {
    try {
      mkdirSync(path.join(root, id));
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      id = `${base}-${n}`;
    }
  }
  const dir = path.join(root, id);
  mkdirSync(path.join(dir, 'findings'), { recursive: true });
  mkdirSync(path.join(dir, 'plans'), { recursive: true });
  mkdirSync(path.join(dir, 'reports'), { recursive: true });
  const ts = now();
  const run = {
    schema: SCHEMA,
    id,
    kind,
    title,
    checkout,
    request,
    decisions: [],
    state: 'active',
    stage: 'intake',
    nextStep: null,
    stack: null,
    ci: null,
    created: ts,
    updated: ts,
    layers: built,
  };
  saveRun(dir, run);
  const unit = kind === 'tasks' ? 'task' : 'layer';
  addEvent(dir, { type: 'run_created', summary: `${built.length} ${unit}${built.length === 1 ? '' : 's'}: ${title}` });
  // The folder of the run, for the agents that write plans and reports: nobody builds this path.
  return { id, dir };
}

const LAYER_SETTERS = {
  phase: (v) => oneOf('phase', v, PHASES),
  round: (v) => intIn('round', v, 0, 3),
  tier: (v) => oneOf('tier', v, TIERS),
  tierReason: (v) => text('tierReason', v),
  escalated: (v) => oneOf('escalated', v, ['true', 'false']) === 'true',
  task: (v) => text('task', v),
  source: (v) => text('source', v),
  branch: nullableText,
  base: nullableText,
  baseTip: nullableText,
  head: nullableText,
  lastReviewed: nullableText,
  implementer: nullableText,
  reviewer: nullableText,
  plan: (v) => {
    const value = nullableText(v);
    if (value !== null && !PLAN_PATH.test(value)) fail(`plan must match plans/<slug>.md with [a-z0-9-] only; got ${JSON.stringify(v)}`);
    return value;
  },
  // What an issue layer or a comment layer sent: the issue numbers or the comment URL, or "not sent: <reason>".
  delivery: (v) => {
    if (v === 'null') return null;
    const value = text('delivery', v).trim();
    if (/[\r\n]/.test(value)) fail('delivery must be one line');
    if (value.length > 1000) fail('delivery is longer than 1000 characters');
    return value;
  },
  report: (v) => {
    const value = nullableText(v);
    if (value !== null && !REPORT_PATH.test(value)) fail(`report must match reports/report-<slug>.md with [a-z0-9-] only; got ${JSON.stringify(v)}`);
    return value;
  },
};

/** Apply `key=value` pairs to a layer. `id`, `position` and `parked` are not settable. */
function setLayerUnlocked(root, runId, layerId, pairs, summary) {
  const mergeOnly = pairs.length === 1 && pairs[0][0] === 'phase' && pairs[0][1] === 'merged';
  const { dir, run } = load(root, runId, { finishedOk: mergeOnly });
  const layer = layerOf(run, layerId);
  // A discard keeps the PR open on GitHub until the user says to close it. When GitHub merges it
  // later, the ledger records the fact: `phase=merged` is the one write on a discarded layer.
  const lateMerge = mergeOnly && layer.phase === DISCARDED && Boolean(layer.pr);
  if (layer.phase === DISCARDED && !lateMerge) {
    fail(`layer ${layerId} is discarded: no command changes it${layer.pr ? ', except phase=merged when GitHub merged its PR' : ''}`);
  }
  // On a finished run, only a layer whose PR is open can be recorded as merged.
  if (run.state === 'finished' && !lateMerge && (layer.phase !== 'pr_open' || !layer.pr)) {
    fail(`run ${run.id} is finished; reopen it first with: run --run ${run.id} --set state=paused`);
  }
  const before = layer.phase;
  const changes = [];
  for (const [key, raw] of pairs) {
    if (key === 'dependsOn') {
      const deps = raw === '' ? [] : raw.split(',').map((d) => assertLayerId(d.trim()));
      for (const dep of deps) {
        if (dep === layer.id) fail('a layer cannot depend on itself');
        if (kindOf(run) === 'tasks' && !isReportLike(layerOf(run, dep))) {
          fail(`run ${run.id} is a tasks run: dependsOn may name only report tasks`);
        }
        layerOf(run, dep);
      }
      refuseDiscardedDeps(run.layers, deps, `layer ${layer.id}`);
      layer.dependsOn = deps;
      if (blockedByCycle(run, layer.id)) fail('dependsOn would make a cycle');
    } else if (key === 'outcome') {
      if (layer.phase !== 'queued') fail('the outcome of a layer can change only while it is queued');
      const outcome = oneOf('outcome', raw, OUTCOMES);
      // In a tasks run, a task can wait only for a report. Keep that true for the tasks that wait for this one.
      const waiting = run.layers.filter((l) => l.dependsOn.includes(layer.id)).map((l) => l.id);
      if (outcome === 'pr' && kindOf(run) === 'tasks' && waiting.length) {
        fail(`${waiting.join(', ')} depend${waiting.length === 1 ? 's' : ''} on ${layer.id}: in a tasks run, a task can wait only for a report task`);
      }
      layer.outcome = outcome;
      // A draft and a delivery belong to the outcome that made them.
      if (!SENT_OUTCOMES.has(outcome)) layer.delivery = null;
    } else if (key === 'pr') {
      if (isReportLike(layer)) fail(`layer ${layer.id} is ${aLayer(layer)}: it has no PR`);
      const number = nullableText(raw);
      layer.pr = number === null ? null : { number: intIn('pr', number, 1, Number.MAX_SAFE_INTEGER), url: layer.pr?.url ?? null };
    } else if (key === 'prUrl') {
      if (!layer.pr) fail('set pr before prUrl');
      layer.pr.url = text('prUrl', raw);
    } else if (key === 'ciRunUrl' || key === 'ciResult') {
      // Each task of a tasks run has its own PR on main, so each has its own CI run.
      if (kindOf(run) !== 'tasks') fail(`${key} on a layer applies to a tasks run only; a stack run records CI with: run --set ciPr=<N>`);
      if (key === 'ciRunUrl') {
        // A new CI run starts with no result.
        layer.ci = { runUrl: text('ciRunUrl', raw), result: 'pending' };
      } else {
        if (!layer.ci) fail('set ciRunUrl before ciResult');
        layer.ci.result = oneOf('ciResult', raw, CI_RESULTS);
      }
    } else if (Object.hasOwn(LAYER_SETTERS, key)) {
      layer[key] = LAYER_SETTERS[key](raw);
    } else {
      fail(`cannot set ${JSON.stringify(key)} on a layer`);
    }
    changes.push(`${key}=${raw}`);
  }
  // A discard is the user's decision, with its reason: `layer --set` never makes one.
  if (layer.phase === DISCARDED) fail(`phase=${DISCARDED} comes only from: discard --run ${run.id} --layer ${layer.id} --reason "<the user's words>"`);
  const sent = SENT_OUTCOMES.has(outcomeOf(layer));
  if (isReportLike(layer)) {
    if (PR_PHASES.has(layer.phase)) fail(`layer ${layer.id} is ${aLayer(layer)}: it has no phase ${layer.phase}; it ends at delivered`);
    // A parked layer waits for an answer. Its work is not complete, whatever the answer is.
    if (layer.phase === 'delivered' && layer.parked) fail(`layer ${layer.id} is parked: unpark it before phase=delivered`);
    if (layer.phase === 'delivered' && !layer.report) fail('set report=reports/report-<slug>.md before phase=delivered');
    if (layer.phase === 'delivered' && !existsSync(path.join(dir, layer.report))) fail(`the report file ${layer.report} does not exist in the run folder`);
    // What went out, or why nothing did: the record of the outward step.
    if (layer.phase === 'delivered' && sent && !layer.delivery) fail(`layer ${layer.id} is ${aLayer(layer)}: set delivery=<what went out, or "not sent: <reason>"> before phase=delivered`);
    if (layer.delivery && !sent) fail(`layer ${layer.id} is a report layer: nothing of it goes out, so it has no delivery`);
  } else {
    if (layer.phase === 'delivered') fail(`layer ${layer.id} is a pr layer: it ends at merged, not at delivered`);
    if (layer.report) fail(`layer ${layer.id} is a pr layer: it has no report`);
    if (layer.delivery) fail(`layer ${layer.id} is a pr layer: it has no delivery`);
  }
  if (before === 'queued' && WORKING.has(layer.phase)) assertCanWork(run, layer);
  if (before === 'queued' && layer.phase !== 'queued') placeAboveBase(run, layer.id);
  saveRun(dir, run);
  const phaseChanged = before !== layer.phase;
  addEvent(dir, {
    type: phaseChanged ? 'layer_phase' : 'layer_update',
    layer: layer.id,
    round: layer.round,
    summary: summary || (phaseChanged ? `${before} -> ${layer.phase}` : changes.join(', ')),
  });
  return { layer: layer.id, phase: layer.phase, position: layer.position };
}

function blockedByCycle(run, start) {
  const byId = new Map(run.layers.map((l) => [l.id, l]));
  const seen = new Set();
  const stack = [...byId.get(start).dependsOn];
  while (stack.length) {
    const id = stack.pop();
    if (id === start) return true;
    if (seen.has(id)) continue;
    seen.add(id);
    stack.push(...(byId.get(id)?.dependsOn ?? []));
  }
  return false;
}

const RUN_SETTERS = {
  state: (v) => oneOf('state', v, RUN_STATES),
  stage: (v) => oneOf('stage', v, STAGES),
  // `null` clears it when nothing is left to do.
  nextStep: (v) => (v === 'null' ? null : text('nextStep', v)),
  // An archived run is a finished run that the admin page hides. It is a mark for the user only.
  archived: (v) => oneOf('archived', v, ['true', 'false']) === 'true',
  // How many report layers can work at the same time. 1 is one at a time.
  parallel: (v) => intIn('parallel', v, 1, MAX_PARALLEL),
  // The number of the native GitHub stack that links the run's PRs (the Stacks REST API).
  // `null` clears it after an unstack.
  stack: (v) => (v === 'null' ? null : intIn('stack', v, 1, Number.MAX_SAFE_INTEGER)),
};

function setRunUnlocked(root, runId, pairs, summary) {
  const { dir, run } = load(root, runId, { finishedOk: true });
  const before = run.state;
  const changes = [];
  for (const [key, raw] of pairs) {
    if (key === 'ciPr' || key === 'ciRunUrl' || key === 'ciResult') {
      stackOnly(run, `${key} on the run (a tasks run records CI on each task: layer --set ciRunUrl=<url>)`);
    }
    if (key === 'stack') stackOnly(run, 'the GitHub stack');
    if (key === 'stage' && raw === 'restack') stackOnly(run, 'the restack stage');
    if (key === 'ciPr') {
      run.ci = { pr: intIn('ciPr', raw, 1, Number.MAX_SAFE_INTEGER), runUrl: null, result: 'pending' };
    } else if (key === 'ciRunUrl' || key === 'ciResult') {
      if (!run.ci) fail(`set ciPr before ${key}`);
      if (key === 'ciRunUrl') run.ci.runUrl = text('ciRunUrl', raw);
      else run.ci.result = oneOf('ciResult', raw, CI_RESULTS);
    } else if (Object.hasOwn(RUN_SETTERS, key)) {
      run[key] = RUN_SETTERS[key](raw);
      if (key === 'state' && run.state === 'active' && before !== 'active') {
        const other = listRuns(root, { checkout: run.checkout, states: ['active'] }).runs.find((r) => r.id !== run.id);
        if (other) fail(`run ${other.id} is active for this checkout; set it to paused or finished first`);
      }
    } else {
      fail(`cannot set ${JSON.stringify(key)} on a run`);
    }
    changes.push(`${key}=${raw}`);
  }
  // A finished run is closed. The archive mark is the one field that it still takes.
  const onlyArchive = pairs.every(([key]) => key === 'archived');
  if (before === 'finished' && run.state === 'finished' && !onlyArchive) {
    fail(`run ${run.id} is finished; reopen it first with: run --run ${run.id} --set state=paused`);
  }
  const setsArchive = pairs.some(([key]) => key === 'archived');
  // The mark is for a finished run only, also the value `false`.
  if (setsArchive && run.state !== 'finished') fail(`only a finished run can be archived; run ${run.id} is ${run.state}`);
  if (setsArchive && run.archived) {
    // An archived run is out of view, so nothing of it must wait for the user. A finished run has
    // no session, and the page cannot answer a session-only question, so a refusal here can block
    // the archive for good. The archive withdraws each open question instead. This is the last
    // check that can fail: the records below are written only for an archive that is saved.
    const questionsFile = path.join(dir, 'questions.jsonl');
    const withdrawn = withdrawQuestions(questionsFile, openQuestions(foldLatest(readJsonl(questionsFile))), 'archive');
    if (withdrawn.length) changes.push(`withdrew ${withdrawn.join(', ')} (no answer)`);
  }
  if (run.archived && run.state !== 'finished') {
    // A reopen brings the run back into view.
    run.archived = false;
    changes.push('archived=false');
  }
  if (before === 'finished' && run.state !== 'finished') {
    // A reopen brings new work, and new lessons: the profile update of the earlier finish no
    // longer covers the run (hard rule 10 in core.md reads the latest of these decisions).
    run.decisions.push({ question: PROFILE_DECISION, answer: 'reopened: update again' });
    changes.push(`decision "${PROFILE_DECISION}" = reopened`);
  }
  saveRun(dir, run);
  addEvent(dir, {
    type: before !== run.state ? 'state' : 'run_update',
    summary: summary || changes.join(', '),
  });
  // A reopen (finished to paused) is the user's own action: it needs no notification.
  if (before !== run.state && before !== 'finished' && (run.state === 'paused' || run.state === 'finished')) {
    notify(root, { type: run.state, run: run.id, title: run.title, layer: null, text: run.nextStep ?? null });
  }
  return { run: run.id, state: run.state, stage: run.stage };
}

/**
 * Add layers to a run that is not finished. `layers` has the format of the layers file of `init`.
 * The new layers come after the existing ones: in a stack run they go on the top of the stack.
 * When the run is at the `ci` or `finish` stage, it goes back to `layers`, because the new layers
 * are still to do. A stack run also gets these changes, because its top PR changes:
 * - the CI record is cleared: CI ran on the old top;
 * - an open merge question is withdrawn: it names the old top PR;
 * - the GitHub stack number is cleared when no PR of the run is open: that stack is gone.
 * It refuses a run in a restack, and a stack run that is not stable for a new top: a merge yes
 * that is not done yet, or another open run-level question that only the session can answer
 * (for example the unstack after a closed PR). `withdraw` names a merge yes with no `--merge` mark
 * (an agent forgot it, or the text of an old run differs): `add` then withdraws it like a marked
 * one. Every check comes before the first write.
 */
function addLayersUnlocked(root, runId, layers, { withdraw = [] } = {}) {
  const { dir, run } = load(root, runId);
  if (!Array.isArray(layers) || layers.length === 0) fail('the layers file must be a non-empty JSON array');
  if (run.stage === 'restack') fail(`run ${run.id} is at the stage restack; add the tasks after the restack`);
  const kind = kindOf(run);
  const file = path.join(dir, 'questions.jsonl');
  const questions = foldLatest(readJsonl(file));
  const open = openQuestions(questions);
  let merge = [];
  if (withdraw.length) stackOnly(run, '--withdraw');
  for (const qid of withdraw) {
    const q = open.find((x) => x.id === qid);
    if (!q || q.layer || !q.sessionOnly) fail(`--withdraw ${qid}: give an open run-level question that only the session can answer (the merge yes with no mark)`);
  }
  // A PR is open when its layer has a PR and is not merged: a layer in "More changes" is `fixing`.
  // The PR of a discarded layer is out of the stack's merge, also while it is open on GitHub.
  const anyPrOpen = run.layers.some((l) => l.pr && l.phase !== 'merged' && l.phase !== DISCARDED);
  if (kind === 'stack') {
    const events = readJsonl(path.join(dir, 'events.jsonl'));
    // An answered merge yes is done when its "acted on" note exists, or when no PR is open.
    const pending = questions.filter((q) => isMergeQuestion(q) && !q.withdrawn && q.answer !== null && q.answer !== undefined && !actedOn(events, q.id) && anyPrOpen);
    if (pending.length) {
      fail(`run ${run.id} has a merge yes that is not done (${pending.map((q) => q.id).join(', ')}); finish the merge, record L event --type note --summary "acted on ${pending[0].id}", then add the tasks`);
    }
    const marked = (q) => isMergeQuestion(q) || withdraw.includes(q.id);
    const other = open.filter((q) => !q.layer && q.sessionOnly && !marked(q));
    if (other.length) {
      fail(`run ${run.id} has an open question that only the session can answer (${other.map((q) => q.id).join(', ')}); answer it before you add tasks. Never answer a merge yes to get past this: if it is the merge yes with no --merge mark, give --withdraw <id>`);
    }
    merge = open.filter(marked);
  }
  const added = buildLayers(layers, kind, run.layers);
  run.layers.push(...added);
  const changes = [`added ${added.map((l) => `${l.id} (${l.task})`).join(', ')}`];
  if (run.stage === 'ci' || run.stage === 'finish') {
    run.stage = 'layers';
    changes.push('stage=layers');
  }
  if (kind === 'stack' && run.ci) {
    run.ci = null;
    changes.push('CI record cleared');
  }
  if (kind === 'stack' && run.stack !== null && run.stack !== undefined && !anyPrOpen) {
    run.stack = null;
    changes.push('stack=null (no PR open)');
  }
  const withdrawn = withdrawQuestions(file, merge, 'add');
  if (withdrawn.length) changes.push(`withdrew ${withdrawn.join(', ')} (no answer)`);
  saveRun(dir, run);
  addEvent(dir, { type: 'run_update', summary: changes.join(', ') });
  return { run: run.id, added: added.map((l) => l.id), stage: run.stage, withdrawn };
}

function addDecisionUnlocked(root, runId, question, answer) {
  const { dir, run } = load(root, runId);
  run.decisions.push({ question: text('question', question), answer: text('answer', answer) });
  saveRun(dir, run);
  addEvent(dir, { type: 'decision', summary: `${question} -> ${answer}` });
  return { decisions: run.decisions.length };
}

function addEventCommandUnlocked(root, runId, { type, layer, summary, round, sha, pr, url }) {
  const { dir, run } = load(root, runId, { finishedOk: type === 'merge' });
  if (layer) layerOf(run, layer);
  addEvent(dir, {
    type: oneOf('type', type, EVENT_TYPES),
    layer: layer ?? null,
    round: round === undefined ? null : intIn('round', round, 0, 3),
    summary: text('summary', summary),
    refs: Object.fromEntries(Object.entries({ sha, pr, url }).filter(([, v]) => v !== undefined)),
  });
  saveRun(dir, run);
  return { ok: true };
}

/**
 * The options of a question, with the pros and cons of each one and the recommended option.
 * A choice is easy to evaluate only when each option says what it gains and what it costs, so
 * each option needs a `--pros` and a `--cons`, given in the order of the options. The exception
 * is an authorization (`--authorization`): a question that asks only for a yes to one named
 * action, such as running a command, a merge or a send. A question with no options takes a
 * free answer and needs none of them.
 */
export function questionChoices({ options, pros, cons, recommended, authorization = false, merge = false }) {
  // An option is a text that the user can type again: not empty, and with no space around it.
  const labels = (options ?? []).map((option) => text('option', option).trim());
  const given = { pros: pros ?? [], cons: cons ?? [] };
  // The merge yes is always an authorization.
  const isAuthorization = Boolean(authorization) || Boolean(merge);
  for (const [flag, list] of Object.entries(given)) {
    if (list.length && list.length !== labels.length) {
      fail(`give one --${flag} for each --option, in the same order: ${labels.length} option(s), ${list.length} --${flag}`);
    }
    list.forEach((t) => text(flag, t));
  }
  // An authorization has no choice to compare: pros and cons would only hide the action to approve.
  if (Boolean(authorization) && (given.pros.length || given.cons.length)) {
    fail('--authorization asks only for a yes to one named action: give no --pros and no --cons. A real choice between options gives --pros and --cons, and no --authorization');
  }
  if (labels.length && !isAuthorization && (!given.pros.length || !given.cons.length)) {
    fail('each --option needs a --pros and a --cons, in the order of the options, so that the user can compare them. Give --authorization instead when the question asks only for a yes to one named action (run a command, merge, send)');
  }
  let recommendedLabel = null;
  if (recommended !== undefined) {
    recommendedLabel = text('recommend', recommended).trim();
    if (!labels.includes(recommendedLabel)) fail(`--recommend must be one of the options; got ${JSON.stringify(recommendedLabel)}`);
  }
  return {
    options: labels,
    tradeoffs: given.pros.length ? labels.map((_, i) => ({ pros: given.pros[i].trim(), cons: given.cons[i].trim() })) : null,
    recommended: recommendedLabel,
    authorization: isAuthorization,
  };
}

function writeQuestion(dir, run, { layer, question, options, pros, cons, recommended, authorization, sessionOnly = false, merge = false }) {
  if (layer && layerOf(run, layer).phase === DISCARDED) fail(`layer ${layer} is discarded: it takes no question`);
  const choices = questionChoices({ options, pros, cons, recommended, authorization, merge });
  const questionsFile = path.join(dir, 'questions.jsonl');
  const id = nextId(foldLatest(readJsonl(questionsFile)), 'q');
  appendLine(questionsFile, {
    ts: now(),
    id,
    layer: layer ?? null,
    question: text('question', question),
    ...choices,
    // A session-only question (for example the merge yes) takes no answer from the admin page.
    sessionOnly: Boolean(sessionOnly),
    // The merge yes of a stack run. `L add` withdraws it, because it names the old top PR.
    merge: Boolean(merge),
    answer: null,
  });
  return id;
}

/** What a notification says about a new question. */
function questionEvent(run, { id, layer, question, sessionOnly }) {
  return { type: 'question', run: run.id, title: run.title, layer: layer ?? null, questionId: id, text: question, sessionOnly: Boolean(sessionOnly) };
}

/** Send a test notification in place, and report each sender. It writes nothing. */
export function notifyTest(root) {
  return notifyNow(root, { type: 'question', run: 'test', title: 'Test notification', layer: null, questionId: 'q0', text: 'The notifications of the task manager work.', sessionOnly: false });
}

function askUnlocked(root, runId, { layer, question, options, pros, cons, recommended, authorization, sessionOnly, merge }) {
  const { dir, run } = load(root, runId);
  if (merge) {
    stackOnly(run, 'the merge question');
    if (layer || !sessionOnly) fail('--merge marks the merge yes: a run-level question with --session-only and no --layer');
  }
  const id = writeQuestion(dir, run, { layer, question, options, pros, cons, recommended, authorization, sessionOnly, merge });
  saveRun(dir, run);
  addEvent(dir, { type: 'question', layer: layer ?? null, summary: `${id}: ${question}` });
  notify(root, questionEvent(run, { id, layer, question, sessionOnly }));
  return { id };
}

/** Where an answer came from: the user's message in the session, or the admin page. */
export const ANSWER_VIAS = ['session', 'dashboard'];

/** How an answer came, for `show`: a session needs it to know if a session-only answer is the user's yes. */
function answerMark(q) {
  if (q.answer === null || q.answer === undefined) return '';
  if (q.confirmed) return ' [confirmed on the admin page]';
  return q.via === 'dashboard' ? ' [from the admin page]' : '';
}

/** True when this user permits a confirmed answer from the admin page to a session-only question. */
export function confirmOnPage(root) {
  const file = configPath(root);
  if (!existsSync(file)) return false;
  try {
    return JSON.parse(readFileSync(file, 'utf8'))?.answers?.confirmOnPage === true;
  } catch {
    return false;
  }
}

/** What the user must type for a question with no options. */
export const CONFIRM_WORD = 'yes';

/**
 * Check a confirmed answer from the admin page to a session-only question. Such a question is
 * about an action that cannot be undone, so one click is not sufficient: the user types the
 * option that they choose, letter for letter, and the answer is that option and nothing more. A
 * comment could add a condition ("#506, but not #505"), and then the text is not a plain yes. A
 * question with no options takes the word `yes`. A session with no terminal can never give this
 * answer: only the admin page does, for the user.
 */
function checkConfirmed(root, question, answerText, confirm) {
  if (!confirmOnPage(root)) fail(`question ${question.id} takes an answer in the session only`);
  if (process.env.TASK_MANAGER_NO_TERMINAL === '1') fail(`question ${question.id}: a session cannot give the answer of the admin page`);
  const allowed = question.options?.length ? question.options : [CONFIRM_WORD];
  if (typeof confirm !== 'string' || confirm.trim() === '' || !allowed.includes(confirm)) {
    fail(`question ${question.id} needs a confirmation: type one of its options exactly (${allowed.map((o) => JSON.stringify(o)).join(', ')})`);
  }
  if (answerText !== confirm) {
    fail(`the answer to question ${question.id} must be the confirmed option ${JSON.stringify(confirm)} and nothing more`);
  }
}

function answerUnlocked(root, runId, questionId, answerText, via = 'session', confirm = undefined) {
  oneOf('via', via, ANSWER_VIAS);
  const { dir, run } = load(root, runId, { finishedOk: true });
  const file = path.join(dir, 'questions.jsonl');
  const current = foldLatest(readJsonl(file)).find((q) => q.id === questionId);
  if (!current) fail(`no question ${questionId}`);
  if (current.answer !== null && current.answer !== undefined) fail(`question ${questionId} is already answered`);
  if (current.withdrawn) fail(`question ${questionId} of run ${run.id} was withdrawn when ${withdrawalCause(current)}; it takes no answer`);
  const confirmed = Boolean(current.sessionOnly) && via !== 'session';
  if (confirmed) checkConfirmed(root, current, text('answer', answerText), confirm);
  appendLine(file, { ts: now(), id: questionId, answer: text('answer', answerText), via, ...(confirmed ? { confirmed: true } : {}) });
  saveRun(dir, run);
  addEvent(dir, { type: 'answer', layer: current.layer, summary: `${questionId}: ${answerText}${via === 'dashboard' ? (confirmed ? ' (from the admin page, with a typed confirmation)' : ' (from the admin page)') : ''}` });
  return { id: questionId };
}

/**
 * Park a layer on a question. Give `question` to ask a new one, or `questionId` to park on a
 * question that was already asked for this layer and has no answer yet.
 */
function parkUnlocked(root, runId, layerId, { question, questionId, options, pros, cons, recommended, authorization, tip, sessionOnly }) {
  const { dir, run } = load(root, runId);
  const layer = layerOf(run, layerId);
  if (layer.phase === DISCARDED) fail(`layer ${layerId} is discarded: it is never parked`);
  if (layer.parked) fail(`layer ${layerId} is already parked`);
  if (layer.phase === 'queued') fail(`layer ${layerId} has not started; it waits, it is not parked`);
  if (ANCHOR.has(layer.phase)) fail(`layer ${layerId} has an open or merged PR, or a delivered report; such a layer is never parked`);
  if ((question === undefined) === (questionId === undefined)) fail('give --question or --id, not both');
  text('tip', tip);
  const choiceFlags = [options, pros, cons, recommended].some((v) => v !== undefined) || Boolean(authorization);
  if (questionId !== undefined && choiceFlags) fail('--id parks on a question that has its options: give no --option, --pros, --cons, --recommend or --authorization');
  // A new question is checked by writeQuestion, before anything is written.
  if (question !== undefined) text('question', question);
  let id = questionId;
  const isNew = id === undefined;
  if (isNew) {
    id = writeQuestion(dir, run, { layer: layerId, question, options, pros, cons, recommended, authorization, sessionOnly });
  } else {
    const existing = foldLatest(readJsonl(path.join(dir, 'questions.jsonl'))).find((q) => q.id === id);
    if (!existing) fail(`no question ${id}`);
    if (existing.layer !== layerId) fail(`question ${id} is not about layer ${layerId}`);
    if (existing.answer !== null && existing.answer !== undefined) fail(`question ${id} is already answered`);
    question = existing.question;
  }
  layer.parked = {
    question: id,
    phase: layer.phase,
    round: layer.round,
    baseTip: layer.baseTip,
    tip: text('tip', tip),
    lastReviewed: layer.lastReviewed,
  };
  saveRun(dir, run);
  addEvent(dir, { type: 'park', layer: layerId, round: layer.round, summary: `${id}: ${question}` });
  // A question that `ask` recorded earlier got its notification then.
  if (isNew) notify(root, questionEvent(run, { id, layer: layerId, question, sessionOnly }));
  return { id };
}

function unparkUnlocked(root, runId, layerId, { base, baseTip, head, lastReviewed }) {
  const { dir, run } = load(root, runId);
  const layer = layerOf(run, layerId);
  if (!layer.parked) fail(`layer ${layerId} is not parked`);
  const q = foldLatest(readJsonl(path.join(dir, 'questions.jsonl'))).find((x) => x.id === layer.parked.question);
  if (!q || q.answer === null || q.answer === undefined) fail(`question ${layer.parked.question} has no answer yet`);
  text('base', base);
  text('baseTip', baseTip);
  text('head', head);
  if (layer.parked.lastReviewed && lastReviewed === undefined) {
    fail('give --last-reviewed: the rebased counterpart of the last reviewed SHA, from the range-diff');
  }
  // The layer comes back into work, in its recorded phase.
  if (WORKING.has(layer.phase)) assertCanWork(run, layer, { verb: 'resume', overLimit: false });
  layer.parked = null;
  layer.base = base;
  layer.baseTip = baseTip;
  layer.head = head;
  if (lastReviewed !== undefined) layer.lastReviewed = text('lastReviewed', lastReviewed);
  placeAboveBase(run, layer.id);
  saveRun(dir, run);
  addEvent(dir, { type: 'unpark', layer: layerId, round: layer.round, summary: `base ${base} at ${baseTip}` });
  return { layer: layerId, position: layer.position };
}

/**
 * Copy a plan document that the user gave as a source into the run's plans folder, as
 * `plans/main-<slug>.md`. The copy is a snapshot at that time: the run keeps it also when the
 * source is untracked, edited or deleted later. The same source with the same text is copied one
 * time only; a different text under the same name gets `-2`, `-3`.
 */
function addMainPlanUnlocked(root, runId, file) {
  const { dir, run } = load(root, runId);
  text('file', file);
  const source = path.resolve(file);
  if (!/\.md$/i.test(source)) fail(`the plan document must be a .md file; got ${JSON.stringify(file)}`);
  let body;
  try {
    if (!statSync(source).isFile()) fail(`not a file: ${source}`);
    body = readFileSync(source, 'utf8');
  } catch (error) {
    if (error instanceof LedgerError) throw error;
    fail(`cannot read the plan document ${source}`);
  }
  const slug = slugifyFile(path.basename(source).replace(/\.md$/i, ''));
  mkdirSync(path.join(dir, 'plans'), { recursive: true });
  mkdirSync(path.join(dir, 'reports'), { recursive: true });
  let name = `plans/main-${slug}.md`;
  for (let n = 2; existsSync(path.join(dir, name)); n += 1) {
    if (readFileSync(path.join(dir, name), 'utf8') === body) return { path: name, copied: false };
    name = `plans/main-${slug}-${n}.md`;
  }
  writeAtomic(path.join(dir, name), body);
  run.mainPlans = [...(run.mainPlans ?? []), { path: name, source, copied: now() }];
  saveRun(dir, run);
  addEvent(dir, { type: 'main_plan', summary: `${name} from ${source}` });
  return { path: name, copied: true };
}

/** A file name as `[a-z0-9-]`, with no cut: a plan's name is often long. */
function slugifyFile(name) {
  const slug = String(name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  if (!slug) fail('the plan document name must contain at least one letter or digit');
  return slug;
}

function addFindingUnlocked(root, runId, layerId, fields) {
  const { dir, run } = load(root, runId);
  layerOf(run, layerId);
  const file = path.join(dir, 'findings', `${layerId}.jsonl`);
  const id = nextId(foldLatest(readJsonl(file)), `${layerId}-f`);
  const record = {
    ts: now(),
    id,
    round: intIn('round', fields.round, 1, 3),
    severity: oneOf('severity', fields.severity, SEVERITIES),
    file: text('file', fields.file),
    line: fields.line === undefined ? null : intIn('line', fields.line, 1, Number.MAX_SAFE_INTEGER),
    defect: text('defect', fields.defect),
    // A reviewer does not always give a fix, for example for an out-of-scope defect.
    expectedFix: optionalText('expected-fix', fields.expectedFix),
    ruling: null,
    reason: null,
    state: 'open',
    fixSha: null,
  };
  appendLine(file, record);
  saveRun(dir, run);
  addEvent(dir, { type: 'review', layer: layerId, round: record.round, summary: `${id} ${record.severity}: ${record.defect}` });
  return { id };
}

function findingOf(dir, layerId, findingId) {
  const file = path.join(dir, 'findings', `${layerId}.jsonl`);
  const current = foldLatest(readJsonl(file)).find((f) => f.id === findingId);
  if (!current) fail(`no finding ${findingId} on layer ${layerId}`);
  return { file, current };
}

function ruleUnlocked(root, runId, layerId, findingId, { ruling, reason }) {
  const { dir, run } = load(root, runId);
  layerOf(run, layerId);
  const { file } = findingOf(dir, layerId, findingId);
  oneOf('ruling', ruling, RULINGS);
  if (ruling !== 'relay') text('reason', reason);
  const state = ruling === 'relay' ? 'open' : 'closed';
  appendLine(file, { ts: now(), id: findingId, ruling, reason: reason ?? null, state });
  saveRun(dir, run);
  addEvent(dir, { type: 'ruling', layer: layerId, summary: `${findingId}: ${ruling}${reason ? ` (${reason})` : ''}` });
  return { id: findingId, state };
}

function resolveUnlocked(root, runId, layerId, findingId, { state, sha }) {
  const { dir, run } = load(root, runId);
  layerOf(run, layerId);
  const { file } = findingOf(dir, layerId, findingId);
  oneOf('state', state, FINDING_STATES);
  appendLine(file, { ts: now(), id: findingId, state, fixSha: sha ?? null });
  saveRun(dir, run);
  addEvent(dir, { type: 'review', layer: layerId, summary: `${findingId}: ${state}`, refs: sha ? { sha } : {} });
  return { id: findingId, state };
}

function addFollowupUnlocked(root, runId, { layer, title, body, dataLoss }) {
  const { dir, run } = load(root, runId);
  if (layer) layerOf(run, layer);
  const file = path.join(dir, 'followups.jsonl');
  const id = nextId(foldLatest(readJsonl(file)), 'fu');
  appendLine(file, {
    ts: now(),
    id,
    layer: layer ?? null,
    title: text('title', title),
    body: text('body', body),
    dataLoss: Boolean(dataLoss),
    issue: null,
  });
  saveRun(dir, run);
  addEvent(dir, { type: 'followup', layer: layer ?? null, summary: `${id}${dataLoss ? ' DATA LOSS' : ''}: ${title}` });
  return { id };
}

/**
 * Who used the tokens. An implementer and a reviewer work on one layer. A restacker and a stack
 * verifier work on several layers, so their record can have no layer. The harness gives no numbers
 * for the orchestrator itself, so it has no role here.
 */
export const USAGE_ROLES = ['implementer', 'reviewer', 'restacker', 'verifier'];
const LAYER_ROLES = new Set(['implementer', 'reviewer']);

/**
 * Record what one agent used, from the numbers that the harness gives when the agent returns:
 * its tokens, its tool calls and its time. The cost is optional: record it only when a source
 * gives it. A usage record is a measurement, not run state, so a finished run accepts it and no
 * event is written.
 */
function addUsageUnlocked(root, runId, { layer, role, agent, tokens, toolUses, durationMs, model, cost }) {
  const { dir, run } = load(root, runId, { finishedOk: true });
  if (layer) layerOf(run, layer);
  oneOf('role', role, USAGE_ROLES);
  if (!layer && LAYER_ROLES.has(role)) fail(`--layer is required for the role ${role}`);
  // Only plain digits: an empty value, a space or "1e3" is not a number that the harness gave.
  const count = (name, value) => {
    if (value === undefined) return null;
    if (!/^\d+$/.test(value)) fail(`${name} must be a whole number, 0 or more; got ${JSON.stringify(value)}`);
    return intIn(name, value, 0, Number.MAX_SAFE_INTEGER);
  };
  let costValue = null;
  if (cost !== undefined) {
    if (!/^\d+(\.\d+)?$/.test(cost)) fail(`cost must be a number of dollars, 0 or more; got ${JSON.stringify(cost)}`);
    costValue = Number(cost);
  }
  const record = {
    ts: now(),
    layer: layer ?? null,
    role: oneOf('role', role, USAGE_ROLES),
    agent: optionalText('agent', agent) ?? null,
    model: optionalText('model', model) ?? null,
    tokens: count('tokens', tokens),
    toolUses: count('tool-uses', toolUses),
    durationMs: count('duration-ms', durationMs),
    cost: costValue,
  };
  if (record.tokens === null && record.toolUses === null && record.durationMs === null && record.cost === null) {
    fail('give at least one of --tokens, --tool-uses, --duration-ms, --cost');
  }
  appendLine(path.join(dir, 'usage.jsonl'), record);
  return { ok: true };
}

const USAGE_KEYS = ['tokens', 'toolUses', 'durationMs', 'cost'];

/** The sum of usage records: `{ agents, tokens, toolUses, durationMs, cost }`. `cost` is null when no record has one. */
export function sumUsage(records) {
  const total = { agents: records.length, tokens: 0, toolUses: 0, durationMs: 0, cost: null };
  for (const record of records) {
    for (const key of USAGE_KEYS) {
      if (typeof record[key] !== 'number') continue;
      total[key] = (total[key] ?? 0) + record[key];
    }
  }
  return total;
}

function followupFiledUnlocked(root, runId, followupId, issue) {
  const { dir, run } = load(root, runId, { finishedOk: true });
  const file = path.join(dir, 'followups.jsonl');
  if (!foldLatest(readJsonl(file)).some((f) => f.id === followupId)) fail(`no follow-up ${followupId}`);
  const number = intIn('issue', issue, 1, Number.MAX_SAFE_INTEGER);
  appendLine(file, { ts: now(), id: followupId, issue: number });
  saveRun(dir, run);
  addEvent(dir, { type: 'followup', summary: `${followupId} filed as #${number}`, refs: { pr: number } });
  return { id: followupId, issue: number };
}

/**
 * Discard a layer: its task ends with no outcome, on the user's own ask (hard rule 11 in
 * core.md). The layer stays in the run with its history, its findings and its id, and its phase
 * becomes `discarded`. Nothing outside the run folder changes: a branch, a PR or an issue stays as
 * it is, and the orchestrator closes or deletes one only on the user's yes. The command:
 *   - needs `reason`, one line: why the user discards the task;
 *   - refuses a layer whose work is over (merged, delivered or discarded), and a run in a restack;
 *   - refuses while a layer that is not over depends on this one, directly or through other
 *     layers: discard that layer too, or change its dependsOn first, so that no layer waits for a
 *     task that will never end. `add` and `layer --set dependsOn` refuse a discarded dependency;
 *   - clears the park, and withdraws each open question of the layer;
 *   - in a stack run, for a layer with a PR: withdraws the open merge question and clears the CI
 *     record, because the top PR can change; it refuses while a merge yes is answered and not done;
 *   - accepts a finished run, like a merge record: a PR of that run can still be open;
 *   - moves the layer down, out of the live part of the order (sinkDiscarded), and records the
 *     layers that were directly below and above it.
 * It prints the PR and the branch that the layer leaves behind, for the cleanup question.
 */
function discardUnlocked(root, runId, layerId, { reason }) {
  const { dir, run } = load(root, runId, { finishedOk: true });
  const layer = layerOf(run, layerId);
  const why = text('reason', reason).trim();
  if (/[\r\n]/.test(why)) fail('reason must be one line');
  if (why.length > 1000) fail('reason is longer than 1000 characters');
  if (layer.phase === DISCARDED) fail(`layer ${layerId} is already discarded`);
  if (OVER.has(layer.phase)) fail(`layer ${layerId} is ${layer.phase}: its work is over, so there is nothing to discard`);
  if (run.stage === 'restack') fail(`run ${run.id} is at the stage restack; discard the task after the restack`);
  // Direct or through other layers, also through a layer whose work is over: `waitsFor` follows the same chain.
  const waiting = run.layers
    .filter((l) => l.id !== layerId && !OVER.has(l.phase) && dependencyClosure(run.layers, l.dependsOn).has(layerId))
    .map((l) => l.id)
    .sort(byLayerNumber);
  if (waiting.length) {
    const chains = waiting.map((id) => `${id} ${throughText(dependencyPath(run.layers, [id], layerId))}`);
    fail(
      `${waiting.join(', ')} depend${waiting.length === 1 ? 's' : ''} on ${layerId} (${chains.join('; ')}), and would wait for it for ever. ` +
        `Discard ${waiting.length === 1 ? 'it' : 'them'} first, or change ${waiting.length === 1 ? 'its' : 'their'} dependsOn so that it no longer reaches ${layerId} (layer --set dependsOn=...), on the user's answer`,
    );
  }
  const questionsFile = path.join(dir, 'questions.jsonl');
  const questions = foldLatest(readJsonl(questionsFile));
  // In a stack run, the PR of the layer leaves the merge: the top PR and the CI head can change,
  // as after `add`. A merge yes that is answered and not done names the old top: finish it first.
  const leavesStack = kindOf(run) === 'stack' && Boolean(layer.pr);
  let merge = [];
  if (leavesStack) {
    const events = readJsonl(path.join(dir, 'events.jsonl'));
    const pending = questions.filter((q) => isMergeQuestion(q) && !q.withdrawn && q.answer !== null && q.answer !== undefined && !actedOn(events, q.id));
    if (pending.length) {
      fail(`run ${run.id} has a merge yes that is not done (${pending.map((q) => q.id).join(', ')}); finish the merge, record L event --type note --summary "acted on ${pending[0].id}", then discard the task`);
    }
    merge = openQuestions(questions).filter((q) => !q.layer && isMergeQuestion(q));
  }
  const before = layer.phase;
  const wasParked = Boolean(layer.parked);
  layer.parked = null;
  layer.phase = DISCARDED;
  const between = sinkDiscarded(run, layerId);
  layer.discarded = { reason: why, from: before, parked: wasParked, ...between, ts: now() };
  const own = openQuestions(questions).filter((q) => q.layer === layerId);
  const withdrawn = withdrawQuestions(questionsFile, [...own, ...merge], 'discard');
  const ciCleared = leavesStack && Boolean(run.ci);
  if (ciCleared) run.ci = null;
  saveRun(dir, run);
  // The phase event keeps its default summary: the phase times of the admin page read it.
  addEvent(dir, { type: 'layer_phase', layer: layerId, round: layer.round, summary: `${before} -> ${DISCARDED}` });
  addEvent(dir, {
    type: 'discard',
    layer: layerId,
    round: layer.round,
    summary: `${layerId} discarded at ${before}${wasParked ? ' (parked)' : ''}: ${why}${withdrawn.length ? `; withdrew ${withdrawn.join(', ')}` : ''}${ciCleared ? '; CI record cleared' : ''}`,
  });
  return { layer: layerId, phase: DISCARDED, from: before, withdrawn, pr: layer.pr ?? null, branch: layer.branch ?? null, ...between, position: layer.position, runState: run.state };
}

/**
 * Move a discarded layer directly above the highest layer below it whose work is over (merged,
 * delivered or discarded), or to position 1. The layers of the stack that still move (open PRs,
 * work, queued) then stay above it, so the top of the order is never a discarded layer. A
 * discarded layer is never a base (ANCHOR leaves it out), so the move changes no base. Gives the
 * ids of the layers that were directly below and above it before the discard (null at an end): a
 * stack drop-out needs them, also when the layer does not move.
 */
function sinkDiscarded(run, layerId) {
  const ordered = byPosition(run.layers);
  const index = ordered.findIndex((l) => l.id === layerId);
  const between = { below: ordered[index - 1]?.id ?? null, above: ordered[index + 1]?.id ?? null };
  const [self] = ordered.splice(index, 1);
  let target = index;
  while (target > 0 && !OVER.has(ordered[target - 1].phase)) target -= 1;
  ordered.splice(target, 0, self);
  ordered.forEach((l, i) => {
    l.position = i + 1;
  });
  return between;
}

export const setLayer = locked(setLayerUnlocked);
export const discard = locked(discardUnlocked);
export const setRun = locked(setRunUnlocked);
export const addLayers = locked(addLayersUnlocked);
export const addDecision = locked(addDecisionUnlocked);
export const addEventCommand = locked(addEventCommandUnlocked);
export const ask = locked(askUnlocked);
export const answer = locked(answerUnlocked);
export const park = locked(parkUnlocked);
export const unpark = locked(unparkUnlocked);
export const addMainPlan = locked(addMainPlanUnlocked);
export const addFinding = locked(addFindingUnlocked);
export const rule = locked(ruleUnlocked);
export const resolve = locked(resolveUnlocked);
export const addFollowup = locked(addFollowupUnlocked);
export const followupFiled = locked(followupFiledUnlocked);
export const addUsage = locked(addUsageUnlocked);

/** A short text summary for the orchestrator. Cheaper to read than the files. */
export function show(root, runId) {
  const state = readRun(root, runId);
  const { run, layers } = state;
  const answered = new Map(state.questions.filter((q) => q.answer !== null && q.answer !== undefined).map((q) => [q.id, q]));
  const lines = [];
  const tasks = run.kind === 'tasks';
  lines.push(`run ${run.id} [${run.kind}, ${run.state}${run.archived ? ', archived' : ''}, stage ${run.stage}] ${run.title}`);
  lines.push(`run folder ${runDir(root, runId)}`);
  lines.push(`checkout ${run.checkout}`);
  lines.push(`request: ${run.request}`);
  for (const d of run.decisions) lines.push(`decision: ${d.question} -> ${d.answer}`);
  if (run.stack) lines.push(`github stack: #${run.stack}`);
  for (const p of run.mainPlans) lines.push(`main plan: ${p.path} (from ${p.source})`);
  if (run.ci) lines.push(`ci: PR #${run.ci.pr} ${run.ci.result}${run.ci.runUrl ? ` ${run.ci.runUrl}` : ''}`);
  lines.push(tasks ? 'tasks (work order):' : 'layers (bottom to top):');
  for (const l of layers) {
    const parts = [`  ${l.position}. ${l.id} [${l.column}] ${l.phase} r${l.round}/3 tier ${l.tier}${l.escalated ? ' (escalated)' : ''}`];
    if (isReportLike(l)) parts.push(`${outcomeOf(l)} ${l.report ?? '-'}${l.delivery ? ` (${l.delivery})` : ''}`);
    if (l.pr) parts.push(`PR #${l.pr.number}`);
    if (l.ci) parts.push(`ci ${l.ci.result} ${l.ci.runUrl}`);
    if (l.openFindings) parts.push(`${l.openFindings} open finding${l.openFindings === 1 ? '' : 's'}`);
    if (l.blockedBy.length) parts.push(`blocked by parked ${l.blockedBy.join(', ')}`);
    if (l.phase === 'queued' && l.waitsFor.length) parts.push(`waits for ${l.waitsFor.join(', ')}`);
    lines.push(`${parts.join(', ')} - ${l.task}`);
    if (l.discarded) {
      const was = l.discarded.below !== undefined ? `, was between ${l.discarded.below ?? 'the bottom'} and ${l.discarded.above ?? 'the top'}` : '';
      const late = l.phase === 'merged' ? '; its PR was merged on GitHub later' : '';
      lines.push(`     DISCARDED at ${l.discarded.from}${l.discarded.parked ? ' (parked)' : ''}${was}: ${l.discarded.reason}${late}`);
    }
    if (l.phase !== 'queued' && l.phase !== 'merged' && l.phase !== 'delivered') {
      lines.push(
        `     source ${l.source}; branch ${l.branch ?? '-'}; base ${l.base ?? '-'}@${l.baseTip ?? '-'}; head ${l.head ?? '-'}; ` +
          `last reviewed ${l.lastReviewed ?? '-'}; implementer ${l.implementer ?? '-'}; reviewer ${l.reviewer ?? '-'}; plan ${l.plan ?? '-'}`,
      );
    }
    if (l.parked) {
      const a = answered.get(l.parked.question);
      lines.push(
        `     PARKED on ${l.parked.question} at ${l.parked.phase} r${l.parked.round}` +
          ` (base tip ${l.parked.baseTip ?? '-'}, tip ${l.parked.tip}, last reviewed ${l.parked.lastReviewed ?? '-'})` +
          (a ? `; answer: ${a.answer}${answerMark(a)} - ready to unpark` : '; no answer yet'),
      );
    }
  }
  if (state.usage.length) {
    const used = sumUsage(state.usage);
    lines.push(`usage: ${used.agents} agents, ${used.tokens} tokens, ${used.toolUses} tool uses, ${Math.round(used.durationMs / 60_000)} min of agent time${used.cost === null ? '' : `, $${used.cost.toFixed(2)}`}`);
  }
  if (state.working.length > 1 || (run.parallel ?? 1) > 1) {
    lines.push(`in work: ${state.working.map((l) => `${l.id} (${l.phase})`).join(', ') || 'none'}; report layers at the same time: at most ${run.parallel ?? 1}`);
  }
  lines.push(`next ${tasks ? 'task' : 'layer'} that can move: ${state.next ?? 'none'}`);
  if (state.held.length) lines.push(`not started, and waits for an answer: ${state.held.join(', ')}`);
  if (state.openQuestions.length) {
    lines.push('open questions:');
    for (const q of state.openQuestions) {
      const head = `  ${q.id}${q.layer ? ` (${q.layer})` : ' (run)'}${q.sessionOnly ? ' [session only]' : ''}${q.authorization ? ' [authorization]' : ''}: ${q.question}`;
      if (!q.tradeoffs) {
        lines.push(`${head}${q.options.length ? ` [${q.options.map((o) => (o === q.recommended ? `${o} (recommended)` : o)).join(' | ')}]` : ''}`);
        continue;
      }
      lines.push(head);
      q.options.forEach((o, i) => {
        lines.push(`    - ${o}${o === q.recommended ? ' (recommended)' : ''}`, `      pros: ${q.tradeoffs[i].pros}`, `      cons: ${q.tradeoffs[i].cons}`);
      });
    }
  }
  const recentAnswers = [...answered.values()].slice(-5);
  if (recentAnswers.length) {
    lines.push('answered questions (last 5):');
    for (const q of recentAnswers) lines.push(`  ${q.id}${q.layer ? ` (${q.layer})` : ' (run)'}: ${q.question} -> ${q.answer}${answerMark(q)}`);
  }
  const withdrawn = state.questions.filter((q) => q.withdrawn && (q.answer === null || q.answer === undefined));
  if (withdrawn.length) {
    lines.push('withdrawn questions (closed with no answer; they take none):');
    for (const q of withdrawn) lines.push(`  ${q.id}${q.layer ? ` (${q.layer})` : ' (run)'}: ${q.question} [withdrawn when ${withdrawalCause(q)}]`);
  }
  const openFollowups = state.followups.filter((f) => f.issue === null || f.issue === undefined);
  if (openFollowups.length) {
    lines.push('follow-ups not filed (data loss first):');
    const ordered = [...openFollowups.filter((f) => f.dataLoss), ...openFollowups.filter((f) => !f.dataLoss)];
    for (const f of ordered) lines.push(`  ${f.id}${f.dataLoss ? ' DATA LOSS' : ''}${f.layer ? ` (${f.layer})` : ''}: ${f.title}`);
  }
  const filedFollowups = state.followups.filter((f) => f.issue !== null && f.issue !== undefined);
  if (filedFollowups.length) {
    lines.push(`follow-ups filed: ${filedFollowups.map((f) => `${f.id} #${f.issue}`).join(', ')}`);
  }
  lines.push('last events:');
  for (const e of state.events.slice(-5)) {
    lines.push(`  ${e.ts} ${e.type}${e.layer ? ` ${e.layer}` : ''}: ${e.summary}`);
  }
  lines.push(`next step: ${run.nextStep ?? '(not recorded)'}`);
  for (const error of state.errors) lines.push(`warning: ${error}`);
  return lines.join('\n');
}

/** The history of one layer: its fields, its findings with rulings and states, its review events, its questions. */
export function showLayer(root, runId, layerId) {
  const state = readRun(root, runId);
  assertLayerId(layerId);
  const l = state.layers.find((x) => x.id === layerId);
  if (!l) fail(`no layer ${layerId} in run ${runId}`);
  const lines = [];
  lines.push(`layer ${l.id} (position ${l.position}) [${l.column}] ${l.phase} r${l.round}/3 tier ${l.tier}${l.escalated ? ' (escalated)' : ''} - ${l.task}`);
  lines.push(`source ${l.source}; depends on ${l.dependsOn.join(', ') || '-'}`);
  if (isReportLike(l)) lines.push(`outcome ${outcomeOf(l)}; report ${l.report ?? '-'}${SENT_OUTCOMES.has(outcomeOf(l)) ? `; delivery ${l.delivery ?? '-'}` : ''}`);
  lines.push(`branch ${l.branch ?? '-'}; base ${l.base ?? '-'}@${l.baseTip ?? '-'}; head ${l.head ?? '-'}; last reviewed ${l.lastReviewed ?? '-'}`);
  lines.push(`implementer ${l.implementer ?? '-'}; reviewer ${l.reviewer ?? '-'}${l.pr ? `; PR #${l.pr.number} ${l.pr.url ?? ''}` : ''}; plan ${l.plan ?? '-'}`);
  if (l.ci) lines.push(`ci ${l.ci.result} ${l.ci.runUrl}`);
  if (l.parked) lines.push(`PARKED on ${l.parked.question} at ${l.parked.phase} r${l.parked.round} (base tip ${l.parked.baseTip ?? '-'}, tip ${l.parked.tip}, last reviewed ${l.parked.lastReviewed ?? '-'})`);
  lines.push('findings:');
  for (const f of state.findings[l.id]) {
    lines.push(
      `  ${f.id} r${f.round} ${f.severity} [${f.state}] ${f.file}${f.line ? `:${f.line}` : ''}: ${f.defect}` +
        (f.expectedFix ? ` | expected: ${f.expectedFix}` : '') +
        (f.ruling ? ` | ruling: ${f.ruling}${f.reason ? ` (${f.reason})` : ''}` : '') +
        (f.fixSha ? ` | fix ${f.fixSha}` : ''),
    );
  }
  if (!state.findings[l.id].length) lines.push('  (none)');
  lines.push('review events:');
  const history = state.events.filter((e) => e.layer === l.id && ['review', 'ruling', 'escalation', 'park', 'unpark', 'final_checks', 'note'].includes(e.type));
  for (const e of history) lines.push(`  ${e.ts} ${e.type}${e.round !== null ? ` r${e.round}` : ''}: ${e.summary}`);
  const questions = state.questions.filter((q) => q.layer === l.id);
  if (questions.length) {
    lines.push('questions:');
    for (const q of questions) lines.push(`  ${q.id}${q.sessionOnly ? ' [session only]' : ''}: ${q.question} -> ${q.answer ?? (q.withdrawn ? `(withdrawn when ${withdrawalCause(q)}, no answer)` : '(no answer yet)')}${answerMark(q)}`);
  }
  for (const error of state.errors) lines.push(`warning: ${error}`);
  return lines.join('\n');
}

// ── Sessions of a run ────────────────────────────────────────────────────────────────────────────
//
// Two small files in the run folder tell who works on a run. Neither is run state. Each one holds
// the start time of its process, and a reader compares it with the process that has the PID now.
// So a file that a killed process left has no effect, also after the system gives its PID to
// another process.
//   watchers/<pid>   a `wait` command of a session runs: that session will get an answer.
//   session.json     a session that `start-session` started: { pid, lstart, started, log }.

/** The folder of the skill: `core.md` and the briefs, two levels above this file. */
const SKILL_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
/** An active run with no event for this long has no session that works on it. */
const IDLE_MS = 60 * 60 * 1000;

const watchersDir = (dir) => path.join(dir, 'watchers');
/** The marker files of the usage listeners of a run, one for each listener that runs. */
const listenersDir = (dir) => path.join(dir, 'usage-listeners');
/** Orders two listeners of one process that start in the same millisecond. */
let listenerCount = 0;
const sessionFile = (dir) => path.join(dir, 'session.json');

function readJsonOrNull(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * The start time of a process, as `ps` prints it: a text that is the same on each call. `null`
 * when no such process runs, also for a process that ended and that nobody collected (a zombie).
 * `undefined` when this system has no usable `ps`: the caller then trusts the PID alone.
 */
export function processStart(pid) {
  const out = spawnSync('ps', ['-o', 'stat=,lstart=', '-p', String(pid)], { encoding: 'utf8' });
  if (out.error) return undefined;
  const line = (out.stdout ?? '').trim();
  if (out.status !== 0 || line === '') return null;
  const [stat, ...rest] = line.split(/\s+/);
  return stat.startsWith('Z') ? null : rest.join(' ');
}

/** True when the process that wrote a marker still runs: the same PID with the same start time. */
export function processAlive(pid, lstart) {
  if (!Number.isInteger(pid) || pid <= 0 || !processRuns(pid)) return false;
  const start = processStart(pid);
  if (start === null) return false;
  return start === undefined || typeof lstart !== 'string' || start === lstart;
}

/**
 * The reminder that `ask`, `park` and `next` print while no answer watcher runs, and a question is
 * open or an answer from the admin page waits for its delivery: `{ watch: <text> }`, or `{}`. A rule that is only in the text of the skill is easy to
 * skip, and an answer from the admin page then reaches no session. A session with no terminal
 * starts no watcher (it ends, and the page starts a new one), so it gets no reminder.
 */
export function watchHint(root, runId, env = process.env) {
  if (env.TASK_MANAGER_NO_TERMINAL === '1') return {};
  // Not `load`: that refuses a finished run, and a reminder must never make a command fail.
  const dir = runDir(root, runId);
  const run = readJsonOrNull(path.join(dir, 'run.json'));
  if (!run || run.state === 'finished' || sessionsOf(dir).watchers.length) return {};
  const questions = foldLatest(readJsonl(path.join(dir, 'questions.jsonl')));
  const start = `Start one now, as a background command: L wait --run ${run.id} --timeout 900`;
  // An answer from the admin page that no watcher took: a watcher that starts now gives it at once.
  const waiting = questions.filter((q) => q.via === 'dashboard' && !q.delivered && q.answer !== null && q.answer !== undefined);
  if (waiting.length) return { watch: `An answer from the admin page waits (${waiting.map((q) => q.id).join(', ')}), and no answer watcher runs for this run. ${start}` };
  if (!openQuestions(questions).length) return {};
  return { watch: `No answer watcher runs for this run: an answer from the admin page does not reach you. ${start}` };
}

/** Who works on the run now: the PIDs of the live watchers, and the live started session or null. */
export function sessionsOf(dir, alive = processAlive) {
  const watchers = [];
  if (existsSync(watchersDir(dir))) {
    for (const name of readdirSync(watchersDir(dir))) {
      const pid = Number(name);
      if (alive(pid, readJsonOrNull(path.join(watchersDir(dir), name))?.lstart)) watchers.push(pid);
    }
  }
  const started = readJsonOrNull(sessionFile(dir));
  return { watchers, started: started && alive(started.pid, started.lstart) ? started : null };
}

/** Remove the markers of processes that ended. Only `start-session` calls it, under the run lock. */
function removeDeadMarkers(dir, alive = processAlive) {
  if (!existsSync(watchersDir(dir))) return;
  for (const name of readdirSync(watchersDir(dir))) {
    const file = path.join(watchersDir(dir), name);
    if (!alive(Number(name), readJsonOrNull(file)?.lstart)) rmSync(file, { force: true });
  }
}

/** The `resume` settings of this user: `{ enabled, command, args, checkouts }`, or a failure. */
export function readResumeConfig(root) {
  const file = configPath(root);
  const given = existsSync(file) ? readJsonOrNull(file) : {};
  if (given === null || typeof given !== 'object' || Array.isArray(given)) fail(`${file} is not a JSON object`);
  const resume = given.resume ?? {};
  if (typeof resume !== 'object' || Array.isArray(resume)) fail(`"resume" in ${file} must be an object`);
  const command = resume.command ?? 'claude';
  const args = resume.args ?? [];
  const checkouts = resume.checkouts ?? null;
  if (typeof command !== 'string' || command.trim() === '') fail(`"resume.command" in ${file} must be the name of a program`);
  if (!Array.isArray(args) || !args.every((a) => typeof a === 'string')) fail(`"resume.args" in ${file} must be a list of texts`);
  if (checkouts !== null && !(Array.isArray(checkouts) && checkouts.every((c) => typeof c === 'string' && path.isAbsolute(c)))) {
    fail(`"resume.checkouts" in ${file} must be a list of absolute paths`);
  }
  return { enabled: resume.enabled === true, command, args, checkouts };
}

/**
 * The permissions of a started session, as a settings text for the program. With no terminal the
 * session cannot ask, so it gets exactly what the run needs outside its checkout: it reads the
 * skill files and its own run folder, and it writes plans and reports. It must never edit the
 * skill (the ledger runs from there with no permission check), the settings file of the runs
 * root (a command in it runs in a shell), or a repository profile (it gives the rules of every
 * later run, and only the user approves a change). The deny rules hold also when the user's arguments
 * permit more.
 */
export function sessionSettings(root, runId) {
  const at = (...parts) => `/${path.join(...parts).split(path.sep).join('/')}`;
  const run = at(root, runId);
  return JSON.stringify({
    permissions: {
      allow: [`Read(${at(SKILL_DIR)}/**)`, `Read(${run}/**)`, `Edit(${run}/plans/**)`, `Edit(${run}/reports/**)`],
      deny: [`Edit(${at(SKILL_DIR)}/**)`, `Edit(${at(root, 'config.json')})`, `Edit(${at(root, 'profiles')}/**)`, `Edit(${run}/run.json)`, `Edit(${run}/*.jsonl)`, `Edit(${run}/session.json)`],
    },
  });
}

/** Variables that tie a process to the Claude session that started the admin server. */
const SESSION_ENV = /^(CLAUDECODE|CLAUDE_PID|CLAUDE_CODE_CHILD_SESSION|CLAUDE_CODE_SESSION_ID|CLAUDE_CODE_ENTRYPOINT|CLAUDE_CODE_MESSAGING_.*)$/;

/** The environment of a started session: this one, without the identity of another session. */
export function sessionEnv(root, env = process.env) {
  const kept = Object.fromEntries(Object.entries(env).filter(([key]) => !SESSION_ENV.test(key)));
  return { ...kept, TASK_MANAGER_RUNS: root, TASK_MANAGER_NO_TERMINAL: '1' };
}

function lastEventTime(dir) {
  const times = readJsonl(path.join(dir, 'events.jsonl')).map((e) => Date.parse(e.ts)).filter(Number.isFinite);
  return times.length ? Math.max(...times) : 0;
}

/**
 * Start a session that resumes the run, in the run's checkout, with no terminal. The admin page
 * asks for it when no session works on the run. It needs the user's explicit setting
 * (`resume.enabled` in config.json), because it starts a process that changes the checkout.
 * The run id is the only run value in the command line, and its form is checked. The program
 * starts with no shell.
 */
function startSessionUnlocked(root, runId, { spawnFn = spawn, alive = processAlive, at = Date.now(), evenIfActive = false } = {}) {
  const { dir, run } = load(root, runId);
  const config = readResumeConfig(root);
  if (!config.enabled) fail(`starting a session is off; set "resume": { "enabled": true } in ${configPath(root)}`);
  let isDirectory = false;
  try {
    isDirectory = path.isAbsolute(run.checkout) && statSync(run.checkout).isDirectory();
  } catch {
    // No such path.
  }
  if (!isDirectory) fail(`the checkout ${run.checkout} of this run does not exist, or is not a folder`);
  if (config.checkouts && !config.checkouts.some((c) => path.resolve(c) === path.resolve(run.checkout))) {
    fail(`the checkout ${run.checkout} is not in "resume.checkouts" of ${configPath(root)}`);
  }
  // An active run belongs to the session that works on it. Only a long silence shows that the
  // session is gone.
  // A session can end and leave its run `active`. The ledger cannot see that, so the user can say
  // it: `evenIfActive` is the user's word that no session of their own works on the run. A live
  // watcher and a live started session are still refused below.
  const inWork = run.state === 'active' && at - lastEventTime(dir) < IDLE_MS;
  if (inWork && !evenIfActive) {
    fail(`run ${run.id} is active: a session works on it. Start a session only for a paused run, or after ${IDLE_MS / 60_000} minutes with no event. If no session works on it, the user can start one with --even-if-active`);
  }
  removeDeadMarkers(dir, alive);
  const sessions = sessionsOf(dir, alive);
  if (sessions.watchers.length) fail(`a session watches run ${run.id} (process ${sessions.watchers.join(', ')}); it gets the answer itself`);
  if (sessions.started) fail(`a started session works on run ${run.id} (process ${sessions.started.pid})`);
  const log = path.join(dir, 'session.log');
  const out = openSync(log, 'a');
  let child;
  try {
    child = spawnFn(config.command, ['--settings', sessionSettings(root, run.id), ...config.args, '-p', `/task-manager resume ${run.id}`], {
      cwd: run.checkout,
      detached: true,
      stdio: ['ignore', out, out],
      env: sessionEnv(root),
    });
    child.on?.('error', () => {});
  } catch (error) {
    fail(`cannot start ${JSON.stringify(config.command)} in ${run.checkout}: ${error.message}`);
  } finally {
    closeSync(out);
  }
  if (!child.pid) fail(`cannot start ${JSON.stringify(config.command)} in ${run.checkout}; is the program installed and on the PATH?`);
  child.unref?.();
  const started = { pid: child.pid, lstart: processStart(child.pid) ?? null, started: now(), log };
  writeAtomic(sessionFile(dir), `${JSON.stringify(started)}\n`);
  addEvent(dir, { type: 'note', summary: `a session was started from the admin page (process ${child.pid})${inWork && evenIfActive ? '; the run was active, and the user said that no session works on it' : ''}` });
  return started;
}
export const startSession = locked(startSessionUnlocked);

// ── Wait for an answer ───────────────────────────────────────────────────────────────────────────

const isAnswered = (q) => q.answer !== null && q.answer !== undefined;

/**
 * The usage listener of a run: a background command that the orchestrator keeps running while
 * the usage gate is on. It needs no API, so it still runs when the usage limit stops every agent
 * and the orchestrator itself. It watches the current 5-hour window, and ends at the reset of that
 * window plus a margin, whatever the percent: a window can reach the limit between two saves of
 * the status line. The harness then starts the orchestrator again. It writes only its marker
 * file in `usage-listeners/` of the run folder, while it runs. Reasons:
 * - `reset`: the watched window reset. `armed` is true when the listener saw the threshold;
 * - `superseded`: a newer listener of the run is alive, in this session or in another: it watches
 *   now. Each listener has a marker file in `usage-listeners/` while it runs. A session with no
 *   terminal starts no listener, so it never supersedes one;
 *   `source` says what armed it: `numbers` (the status line), or `hit` (a hook recorded a limit
 *   hit; with no numbers, the reset is `estimated`: the hit plus 5 hours, the latest possible).
 *   When Claude Code reports that it continued after the hit, the listener drops that wake: the
 *   session is awake. When it reports that the limit reset in a sleep, the listener wakes at once;
 * - `bad_config`: the settings cannot be used, and no window is watched;
 * - `off`: the user turned the gate off;
 * - `run_finished`: the run is closed;
 * - `timeout`: `timeoutMs` passed first.
 */
export async function listenUsage(root, runId, { timeoutMs = 0, pollMs = 15000, now = () => Date.now(), handleSignals = false, alive = processAlive } = {}) {
  const dir = runDir(root, runId);
  readRunJson(dir);
  const markers = listenersDir(dir);
  // The order of the listeners uses the real time, also when a test gives its own clock. The name
  // also orders two listeners that start in the same millisecond.
  const me = { started: Date.now(), name: `${Date.now()}-${process.pid}-${(listenerCount += 1)}` };
  const marker = path.join(markers, me.name);
  // A closed session ends its background commands with a signal, and `finally` does not run then.
  const onSignal = (signal) => {
    rmSync(marker, { force: true });
    process.exit(128 + (signal === 'SIGINT' ? 2 : signal === 'SIGHUP' ? 1 : 15));
  };
  const signals = handleSignals ? ['SIGTERM', 'SIGINT', 'SIGHUP'] : [];
  for (const signal of signals) process.once(signal, onSignal);
  mkdirSync(markers, { recursive: true });
  writeFileSync(marker, JSON.stringify({ pid: process.pid, lstart: processStart(process.pid) ?? null, started: me.started }));
  try {
    return await listen();
  } finally {
    rmSync(marker, { force: true });
    for (const signal of signals) process.off(signal, onSignal);
  }

  /** True when a newer listener of this run is alive. A marker of a dead process does not count. */
  function newerListener() {
    for (const name of readdirSync(markers)) {
      if (name === me.name) continue;
      const other = readJsonOrNull(path.join(markers, name));
      if (!other || !alive(other.pid, other.lstart)) continue;
      if (other.started > me.started || (other.started === me.started && name > me.name)) return true;
    }
    return false;
  }

  async function listen() {
  const started = now();
  let watch = null;
  const result = (w) => ({
    reason: 'reset',
    source: w.hitAt === undefined ? 'numbers' : 'hit',
    armed: w.armed,
    ...(w.fiveHourPct !== undefined ? { fiveHourPct: w.fiveHourPct } : {}),
    resetsAt: localTime(w.resetsAtSeconds),
    ...(w.estimated ? { estimated: true } : {}),
  });
  for (;;) {
    if (readRunJson(dir).state === 'finished') return { reason: 'run_finished' };
    if (newerListener()) return { reason: 'superseded' };
    const t = now();
    const tSeconds = t / 1000;
    // Not live: the listener runs also while the limit stops every turn, and needs the hit
    // until its reset.
    const gate = usageGate(root, { now: t, live: false });
    if (gate.reason === 'off') return { reason: 'off' };
    if (GATE_FAULTS.includes(gate.reason) && watch === null) return { reason: gate.reason, error: gate.error, fix: gate.fix };
    if (watch !== null && watch.hitAt !== undefined) {
      // Claude Code continued the session after the hit: it is awake, and needs no second wake.
      if (resumedAfter(root, watch.hitAt, ['auto_resume_fired'])) watch = null;
      // The limit reset while the computer slept, and the session waits for a key: wake it now.
      else if (resumedAfter(root, watch.hitAt, ['auto_resume_stale'])) return result(watch);
    }
    if (gate.reason === 'limit_hit') {
      if (watch === null || watch.hitAt !== gate.hitAtSeconds) {
        watch = { resetsAtSeconds: gate.resetsAtSeconds, armed: true, hitAt: gate.hitAtSeconds, estimated: gate.estimated, fiveHourPct: gate.fiveHourPct };
      }
    } else if (gate.resetsAtSeconds !== undefined && gate.resetsAtSeconds > tSeconds && (watch === null || watch.hitAt === undefined)) {
      if (watch === null || gate.resetsAtSeconds > watch.resetsAtSeconds + 60) {
        // A first window, or a later one: a window that ended before was already a wake.
        watch = { resetsAtSeconds: gate.resetsAtSeconds, armed: false, fiveHourPct: gate.fiveHourPct };
      }
      if (Math.abs(gate.resetsAtSeconds - watch.resetsAtSeconds) <= 60) {
        watch.fiveHourPct = Math.max(watch.fiveHourPct, gate.fiveHourPct);
        if (gate.fiveHourPct >= gate.threshold) watch.armed = true;
      }
    }
    const wakeMs = watch === null ? null : (watch.resetsAtSeconds + RESUME_MARGIN_SECONDS) * 1000;
    if (wakeMs !== null && t >= wakeMs) return result(watch);
    if (timeoutMs > 0 && t - started >= timeoutMs) return { reason: 'timeout' };
    // Sleep to the wake time itself when it is near: the signal must not come up to one poll late.
    const limits = [pollMs];
    if (wakeMs !== null) limits.push(wakeMs - t);
    if (timeoutMs > 0) limits.push(started + timeoutMs - t);
    await new Promise((done) => setTimeout(done, Math.max(1, Math.min(...limits))));
  }
  }
}

/**
 * Resolve when a question of the run gets an answer, from the session or from the admin page. The
 * orchestrator runs this in the background: the harness starts the session again when the command
 * ends. It gives:
 *   - an answer to a question that was open at some time during this wait, also a question that
 *     was asked after the wait started;
 *   - an answer from the admin page that no earlier wait gave to the session. This covers an
 *     answer that came between `ask` and the start of this wait, or while no wait ran.
 * It marks each admin-page answer that it gives as `delivered`, so the next wait does not give it
 * again. That mark is its only write. It reads the marks again under the run lock before it
 * writes, so two waits on one run never give the same admin-page answer. It also ends when the run
 * is finished, when no question is open, or after `timeoutMs`.
 */
export async function waitForAnswer(root, runId, { timeoutMs = 0, pollMs = 2000, handleSignals = false } = {}) {
  const dir = runDir(root, runId);
  const file = path.join(dir, 'questions.jsonl');
  readRunJson(dir);
  const watched = new Set();
  const started = Date.now();
  const fromPage = (q) => q.via === 'dashboard';
  // Tell the admin page that a session will get the answer, while this wait runs.
  const marker = path.join(watchersDir(dir), String(process.pid));
  // A closed session ends its background commands with a signal, and `finally` does not run then.
  // The handlers come before the marker: a signal that arrives with no handler ends the process at
  // once, and a marker that is written just before it would stay.
  const onSignal = (signal) => {
    rmSync(marker, { force: true });
    process.exit(128 + (signal === 'SIGINT' ? 2 : signal === 'SIGHUP' ? 1 : 15));
  };
  const signals = handleSignals ? ['SIGTERM', 'SIGINT', 'SIGHUP'] : [];
  for (const signal of signals) process.once(signal, onSignal);
  try {
    mkdirSync(watchersDir(dir), { recursive: true });
    writeFileSync(marker, JSON.stringify({ lstart: processStart(process.pid) ?? null }));
  } catch {
    // The marker is a hint for the page. The wait works without it.
  }
  try {
    return await poll();
  } finally {
    // The marker goes first: without a handler, a signal ends the process at once.
    rmSync(marker, { force: true });
    for (const signal of signals) process.off(signal, onSignal);
  }

  async function poll() {
  for (;;) {
    const questions = foldLatest(readJsonl(file));
    // A session answer is news only for a wait that saw the question open. An admin-page answer
    // is news until one wait takes it.
    const give = questions.filter((q) => isAnswered(q) && !fromPage(q) && watched.has(q.id));
    const candidates = questions.filter((q) => isAnswered(q) && fromPage(q) && !q.delivered);
    if (candidates.length) {
      // A busy lock or a write error must not end the watcher, and must not drop an answer that
      // already has its mark: `give` keeps it, and the next poll tries the other answers again.
      try {
        withLock(dir, () => {
          const taken = new Set(foldLatest(readJsonl(file)).filter((q) => q.delivered).map((q) => q.id));
          for (const q of candidates) {
            if (taken.has(q.id)) continue;
            appendLine(file, { ts: now(), id: q.id, delivered: true });
            give.push(q);
          }
        });
      } catch (error) {
        if (!(error instanceof LedgerError) && give.length === 0) throw error;
      }
    }
    if (give.length) {
      return { answered: give.map((q) => ({ id: q.id, layer: q.layer ?? null, answer: q.answer, via: q.via ?? 'session', ...(q.confirmed ? { confirmed: true } : {}) })), reason: 'answered' };
    }
    const open = openQuestions(questions);
    for (const q of open) watched.add(q.id);
    if (open.length === 0) return { answered: [], reason: 'no_open_question' };
    if (readRunJson(dir).state === 'finished') return { answered: [], reason: 'run_finished' };
    if (timeoutMs > 0 && Date.now() - started >= timeoutMs) return { answered: [], reason: 'timeout' };
    await new Promise((done) => setTimeout(done, pollMs));
  }
  }
}
