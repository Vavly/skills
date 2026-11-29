/**
 * The permission rules of the clones of one repository.
 *
 * When the user approves an action with "do not ask again", Claude Code records the rule in the
 * `.claude/settings.local.json` of that clone only. A run in another clone of the same repository
 * then asks for the same action again, and a session with no terminal stops at it. This module
 * finds the clones of a checkout, and the allow rules and additional directories that one clone
 * has and another clone does not have. With `write`, it adds them to each clone that misses them.
 *
 * - A clone is the top folder of a git repository whose `origin` remote is the same repository.
 *   Each clone has one canonical path (its real path), so a symlink to a clone is the same clone,
 *   and a subfolder of a clone is not a clone. The candidates come from the runs of the runs root,
 *   from `resume.checkouts` in its config.json, and from `clones` given by the caller. The remote
 *   is the trust boundary: a rule never goes to another repository.
 * - Only `settings.local.json` is a source. A rule in a tracked `settings.json` belongs to a branch,
 *   and git carries it already.
 * - A rule that names the path of its own clone names the path of the other clone in the copy.
 *   `git -C <clone A> show ...` becomes `git -C <clone B> show ...`.
 * - A rule that a deny rule of any clone, or of the user, names exactly is never added.
 * - A write never removes a rule. It never writes a file that git does not ignore (a commit must
 *   not carry approvals of this machine), and never replaces a symlink.
 */
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import * as path from 'node:path';
import process from 'node:process';
import { LedgerError, listRuns, readResumeConfig } from './task-manager-core.mjs';

const LOCAL = path.join('.claude', 'settings.local.json');
const SHARED = path.join('.claude', 'settings.json');

function realOrSame(p) {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

/**
 * The identity of a remote. A host URL becomes `host/owner/repo` in lowercase, so that the SSH
 * and the HTTPS URL match. A local path becomes `file:<real absolute path>`, resolved against the
 * clone (`base`) when it is relative, and keeps its case: two folders are two repositories.
 */
export function repoKey(url, base = process.cwd()) {
  const given = String(url).trim();
  if (/^file:\/\//i.test(given)) return `file:${realOrSame(path.resolve(given.replace(/^file:\/\//i, '')))}`;
  const full = given.match(/^[a-z][a-z0-9+.-]*:\/\/(?:[^@/]*@)?([^/:]+)(?::\d+)?\/(.+)$/i);
  const scp = full ? null : given.match(/^(?:[^@/]+@)?([^/:]+):(?!\/)(.+)$/);
  const match = full ?? scp;
  if (!match) return `file:${realOrSame(path.resolve(base, given)).replace(/\/+$/, '')}`;
  return `${match[1]}/${match[2]}`.replace(/\/+$/, '').replace(/\.git$/, '').toLowerCase();
}

function git(dir, args) {
  const result = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
  return { ok: result.status === 0, out: (result.stdout ?? '').trim() };
}

/**
 * The clone at `dir`: `{ path, repo }`, with the real path of the top folder. Or `{ reason }`
 * when `dir` is not the top folder of a git repository with an `origin` remote.
 */
function cloneAt(dir) {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return { reason: 'the folder does not exist' };
  const top = git(dir, ['rev-parse', '--show-toplevel']);
  if (!top.ok || !top.out) return { reason: 'not a git repository' };
  const real = realpathSync(top.out);
  if (real !== realpathSync(dir)) return { reason: 'a subfolder of a clone, not its top folder' };
  const origin = git(real, ['remote', 'get-url', 'origin']);
  if (!origin.ok || !origin.out) return { reason: 'no origin remote' };
  return { path: real, repo: repoKey(origin.out, real) };
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * The rule of clone `from`, for clone `to`: each place that names a path of `from` (one path, or
 * a list of the spellings of that clone) names the path of `to`. A longer path that only starts
 * with the same text (`/a/app-2` for `/a/app`) stays.
 */
export function moveRule(rule, from, to) {
  let out = rule;
  // The longest spelling first, so that a short spelling never cuts a long one.
  for (const spelling of [from].flat().sort((a, b) => b.length - a.length)) {
    if (spelling === to) continue;
    out = out.replace(new RegExp(`(?<![\\w.-])${escapeRegExp(spelling)}(?![\\w.-])`, 'g'), to);
  }
  return out;
}

/** An entry of `additionalDirectories` as an absolute path: `~` is the home folder, and a relative entry is relative to its clone. */
export function directoryOf(entry, clone, home = homedir()) {
  if (entry === '~' || entry.startsWith('~/')) return path.join(home, entry.slice(1));
  return path.resolve(clone, entry);
}

function stringList(value, name, file) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every((v) => typeof v === 'string')) {
    throw new LedgerError(`"permissions.${name}" in ${file} must be a list of texts`);
  }
  return value;
}

/** The permissions of one settings file. A missing file has none. A file that cannot be read or parsed is an error. */
function readSettings(file) {
  if (!existsSync(file)) return { exists: false, data: {}, allow: [], deny: [], dirs: [] };
  let raw;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (error) {
    throw new LedgerError(`cannot read ${file}: ${error.code ?? error.message}`);
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new LedgerError(`${file} is not valid JSON`);
  }
  if (data === null || typeof data !== 'object' || Array.isArray(data)) throw new LedgerError(`${file} is not a JSON object`);
  const perms = data.permissions ?? {};
  if (perms === null || typeof perms !== 'object' || Array.isArray(perms)) throw new LedgerError(`"permissions" in ${file} must be an object`);
  return {
    exists: true,
    data,
    allow: stringList(perms.allow, 'allow', file),
    deny: stringList(perms.deny, 'deny', file),
    dirs: stringList(perms.additionalDirectories, 'additionalDirectories', file),
  };
}

/** A settings file, or an empty one with the error, so that one bad file never stops the check. */
function readOrError(file) {
  try {
    return { ...readSettings(file), error: null };
  } catch (error) {
    if (!(error instanceof LedgerError)) throw error;
    return { exists: true, data: null, allow: [], deny: [], dirs: [], error: error.message };
  }
}

/** Why a write to this clone's local settings must not happen, or null. */
function writeBlock(dir, local) {
  if (local.error) return local.error;
  const file = path.join(dir, LOCAL);
  // lstat, not existsSync: a link to a missing file is still a link, and a rename would replace it.
  let link = false;
  try {
    link = lstatSync(file).isSymbolicLink();
  } catch {
    link = false;
  }
  if (link) return `${file} is a symlink; change the file that it points to by hand`;
  if (!git(dir, ['check-ignore', '-q', LOCAL]).ok) return `git does not ignore ${LOCAL} in ${dir}, so a commit can carry it. Add it to .gitignore first.`;
  return null;
}

/** The clones of `checkout`, the checkout first, each with every spelling of its path that a run used. */
export function findClones(root, anchor, extra, warnings) {
  const candidates = [anchor];
  for (const run of listRuns(root).runs) {
    if (typeof run.checkout === 'string' && path.isAbsolute(run.checkout)) candidates.push(path.resolve(run.checkout));
  }
  try {
    for (const c of readResumeConfig(root).checkouts ?? []) candidates.push(path.resolve(c));
  } catch (error) {
    if (!(error instanceof LedgerError)) throw error;
    warnings.push(`the resume checkouts were not read: ${error.message}`);
  }
  const given = extra.map((c) => {
    if (!path.isAbsolute(c)) throw new LedgerError(`--clone must be an absolute path; got ${JSON.stringify(c)}`);
    return path.resolve(c);
  });
  candidates.push(...given);

  const own = cloneAt(anchor);
  if (!own.path) return { own, clones: [], skipped: [] };
  const clones = new Map();
  const skipped = [];
  for (const dir of new Set(candidates)) {
    const found = dir === anchor ? own : cloneAt(dir);
    if (found.path && found.repo === own.repo) {
      if (!clones.has(found.path)) clones.set(found.path, { path: found.path, spellings: new Set([found.path]) });
      clones.get(found.path).spellings.add(dir);
    } else if (given.includes(dir)) {
      // Only a folder that the caller named is worth a line: the runs of other projects are not.
      skipped.push({ checkout: dir, reason: found.path ? 'a clone of another repository' : found.reason });
    }
  }
  return { own, clones: [...clones.values()].map((c) => ({ path: c.path, spellings: [...c.spellings] })), skipped };
}

/** For each clone, what the other clones permit and it does not. */
function compare(clones, user, home) {
  const settings = new Map(clones.map((c) => [c.path, { local: readOrError(path.join(c.path, LOCAL)), shared: readOrError(path.join(c.path, SHARED)) }]));
  return clones.map((clone) => {
    const dir = clone.path;
    const own = settings.get(dir);
    // A rule of this clone can name it with another spelling (a symlink): compare the real-path form too.
    const ownRules = [...own.local.allow, ...own.shared.allow];
    const present = new Set([...ownRules, ...ownRules.map((r) => moveRule(r, clone.spellings, dir)), ...user.allow]);
    const presentDirs = new Set([...own.local.dirs, ...own.shared.dirs, ...user.dirs].map((d) => directoryOf(d, dir, home)));
    // A deny rule of any clone holds for every clone: a rule that the user refused in one clone
    // must not come back into another one through this copy.
    const denied = new Set(user.deny);
    for (const other of clones) {
      const s = settings.get(other.path);
      for (const rule of [...s.local.deny, ...s.shared.deny]) denied.add(moveRule(rule, other.spellings, dir));
    }
    const missing = new Map();
    const refused = new Map();
    const missingDirs = new Map();
    const add = (map, key, value) => map.set(key, [...(map.get(key) ?? []), value]);
    for (const other of clones) {
      if (other.path === dir) continue;
      const source = settings.get(other.path).local;
      for (const original of source.allow) {
        const rule = moveRule(original, other.spellings, dir);
        if (present.has(rule)) continue;
        add(denied.has(rule) ? refused : missing, rule, { from: other.path, original });
      }
      for (const entry of source.dirs) {
        const original = directoryOf(entry, other.path, home);
        const directory = path.resolve(moveRule(original, other.spellings, dir));
        if (!presentDirs.has(directory)) add(missingDirs, directory, { from: other.path, original });
      }
    }
    const list = (map, key) => [...map].map(([value, sources]) => ({ [key]: value, from: sources.map((s) => s.from), sources }));
    return {
      checkout: dir,
      file: path.join(dir, LOCAL),
      missing: list(missing, 'rule'),
      missingDirectories: list(missingDirs, 'directory'),
      denied: list(refused, 'rule'),
      error: own.local.error ?? own.shared.error,
      blocked: writeBlock(dir, own.local),
    };
  });
}

/**
 * Everything that a write adds, as the source clone has it: one line for each approval, with the
 * clones that get it. This is the text that the user must see before the yes.
 */
function proposals(state) {
  const rules = new Map();
  const dirs = new Map();
  const put = (map, key, from, to) => {
    const entry = map.get(key) ?? { from: new Set(), to: new Set() };
    entry.from.add(from);
    entry.to.add(to);
    map.set(key, entry);
  };
  for (const clone of state) {
    if (clone.blocked) continue;
    for (const m of clone.missing) for (const s of m.sources) put(rules, s.original, s.from, clone.checkout);
    for (const m of clone.missingDirectories) for (const s of m.sources) put(dirs, s.original, s.from, clone.checkout);
  }
  const list = (map, key) => [...map].map(([value, e]) => ({ [key]: value, from: [...e.from], to: [...e.to] }));
  return { proposed: list(rules, 'rule'), proposedDirectories: list(dirs, 'directory') };
}

/** The user's own settings apply to every clone, so a rule there is in every clone already. */
function userSettings(userDir, warnings) {
  if (!userDir) return { allow: [], deny: [], dirs: [] };
  const read = readOrError(path.join(userDir, 'settings.json'));
  if (read.error) warnings.push(`the user settings were not read: ${read.error}`);
  return read;
}

/** Write through a temp file and a rename, with the mode of the old file (it can hold secrets in `env`). */
function writeAtomic(file, text) {
  const mode = existsSync(file) ? statSync(file).mode & 0o777 : 0o600;
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, text, { mode });
  chmodSync(tmp, mode);
  renameSync(tmp, file);
}

/** Add the missing rules of one clone. It reads the file again, so that a rule added since stays. */
function addToClone(clone, home) {
  const block = writeBlock(clone.checkout, readOrError(clone.file));
  if (block) throw new LedgerError(block);
  const now = readSettings(clone.file);
  const data = now.data;
  const perms = (data.permissions ??= {});
  const allow = [...now.allow];
  for (const { rule } of clone.missing) if (!allow.includes(rule)) allow.push(rule);
  const dirs = [...now.dirs];
  for (const { directory } of clone.missingDirectories) {
    if (!dirs.some((d) => directoryOf(d, clone.checkout, home) === directory)) dirs.push(directory);
  }
  if (clone.missing.length) perms.allow = allow;
  if (clone.missingDirectories.length) perms.additionalDirectories = dirs;
  mkdirSync(path.dirname(clone.file), { recursive: true });
  writeAtomic(clone.file, `${JSON.stringify(data, null, 2)}\n`);
}

const needsWork = (c) => c.missing.length > 0 || c.missingDirectories.length > 0;

/** The output form of a clone: the sources of each item are internal. */
const shown = (c) => ({
  ...c,
  missing: c.missing.map(({ rule, from }) => ({ rule, from })),
  missingDirectories: c.missingDirectories.map(({ directory, from }) => ({ directory, from })),
  denied: c.denied.map(({ rule, from }) => ({ rule, from })),
});

/**
 * `L permissions --checkout <path> [--clone <path> ...] [--write]`.
 *
 * It prints the clones of the checkout's repository and, for each clone, the rules (`missing`) and
 * the directories (`missingDirectories`) that another clone permits and this clone does not.
 * `denied` lists the rules that a deny rule of a clone refuses: they are never added. `blocked`
 * says why a write to that clone cannot happen. `proposed` and `proposedDirectories` list, as the
 * source clone has them, every item that a write adds, with the clones that get it: this is what
 * the user must see before the yes. `inSync` is true when no clone misses anything and no
 * settings file has an error. With `write`, it adds the proposed items, then prints the state after
 * the write, with `written` (the files it changed) and `refused` (the clones it could not change).
 */
export function permissionSync(root, { checkout, clones: extra = [], write = false, userDir = null, home = homedir() }) {
  if (typeof checkout !== 'string' || !path.isAbsolute(checkout)) throw new LedgerError(`--checkout must be an absolute path; got ${JSON.stringify(checkout)}`);
  const warnings = [];
  const { own, clones, skipped } = findClones(root, path.resolve(checkout), extra, warnings);
  if (!own.path) {
    return { checkout: path.resolve(checkout), repo: null, clones: [], skipped, proposed: [], proposedDirectories: [], inSync: true, reason: `the checkout has no clones to compare: ${own.reason}`, warnings };
  }
  const user = userSettings(userDir, warnings);
  let state = compare(clones, user, home);
  const written = [];
  const refused = [];
  if (write) {
    for (const clone of state) {
      if (!needsWork(clone)) continue;
      if (clone.blocked) {
        refused.push({ checkout: clone.checkout, reason: clone.blocked });
        continue;
      }
      try {
        addToClone(clone, home);
        written.push(clone.file);
      } catch (error) {
        // One clone that fails must not hide the files that were written already.
        refused.push({ checkout: clone.checkout, reason: error instanceof LedgerError ? error.message : `cannot write: ${error.code ?? error.message}` });
      }
    }
    state = compare(clones, user, home);
  }
  const inSync = state.every((c) => !needsWork(c) && !c.error);
  return {
    checkout: own.path,
    repo: own.repo,
    clones: state.map(shown),
    skipped,
    ...proposals(state),
    inSync,
    ...(write ? { written, refused } : {}),
    warnings,
  };
}
