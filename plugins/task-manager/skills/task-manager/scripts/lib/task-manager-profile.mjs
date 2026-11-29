/**
 * The repository profile: the rules of one repository, for every run in every clone of it.
 *
 * Layout, in the runs root (outside every clone, so no commit carries it and no sync is needed):
 *   profiles/<repo slug>/profile.md      the repository profile
 *   profiles/<repo slug>/repo.json       the repository that the folder belongs to
 *   profiles/<repo slug>/history.jsonl   one line for each change: time, run, summary, SHAs
 *   profiles/<repo slug>/versions/<sha>.md  each earlier version, so that a change can be undone
 *
 * A run reads its own copy, `<run folder>/profile.md`: the repository profile when the copy was
 * made (at the start of the run, and again when tasks are added), and a last section
 * "## This run" with the rules of that run only (its plan, its visible checks, its choices).
 * That section never goes back into the repository profile.
 *
 * The repository is the one of the `origin` remote, as `task-manager-permissions.mjs` finds it, so
 * all clones of one repository read one profile.
 */
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import process from 'node:process';
import { LedgerError, assertRunId, now, readRun, withFolderLock, withRunLock } from './task-manager-core.mjs';
import { findClones } from './task-manager-permissions.mjs';

/** The profile that `/task-manager setup` wrote into a clone before 0.4.0. Now a source for an import only. */
export const CHECKOUT_PROFILE = path.join('.claude', 'task-manager.md');
export const RUN_HEADING = '## This run';
const MAX_BYTES = 128 * 1024;

function fail(message) {
  throw new LedgerError(message);
}

/** A short SHA-256 of a text: the version of a profile. `none` is the version of no profile. */
export const shaOf = (text) => createHash('sha256').update(text).digest('hex').slice(0, 12);

/** The folder name of a repository: `github.com/owner/app` becomes `github.com_owner_app`. */
export function repoSlug(repo) {
  return repo.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^_+|_+$/g, '');
}

/** The text of a file, or null when it does not exist. A file that cannot be read is an error. */
function readText(file) {
  if (!existsSync(file)) return null;
  try {
    return readFileSync(file, 'utf8');
  } catch (error) {
    return fail(`cannot read ${file}: ${error.code ?? error.message}`);
  }
}

function writeAtomic(file, text) {
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, text);
  renameSync(tmp, file);
}

/** The comment that each run profile has under its "This run" heading. */
export const RUN_NOTE = '<!-- The rules of this run only. They never go into the repository profile. -->';

/**
 * True when a text has a run section, in any form: any heading level, any case, an indented
 * heading, more words after "This run", or only the comment of a run profile. This is the guard
 * that keeps the rules of one run out of the repository profile.
 */
export const hasRunSection = (text) => /^ {0,3}#{1,6}[ \t]+this run\b/im.test(text) || text.includes(RUN_NOTE);

/**
 * Lines that probably hold for one run or one clone only: an absolute path names one clone, one
 * machine or a plan outside the repository. They are warnings, not errors: the user decides.
 */
export function lint(text) {
  const warnings = [];
  text.split('\n').forEach((line, i) => {
    const found = line.match(/(?:^|[\s(`"'])(\/[A-Za-z0-9._-]+\/[^\s)`"',;]+)/);
    if (found) warnings.push(`line ${i + 1} names the absolute path ${found[1]}: a path of one clone, one machine or one plan. Use a path in the repository, or move the line to the "This run" section of a run.`);
  });
  return warnings;
}

/** Where the repository profile of a checkout is, with the clones of that repository. */
function locate(root, checkout) {
  if (typeof checkout !== 'string' || !path.isAbsolute(checkout)) fail(`--checkout must be an absolute path; got ${JSON.stringify(checkout)}`);
  const warnings = [];
  const { own, clones } = findClones(root, path.resolve(checkout), [], warnings);
  if (!own.path) return { own, clones: [], warnings };
  const dir = path.join(root, 'profiles', repoSlug(own.repo));
  const meta = path.join(dir, 'repo.json');
  // Two repositories can have the same slug: the folder says which one it belongs to.
  const owner = readText(meta);
  if (owner !== null) {
    let repo;
    try {
      repo = JSON.parse(owner).repo;
    } catch {
      fail(`${meta} is not valid JSON`);
    }
    if (repo !== own.repo) fail(`${dir} is the profile folder of ${repo}, not of ${own.repo}`);
  }
  return { own, clones, dir, meta, file: path.join(dir, 'profile.md'), warnings };
}

/** The profile that an earlier version of the skill wrote into each clone, for an import. */
function checkoutFiles(clones, text) {
  return clones.flatMap((c) => {
    const file = path.join(c.path, CHECKOUT_PROFILE);
    try {
      const t = readText(file);
      return t === null ? [] : [{ checkout: c.path, file, sha: shaOf(t), same: t === text, error: null }];
    } catch (error) {
      if (!(error instanceof LedgerError)) throw error;
      return [{ checkout: c.path, file, sha: null, same: false, error: error.message }];
    }
  });
}

/**
 * `L profile --checkout <path>`: where the repository profile is, its version (`sha`, `none` with
 * no profile), and the `.claude/task-manager.md` of each clone (`checkoutFiles`, with `same` when
 * it is the same text). It writes nothing.
 */
export function profileInfo(root, { checkout }) {
  const at = locate(root, checkout);
  if (!at.own.path) {
    return { checkout: path.resolve(checkout), repo: null, file: null, exists: false, sha: 'none', checkoutFiles: [], reason: `no repository profile: ${at.own.reason}`, warnings: at.warnings };
  }
  const text = readText(at.file);
  return {
    checkout: at.own.path,
    repo: at.own.repo,
    file: at.file,
    exists: text !== null,
    sha: text === null ? 'none' : shaOf(text),
    history: path.join(at.dir, 'history.jsonl'),
    checkoutFiles: checkoutFiles(at.clones, text),
    warnings: [...at.warnings, ...(text === null ? [] : lint(text))],
  };
}

function checkProfileText(text, file) {
  if (text.trim() === '') fail(`${file} is empty`);
  if (Buffer.byteLength(text) > MAX_BYTES) fail(`${file} is larger than ${MAX_BYTES / 1024} KB: a profile that long is not read in full`);
  if (!/^## Project[ \t]*$/m.test(text)) fail(`${file} has no "## Project" section: a profile keeps every heading of profile-template.md`);
  if (hasRunSection(text)) fail(`${file} has a "${RUN_HEADING}" section: the rules of one run belong to the run profile, never to the repository profile`);
}

/**
 * `L profile --checkout <path> --write --file <new profile> --expect <sha> --summary <why> [--run <id>]`.
 * It replaces the repository profile with the file. `--expect` is the `sha` that you read: if
 * another session changed the profile since then, it refuses, so no change is lost. It keeps the
 * earlier version in `versions/` and adds one line to `history.jsonl`.
 */
export function profileWrite(root, { checkout, source, expect, summary, run }) {
  if (typeof summary !== 'string' || summary.trim() === '') fail('--summary must say what changed and why');
  if (run !== undefined) assertRunId(run);
  const text = readText(source);
  if (text === null) fail(`cannot read the profile file ${source}`);
  checkProfileText(text, source);
  const at = locate(root, checkout);
  if (!at.own.path) fail(`this checkout has no repository profile: ${at.own.reason}`);
  return withFolderLock(at.dir, () => {
    const old = readText(at.file);
    const before = old === null ? 'none' : shaOf(old);
    if (expect !== before) {
      fail(`the repository profile changed since you read it (it is ${before} now, you gave --expect ${expect}). Run L profile again, and make your change on the new text.`);
    }
    const after = shaOf(text);
    if (old === text) return { repo: at.own.repo, file: at.file, sha: after, changed: false, warnings: lint(text) };
    if (old === null) writeFileSync(at.meta, `${JSON.stringify({ repo: at.own.repo })}\n`);
    let previous = null;
    if (old !== null) {
      mkdirSync(path.join(at.dir, 'versions'), { recursive: true });
      previous = path.join(at.dir, 'versions', `${before}.md`);
      writeFileSync(previous, old);
    }
    writeAtomic(at.file, text);
    appendFileSync(path.join(at.dir, 'history.jsonl'), `${JSON.stringify({ ts: now(), run: run ?? null, summary: summary.trim(), before, after })}\n`);
    return { repo: at.own.repo, file: at.file, sha: after, before, changed: true, previous, warnings: lint(text) };
  });
}

/**
 * `L profile --checkout <path> --snapshot --run <id> [--run-rules <file>] [--file <profile>]`.
 * It writes the run profile, `<run folder>/profile.md`: the repository profile, then the section
 * "## This run" with the lines of `--run-rules`. With no `--run-rules`, it keeps the run rules of
 * the run profile that exists, or writes "none". `--file` gives the profile of a run
 * when the repository has no repository profile (no origin remote, or the user said no to one).
 */
function realOrSame(p) {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

export function profileSnapshot(root, { checkout, run, runRules, base }) {
  const at = locate(root, checkout);
  // The run must be a run of this repository: else it would get the rules of another one.
  const owner = readRun(root, assertRunId(run)).run.checkout;
  const ownerPath = realOrSame(path.resolve(owner));
  const ours = at.own.path ? at.clones.some((c) => c.path === ownerPath || c.spellings.includes(path.resolve(owner))) : ownerPath === realOrSame(path.resolve(checkout));
  if (!ours) fail(`run ${run} belongs to ${owner}, which is not ${at.own.path ? 'a clone of this repository' : 'this checkout'}`);
  let text = at.own.path ? readText(at.file) : null;
  let from = 'repository';
  if (base !== undefined) {
    if (text !== null) fail(`this repository has a repository profile (${at.file}): give no --file, the run profile copies it`);
    text = readText(base);
    if (text === null) fail(`cannot read the profile file ${base}`);
    from = 'file';
  }
  if (text === null) fail(`no repository profile${at.file ? ` at ${at.file}` : ''}: write one first (L profile --write), or give --file with the profile of this run`);
  checkProfileText(text, from === 'file' ? base : at.file);
  let rules = 'none';
  if (runRules !== undefined) {
    const given = readText(runRules);
    if (given === null) fail(`cannot read the run rules file ${runRules}`);
    if (/^#{1,2} /m.test(given)) fail(`${runRules} has a # or ## heading: the run rules are one section, so use ### or lower`);
    if (given.trim() !== '') rules = given.trim();
  }
  return withRunLock(root, run, (dir) => {
    const file = path.join(dir, 'profile.md');
    // With no --run-rules, a new copy keeps the run rules that the run profile has.
    if (runRules === undefined) {
      const current = readText(file);
      const at = current === null ? -1 : current.search(/^## This run[ \t]*$/m);
      // A run of an earlier version has a run profile with no "This run" section: its run lines are
      // mixed with the others. A copy now would drop them, so the caller must give them.
      if (current !== null && at < 0) {
        fail(`${file} has no "${RUN_HEADING}" section (an earlier version wrote it): give --run-rules with the lines of this run that it has, or they are lost`);
      }
      if (at >= 0) {
        const kept = current.slice(at).replace(/^## This run[ \t]*\n/, '').replace(RUN_NOTE, '').trim();
        if (kept !== '') rules = kept;
      }
    }
    writeAtomic(file, `${text.trimEnd()}\n\n${RUN_HEADING}\n\n${RUN_NOTE}\n\n${rules}\n`);
    return { file, from, repositorySha: from === 'repository' ? shaOf(text) : null, runRules: rules !== 'none' };
  });
}
