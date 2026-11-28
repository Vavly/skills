/**
 * The permission rules of the clones of one repository.
 *
 * When the user approves an action with "do not ask again", Claude Code records the rule in the
 * `.claude/settings.local.json` of that clone only. A run in another clone of the same repository
 * then asks for the same action again, and a session with no terminal stops at it. This module
 * finds the clones of a checkout, and the allow rules and additional directories that one clone
 * has and another clone does not have. With `write`, it adds them to each clone that misses them.
 *
 * - A clone is a checkout whose `origin` remote is the same repository. The clones come from the
 *   runs of the runs root, from `resume.checkouts` in its config.json, and from `clones` given by
 *   the caller. The remote is the trust boundary: a rule never goes to another repository.
 * - Only `settings.local.json` is a source. A rule in a tracked `settings.json` belongs to a branch,
 *   and git carries it already.
 * - A rule that names the absolute path of its own clone names the path of the other clone in the
 *   copy. `git -C <clone A> show ...` becomes `git -C <clone B> show ...`.
 * - A rule that a deny rule of the other clone (or of the user) names exactly is not added.
 * - A write never removes a rule, and never writes a file that git does not ignore: a commit
 *   must not carry approvals of this machine.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import process from 'node:process';
import { LedgerError, listRuns, readResumeConfig } from './task-manager-core.mjs';

const LOCAL = path.join('.claude', 'settings.local.json');
const SHARED = path.join('.claude', 'settings.json');

/** A remote URL as `host/owner/repo` in lowercase, so that the SSH and the HTTPS URL match. */
export function repoKey(url) {
  const given = String(url).trim();
  const full = given.match(/^[a-z][a-z0-9+.-]*:\/\/(?:[^@/]*@)?([^/:]+)(?::\d+)?\/(.+)$/i);
  const scp = full ? null : given.match(/^(?:[^@/]+@)?([^/:]+):(?!\/)(.+)$/);
  const match = full ?? scp;
  const key = match ? `${match[1]}/${match[2]}` : given;
  return key.replace(/\/+$/, '').replace(/\.git$/, '').toLowerCase();
}

function git(dir, args) {
  const result = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
  return { ok: result.status === 0, out: (result.stdout ?? '').trim() };
}

/** The repository of a folder, from its `origin` remote, or null. */
function repoOf(dir) {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return null;
  const { ok, out } = git(dir, ['remote', 'get-url', 'origin']);
  return ok && out ? repoKey(out) : null;
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * The rule of clone `from`, for clone `to`: each place that names the path of `from` names the
 * path of `to`. A longer path that only starts with the same text (`/a/app-2` for `/a/app`) stays.
 */
export function moveRule(rule, from, to) {
  if (from === to) return rule;
  const own = new RegExp(`(?<![\\w.-])${escapeRegExp(from)}(?![\\w.-])`, 'g');
  return rule.replace(own, to);
}

function stringList(value, name, file) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every((v) => typeof v === 'string')) {
    throw new LedgerError(`"permissions.${name}" in ${file} must be a list of texts`);
  }
  return value;
}

/** The permissions of one settings file. A missing file has none. A bad file is an error. */
function readSettings(file) {
  if (!existsSync(file)) return { exists: false, data: {}, allow: [], deny: [], dirs: [] };
  let data;
  try {
    data = JSON.parse(readFileSync(file, 'utf8'));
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

/** The clones of `checkout`: the folders with the same `origin`, the checkout first. */
function findClones(root, checkout, extra, warnings) {
  const candidates = new Set([checkout]);
  for (const run of listRuns(root).runs) {
    if (typeof run.checkout === 'string' && path.isAbsolute(run.checkout)) candidates.add(path.resolve(run.checkout));
  }
  try {
    for (const c of readResumeConfig(root).checkouts ?? []) candidates.add(path.resolve(c));
  } catch (error) {
    if (!(error instanceof LedgerError)) throw error;
    warnings.push(`the resume checkouts were not read: ${error.message}`);
  }
  const given = extra.map((c) => {
    if (!path.isAbsolute(c)) throw new LedgerError(`--clone must be an absolute path; got ${JSON.stringify(c)}`);
    return path.resolve(c);
  });
  for (const c of given) candidates.add(c);

  const repo = repoOf(checkout);
  const clones = [];
  const skipped = [];
  for (const dir of candidates) {
    const same = repo !== null && repoOf(dir) === repo;
    if (same) clones.push(dir);
    // Only a clone that the caller named is worth a line: the runs of other projects are not.
    else if (given.includes(dir) && dir !== checkout) skipped.push({ checkout: dir, reason: existsSync(dir) ? 'another repository, or no origin remote' : 'the folder does not exist' });
  }
  return { repo, clones, skipped };
}

/** The difference between the clones: for each clone, what the other clones permit and it does not. */
function compare(clones, user) {
  const settings = new Map(clones.map((dir) => [dir, { local: readOrError(path.join(dir, LOCAL)), shared: readOrError(path.join(dir, SHARED)) }]));
  return clones.map((dir) => {
    const own = settings.get(dir);
    const error = own.local.error ?? own.shared.error;
    const present = new Set([...own.local.allow, ...own.shared.allow, ...user.allow]);
    const presentDirs = new Set([...own.local.dirs, ...own.shared.dirs, ...user.dirs].map((d) => path.resolve(d)));
    const denied = new Set([...own.local.deny, ...own.shared.deny, ...user.deny]);
    const missing = new Map();
    const refused = new Map();
    const missingDirs = new Map();
    const add = (map, key, from) => map.set(key, [...(map.get(key) ?? []), from]);
    for (const other of clones) {
      if (other === dir) continue;
      const source = settings.get(other).local;
      for (const rule of source.allow) {
        const moved = moveRule(rule, other, dir);
        if (present.has(moved)) continue;
        add(denied.has(moved) ? refused : missing, moved, other);
      }
      for (const given of source.dirs) {
        const moved = path.resolve(moveRule(given, other, dir));
        if (!presentDirs.has(moved)) add(missingDirs, moved, other);
      }
    }
    const list = (map, key) => [...map].map(([value, from]) => ({ [key]: value, from }));
    return {
      checkout: dir,
      file: path.join(dir, LOCAL),
      missing: list(missing, 'rule'),
      missingDirectories: list(missingDirs, 'directory'),
      denied: list(refused, 'rule'),
      error,
    };
  });
}

/** The user's own settings apply to every clone, so a rule there is in every clone already. */
function userSettings(userDir, warnings) {
  if (!userDir) return { allow: [], deny: [], dirs: [] };
  const file = path.join(userDir, 'settings.json');
  const read = readOrError(file);
  if (read.error) warnings.push(`the user settings were not read: ${read.error}`);
  return read;
}

function writeAtomic(file, text) {
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, text);
  renameSync(tmp, file);
}

/** Add the missing rules of one clone. It reads the file again, so that a rule added since stays. */
function addToClone(clone) {
  if (!git(clone.checkout, ['check-ignore', '-q', LOCAL]).ok) {
    return `git does not ignore ${LOCAL} in ${clone.checkout}, so a commit can carry it. Add it to .gitignore first.`;
  }
  const now = readSettings(clone.file);
  const data = now.data;
  const perms = (data.permissions ??= {});
  const allow = [...now.allow];
  for (const { rule } of clone.missing) if (!allow.includes(rule)) allow.push(rule);
  const dirs = [...now.dirs];
  for (const { directory } of clone.missingDirectories) if (!dirs.map((d) => path.resolve(d)).includes(directory)) dirs.push(directory);
  if (clone.missing.length) perms.allow = allow;
  if (clone.missingDirectories.length) perms.additionalDirectories = dirs;
  mkdirSync(path.dirname(clone.file), { recursive: true });
  writeAtomic(clone.file, `${JSON.stringify(data, null, 2)}\n`);
  return null;
}

const needsWork = (c) => c.missing.length > 0 || c.missingDirectories.length > 0;

/**
 * `L permissions --checkout <path> [--clone <path> ...] [--write]`.
 *
 * It prints the clones of the checkout's repository and, for each clone, the rules (`missing`) and
 * the directories (`missingDirectories`) that another clone permits and this clone does not.
 * `denied` lists the rules that a deny rule of this clone refuses: they are never added.
 * `inSync` is true when no clone misses anything and no settings file has an error.
 * With `write`, it adds the missing rules to each clone, then prints the state after the write,
 * with `written` (the files it changed) and `refused` (the clones that it could not change).
 */
export function permissionSync(root, { checkout, clones: extra = [], write = false, userDir = null }) {
  if (typeof checkout !== 'string' || !path.isAbsolute(checkout)) throw new LedgerError(`--checkout must be an absolute path; got ${JSON.stringify(checkout)}`);
  const anchor = path.resolve(checkout);
  const warnings = [];
  const { repo, clones, skipped } = findClones(root, anchor, extra, warnings);
  if (repo === null) {
    return { checkout: anchor, repo: null, clones: [], skipped, inSync: true, reason: 'the checkout has no origin remote, so it has no clones to compare', warnings };
  }
  const user = userSettings(userDir, warnings);
  let state = compare(clones, user);
  const written = [];
  const refused = [];
  if (write) {
    for (const clone of state) {
      if (!needsWork(clone)) continue;
      if (clone.error) {
        refused.push({ checkout: clone.checkout, reason: clone.error });
        continue;
      }
      const reason = addToClone(clone);
      if (reason) refused.push({ checkout: clone.checkout, reason });
      else written.push(clone.file);
    }
    state = compare(clones, user);
  }
  const inSync = state.every((c) => !needsWork(c) && !c.error);
  return { checkout: anchor, repo, clones: state, skipped, inSync, ...(write ? { written, refused } : {}), warnings };
}
