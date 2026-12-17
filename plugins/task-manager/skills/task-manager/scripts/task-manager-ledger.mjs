#!/usr/bin/env node
/**
 * The only writer of task-manager run state. The orchestrator calls it at every event, so no
 * agent edits run JSON by hand. Each command validates its input, writes, and prints one line of
 * JSON. A validation error prints `error: <reason>` on stderr and exits 1.
 *
 * Usage (from the root of the project's checkout):
 *   node <task-manager skill folder>/scripts/task-manager-ledger.mjs <command> [options]
 *
 * The root folder is $TASK_MANAGER_RUNS, default ~/.task-manager/runs.
 * The commands and the data model are in core.md, "Run folder and the ledger".
 */
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import * as path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import {
  LedgerError,
  addDecision,
  addLayers,
  addEventCommand,
  addFinding,
  addMainPlan,
  addFollowup,
  addUsage,
  discard,
  watchHint,
  answer,
  ask,
  followupFiled,
  initRun,
  listRuns,
  notifyTest,
  park,
  readRun,
  resolve,
  resolveRoot,
  rule,
  setLayer,
  setRun,
  show,
  showLayer,
  startSession,
  unpark,
  waitForAnswer,
  listenUsage,
} from './lib/task-manager-core.mjs';
import { permissionSync } from './lib/task-manager-permissions.mjs';
import { profileInfo, profileSnapshot, profileWrite } from './lib/task-manager-profile.mjs';
import { readGateSettings, recordUsageEvent, statusLine, usageGate, writeGateSettings } from './lib/task-manager-usage-gate.mjs';

const OPTIONS = {
  run: { type: 'string' },
  layer: { type: 'string' },
  id: { type: 'string' },
  set: { type: 'string', multiple: true },
  option: { type: 'string', multiple: true },
  pros: { type: 'string', multiple: true },
  cons: { type: 'string', multiple: true },
  recommend: { type: 'string' },
  authorization: { type: 'boolean' },
  title: { type: 'string' },
  checkout: { type: 'string' },
  kind: { type: 'string' },
  'request-file': { type: 'string' },
  'layers-file': { type: 'string' },
  question: { type: 'string' },
  answer: { type: 'string' },
  tip: { type: 'string' },
  base: { type: 'string' },
  'base-tip': { type: 'string' },
  head: { type: 'string' },
  'last-reviewed': { type: 'string' },
  type: { type: 'string' },
  summary: { type: 'string' },
  round: { type: 'string' },
  sha: { type: 'string' },
  pr: { type: 'string' },
  url: { type: 'string' },
  severity: { type: 'string' },
  file: { type: 'string' },
  line: { type: 'string' },
  defect: { type: 'string' },
  'expected-fix': { type: 'string' },
  ruling: { type: 'string' },
  reason: { type: 'string' },
  state: { type: 'string' },
  body: { type: 'string' },
  'data-loss': { type: 'boolean' },
  'session-only': { type: 'boolean' },
  merge: { type: 'boolean' },
  withdraw: { type: 'string', multiple: true },
  'dry-run': { type: 'boolean' },
  'even-if-active': { type: 'boolean' },
  via: { type: 'string' },
  confirm: { type: 'string' },
  timeout: { type: 'string' },
  issue: { type: 'string' },
  role: { type: 'string' },
  agent: { type: 'string' },
  model: { type: 'string' },
  tokens: { type: 'string' },
  'tool-uses': { type: 'string' },
  'duration-ms': { type: 'string' },
  cost: { type: 'string' },
  clone: { type: 'string', multiple: true },
  write: { type: 'boolean' },
  expect: { type: 'string' },
  snapshot: { type: 'boolean' },
  'run-rules': { type: 'string' },
  enable: { type: 'boolean' },
  disable: { type: 'boolean' },
  threshold: { type: 'string' },
};

function need(values, name) {
  if (values[name] === undefined) throw new LedgerError(`--${name} is required`);
  return values[name];
}

/** The options of a question, with their pros and cons, for `ask` and `park`. */
function choiceArgs(values) {
  return { options: values.option, pros: values.pros, cons: values.cons, recommended: values.recommend, authorization: values.authorization };
}

function pairs(values) {
  const list = values.set ?? [];
  if (list.length === 0) throw new LedgerError('give at least one --set key=value');
  return list.map((item) => {
    const index = item.indexOf('=');
    if (index < 1) throw new LedgerError(`--set needs key=value; got ${JSON.stringify(item)}`);
    return [item.slice(0, index), item.slice(index + 1)];
  });
}

function readJsonFile(file, what) {
  let raw;
  try {
    raw = readFileSync(file, 'utf8');
  } catch {
    throw new LedgerError(`cannot read the ${what} file ${file}`);
  }
  if (what === 'request') return raw;
  try {
    return JSON.parse(raw);
  } catch {
    throw new LedgerError(`the ${what} file ${file} is not valid JSON`);
  }
}

const COMMANDS = {
  init: (v, root) =>
    initRun(root, {
      title: need(v, 'title'),
      checkout: need(v, 'checkout'),
      request: readJsonFile(need(v, 'request-file'), 'request'),
      layers: readJsonFile(need(v, 'layers-file'), 'layers'),
      kind: v.kind,
      dryRun: v['dry-run'],
    }),
  add: (v, root) => addLayers(root, need(v, 'run'), readJsonFile(need(v, 'layers-file'), 'layers'), { withdraw: v.withdraw ?? [] }),
  layer: (v, root) => setLayer(root, need(v, 'run'), need(v, 'layer'), pairs(v), v.summary),
  discard: (v, root, env) => {
    // A discard ends a task with no outcome: only the user asks for it, in a session that the user reads.
    if (env.TASK_MANAGER_NO_TERMINAL === '1') throw new LedgerError('a session with no terminal cannot discard a task; only the user asks for a discard, in a session');
    return discard(root, need(v, 'run'), need(v, 'layer'), { reason: need(v, 'reason') });
  },
  run: (v, root) => setRun(root, need(v, 'run'), pairs(v), v.summary),
  decision: (v, root) => addDecision(root, need(v, 'run'), need(v, 'question'), need(v, 'answer')),
  event: (v, root) =>
    addEventCommand(root, need(v, 'run'), {
      type: need(v, 'type'),
      layer: v.layer,
      summary: need(v, 'summary'),
      round: v.round,
      sha: v.sha,
      pr: v.pr,
      url: v.url,
    }),
  ask: (v, root, env) => ({ ...ask(root, need(v, 'run'), { layer: v.layer, question: need(v, 'question'), ...choiceArgs(v), sessionOnly: v['session-only'], merge: v.merge }), ...watchHint(root, v.run, env) }),
  answer: (v, root) => answer(root, need(v, 'run'), need(v, 'id'), need(v, 'answer'), v.via, v.confirm),
  park: (v, root, env) => ({
    ...park(root, need(v, 'run'), need(v, 'layer'), { question: v.question, questionId: v.id, ...choiceArgs(v), tip: need(v, 'tip'), sessionOnly: v['session-only'] }),
    ...watchHint(root, v.run, env),
  }),
  unpark: (v, root) =>
    unpark(root, need(v, 'run'), need(v, 'layer'), {
      base: need(v, 'base'),
      baseTip: need(v, 'base-tip'),
      head: need(v, 'head'),
      lastReviewed: v['last-reviewed'],
    }),
  'main-plan': (v, root) => addMainPlan(root, need(v, 'run'), need(v, 'file')),
  next: (v, root, env) => {
    const state = readRun(root, need(v, 'run'));
    return { next: state.next, ready: state.ready, held: state.held, working: state.working, parallel: state.run.parallel ?? 1, ...watchHint(root, v.run, env) };
  },
  finding: (v, root) =>
    addFinding(root, need(v, 'run'), need(v, 'layer'), {
      round: need(v, 'round'),
      severity: need(v, 'severity'),
      file: need(v, 'file'),
      line: v.line,
      defect: need(v, 'defect'),
      expectedFix: v['expected-fix'],
    }),
  rule: (v, root) => rule(root, need(v, 'run'), need(v, 'layer'), need(v, 'id'), { ruling: need(v, 'ruling'), reason: v.reason }),
  resolve: (v, root) => resolve(root, need(v, 'run'), need(v, 'layer'), need(v, 'id'), { state: need(v, 'state'), sha: v.sha }),
  followup: (v, root) =>
    addFollowup(root, need(v, 'run'), { layer: v.layer, title: need(v, 'title'), body: need(v, 'body'), dataLoss: v['data-loss'] }),
  'followup-filed': (v, root) => followupFiled(root, need(v, 'run'), need(v, 'id'), need(v, 'issue')),
  list: (v, root) => listRuns(root, { checkout: v.checkout, states: v.state ? v.state.split(',') : undefined }),
  usage: (v, root) =>
    addUsage(root, need(v, 'run'), { layer: v.layer, role: need(v, 'role'), agent: v.agent, model: v.model, tokens: v.tokens, toolUses: v['tool-uses'], durationMs: v['duration-ms'], cost: v.cost }),
  'notify-test': (v, root) => notifyTest(root),
  'usage-gate': (v, root, env) => {
    if (v.enable && v.disable) throw new LedgerError('give --enable or --disable, not both');
    if (v.threshold !== undefined && !v.enable) throw new LedgerError('--threshold goes with --enable');
    if (!v.enable && !v.disable) return { settings: readGateSettings(root), check: usageGate(root) };
    // The gate is a setting of the user for all runs: a session that nobody watches never changes it.
    if (env.TASK_MANAGER_NO_TERMINAL === '1') throw new LedgerError('a session with no terminal cannot change the usage gate; the user changes it in a session');
    const threshold = v.threshold === undefined ? undefined : Number(v.threshold);
    let settings;
    try {
      settings = writeGateSettings(root, { enable: Boolean(v.enable), threshold });
    } catch (error) {
      throw new LedgerError(error.message);
    }
    return { settings, check: usageGate(root) };
  },
  'start-session': (v, root) => startSession(root, need(v, 'run'), { evenIfActive: v['even-if-active'] }),
  show: (v, root) => (v.layer ? showLayer(root, need(v, 'run'), v.layer) : show(root, need(v, 'run'))),
  profile: (v, root, env) => {
    const checkout = need(v, 'checkout');
    if (v.write && v.snapshot) throw new LedgerError('give --write or --snapshot, not both');
    if (v.snapshot) return profileSnapshot(root, { checkout, run: need(v, 'run'), runRules: v['run-rules'], base: v.file });
    if (v.write) {
      // The repository profile gives the rules of every later run: only the user approves a change.
      if (env.TASK_MANAGER_NO_TERMINAL === '1') throw new LedgerError('a session with no terminal cannot change the repository profile; the user must approve it in a session');
      return profileWrite(root, { checkout, source: need(v, 'file'), expect: need(v, 'expect'), summary: need(v, 'summary'), run: v.run });
    }
    return profileInfo(root, { checkout });
  },
  permissions: (v, root, env) => {
    // A session that nobody watches must never give itself a permission: only the user approves one.
    if (v.write && env.TASK_MANAGER_NO_TERMINAL === '1') throw new LedgerError('a session with no terminal cannot add permissions; the user must approve them in a session');
    return permissionSync(root, {
      checkout: need(v, 'checkout'),
      clones: v.clone ?? [],
      write: v.write === true,
      userDir: env.CLAUDE_CONFIG_DIR || path.join(homedir(), '.claude'),
    });
  },
};

export function main(argv, env = process.env) {
  const [command, ...rest] = argv;
  if (!command || !Object.hasOwn(COMMANDS, command)) {
    return { code: 1, stderr: `error: unknown command ${JSON.stringify(command ?? '')}; one of ${Object.keys(COMMANDS).join(', ')}, wait, usage-listener, statusline, usage-event` };
  }
  try {
    const { values } = parseArgs({ args: rest, options: OPTIONS, strict: true, allowPositionals: false });
    // A flag that promises no write must never be ignored by a command that writes.
    if (values['dry-run'] && command !== 'init') throw new LedgerError('--dry-run applies to init only');
    const result = COMMANDS[command](values, resolveRoot(env), env);
    return { code: 0, stdout: typeof result === 'string' ? result : JSON.stringify(result) };
  } catch (error) {
    if (error instanceof LedgerError || error?.code?.startsWith?.('ERR_PARSE_ARGS')) {
      return { code: 1, stderr: `error: ${error.message}` };
    }
    throw error;
  }
}

/** `wait --run <id> [--timeout <seconds>]`: the one command that does not end at once. */
export async function waitCommand(rest, env = process.env) {
  try {
    const { values } = parseArgs({ args: rest, options: OPTIONS, strict: true, allowPositionals: false });
    const seconds = values.timeout === undefined ? 0 : Number(values.timeout);
    if (!Number.isFinite(seconds) || seconds < 0) throw new LedgerError(`--timeout must be a number of seconds; got ${JSON.stringify(values.timeout)}`);
    const result = await waitForAnswer(resolveRoot(env), need(values, 'run'), { timeoutMs: seconds * 1000, handleSignals: true });
    return { code: 0, stdout: JSON.stringify(result) };
  } catch (error) {
    if (error instanceof LedgerError || error?.code?.startsWith?.('ERR_PARSE_ARGS')) return { code: 1, stderr: `error: ${error.message}` };
    throw error;
  }
}

/**
 * `usage-listener --run <id> [--timeout <seconds>]`: the listener of the usage gate. Like `wait`,
 * it does not end at once: the orchestrator runs it as a background command.
 */
export async function usageListenerCommand(rest, env = process.env) {
  try {
    const { values } = parseArgs({ args: rest, options: OPTIONS, strict: true, allowPositionals: false });
    const seconds = values.timeout === undefined ? 0 : Number(values.timeout);
    if (!Number.isFinite(seconds) || seconds < 0) throw new LedgerError(`--timeout must be a number of seconds; got ${JSON.stringify(values.timeout)}`);
    const result = await listenUsage(resolveRoot(env), need(values, 'run'), { timeoutMs: seconds * 1000, handleSignals: true });
    return { code: 0, stdout: JSON.stringify(result) };
  } catch (error) {
    if (error instanceof LedgerError || error?.code?.startsWith?.('ERR_PARSE_ARGS')) return { code: 1, stderr: `error: ${error.message}` };
    throw error;
  }
}

/**
 * `statusline`: the command of the Claude Code status line. It reads the status line JSON on
 * stdin, saves the rate limits for `usage-gate`, and prints one line. It always exits 0: a status
 * line that fails shows nothing.
 */
export function statusLineCommand(input, env = process.env) {
  let root;
  try {
    root = resolveRoot(env);
  } catch {
    return { code: 0, stdout: 'usage: n/a' };
  }
  return { code: 0, stdout: statusLine(root, input) };
}

/**
 * `usage-event`: the command of the plugin's hooks (`hooks/hooks.json`). It reads the hook input
 * on stdin and records a usage-limit hit, or what Claude Code did at the reset. It prints nothing
 * and always exits 0: a hook must never disturb the session.
 */
export function usageEventCommand(input, env = process.env) {
  try {
    recordUsageEvent(resolveRoot(env), input);
  } catch {
    // Nothing to report: the hook has no reader.
  }
  return { code: 0 };
}

function readStdin() {
  try {
    return readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const argv = process.argv.slice(2);
  const { code, stdout, stderr } =
    argv[0] === 'wait'
      ? await waitCommand(argv.slice(1))
      : argv[0] === 'usage-listener'
        ? await usageListenerCommand(argv.slice(1))
        : argv[0] === 'statusline'
          ? statusLineCommand(readStdin())
          : argv[0] === 'usage-event'
            ? usageEventCommand(readStdin())
            : main(argv);
  if (stdout) process.stdout.write(`${stdout}\n`);
  if (stderr) process.stderr.write(`${stderr}\n`);
  process.exitCode = code;
}
