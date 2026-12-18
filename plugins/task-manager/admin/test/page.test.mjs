/**
 * What the admin page draws for the questions of a run: the board card, the answer modal and the
 * "Questions" tab. The page script runs in a small fake DOM (no browser): these tests check the
 * elements and the text that it makes, not the look.
 */
import { strict as assert } from 'node:assert';
import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import * as core from '../../skills/task-manager/scripts/lib/task-manager-core.mjs';
import { readRun } from '../reader.mjs';

const PAGE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'page', 'admin.js');

class Node {}
class Text extends Node {
  constructor(text) {
    super();
    this.text = text;
  }

  get textContent() {
    return this.text;
  }
}
class Element extends Node {
  constructor(tag) {
    super();
    this.tagName = tag.toUpperCase();
    this.attrs = {};
    this.children = [];
    this.className = '';
    this.dataset = {};
    this.listeners = {};
    this.classList = { toggle() {}, add() {}, remove() {} };
  }

  setAttribute(key, value) {
    this.attrs[key] = value;
  }

  getAttribute(key) {
    return this.attrs[key] ?? null;
  }

  addEventListener(type, fn) {
    (this.listeners[type] ??= []).push(fn);
  }

  append(...children) {
    this.children.push(...children);
  }

  replaceChildren(...children) {
    this.children = children;
  }

  get textContent() {
    return this.children.map((c) => c.textContent).join('');
  }

  set textContent(value) {
    this.children = [new Text(String(value))];
  }

  querySelector() {
    return null;
  }

  querySelectorAll() {
    return [];
  }

  closest() {
    return null;
  }
}

/** Load the page script in a fake DOM. It polls nothing: its fetch never ends. */
function loadPage() {
  const context = vm.createContext({
    Node,
    URL,
    console,
    document: {
      getElementById: () => new Element('div'),
      createElement: (tag) => new Element(tag),
      createTextNode: (text) => new Text(text),
      querySelectorAll: () => [],
      addEventListener() {},
      getSelection: () => null,
      activeElement: null,
      visibilityState: 'visible',
      body: new Element('body'),
    },
    window: { addEventListener() {}, scrollTo() {}, scrollX: 0, scrollY: 0 },
    location: { hash: '' },
    localStorage: { getItem: () => null, setItem() {} },
    fetch: () => new Promise(() => {}),
    setTimeout: () => 0,
    clearTimeout() {},
    setInterval: () => 0,
  });
  new vm.Script(readFileSync(PAGE, 'utf8'), { filename: PAGE }).runInContext(context);
  return (code) => vm.runInContext(code, context);
}

/** Every element under `node` (itself included) that `match` accepts. */
function all(node, match) {
  const found = [];
  const walk = (n) => {
    if (!(n instanceof Element)) return;
    if (match(n)) found.push(n);
    n.children.forEach(walk);
  };
  walk(node);
  return found;
}
const hasClass = (name) => (el) => el.className.split(/\s+/).includes(name);
const byClass = (node, name) => all(node, hasClass(name));

/** A run with a choice, a parked layer, an authorization, a free question, an answered one and a session-only yes. */
function makeRun() {
  const root = path.join(mkdtempSync(path.join(tmpdir(), 'task-manager-page-')), 'runs');
  const checkout = path.join(path.dirname(root), 'clone');
  mkdirSync(checkout);
  const entry = (task) => ({ task, source: 'request', tier: 'M', tierReason: 'r', dependsOn: [] });
  const { id } = core.initRun(root, { title: 'Questions', checkout, request: 'do it', layers: [entry('search'), entry('scroll')] });
  core.setLayer(root, id, 'l1', [['phase', 'implementing']]);
  core.park(root, id, 'l1', { question: 'Which index?', options: ['lunr', 'own'], pros: ['Tested.\nAbout 40 lines.', 'No dependency.'], cons: ['30 KB more.', '300 lines to keep.'], recommended: 'lunr', tip: 'a'.repeat(40) });
  core.ask(root, id, { question: 'Run npm run db:reset?', options: ['Run it', 'Do not run it'], authorization: true });
  core.ask(root, id, { question: 'Which name?' });
  const done = core.ask(root, id, { question: 'Drafts or ready?', options: ['Drafts', 'Ready'], pros: ['Quiet', 'Fast'], cons: ['A step more', 'Noise'] }).id;
  core.answer(root, id, done, 'Drafts — after CI');
  core.ask(root, id, { question: 'Merge the stack?', sessionOnly: true, merge: true });
  return readRun(root, id);
}

test('PG1. the board card and the modal stay short: options, the recommended mark, and a link to the pros and cons', () => {
  const page = loadPage();
  const state = makeRun();
  const parked = state.questions.find((q) => q.question === 'Which index?');
  const auth = state.questions.find((q) => q.question === 'Run npm run db:reset?');

  const list = page('choiceList')(state, parked);
  const text = list.textContent;
  assert.match(text, /lunr Recommended/);
  assert.doesNotMatch(text, /Tested|30 KB/, 'the pros and cons are not on the board');
  const link = all(list, (el) => el.tagName === 'A')[0];
  assert.equal(link.attrs.href, `#/run/${state.run.id}/questions/${parked.id}`);

  const authList = page('choiceList')(state, auth);
  assert.match(authList.textContent, /Authorization/);
  assert.equal(all(authList, (el) => el.tagName === 'A').length, 0, 'an authorization has no pros and cons to compare');

  // The modal form: the options with the recommended mark, the link, and no pros and cons.
  const { form } = page('answerForm')(state, parked);
  assert.match(form.textContent, /lunr Recommended/);
  assert.doesNotMatch(form.textContent, /Tested|30 KB/);
  assert.equal(all(form, (el) => el.tagName === 'A' && el.attrs.href?.endsWith(`/questions/${parked.id}`)).length, 1);
});

test('PG2. the Questions tab shows every question: the open ones with their pros and cons and a form, then the closed ones', () => {
  const page = loadPage();
  const state = makeRun();
  const view = page('renderQuestions')(state, null);
  const blocks = byClass(view, 'question-block');
  const open = blocks.filter((b) => !hasClass('closed')(b));
  // The session-only merge yes is open too, and the page cannot answer it with no user setting.
  assert.deepEqual(open.map((b) => b.attrs.id), ['question-q1', 'question-q2', 'question-q3', 'question-q5']);
  assert.match(view.textContent, /Waiting for your answer \(4\)/);
  // The session note is there once, not once for each form.
  assert.equal((view.textContent.match(/No session watches|gets this answer from the run/g) ?? []).length, 1);

  // The pros and cons in full, with the recommended option marked.
  const q1 = open[0];
  const choices = byClass(q1, 'choice');
  assert.equal(choices.length, 2);
  assert.ok(hasClass('recommended')(choices[0]));
  assert.equal(byClass(choices[0], 'pro')[0].textContent, 'ProsTested.\nAbout 40 lines.');
  assert.equal(byClass(choices[0], 'con')[0].textContent, 'Cons30 KB more.');
  // Each open question that the page can answer has its own form, with its own names and ids.
  const radios = all(view, (el) => el.tagName === 'INPUT' && el.attrs.type === 'radio');
  const names = new Set(radios.map((r) => r.attrs.name));
  assert.deepEqual([...names].sort(), ['answer-q1-page', 'answer-q2-page']);
  const ids = all(view, (el) => el.attrs.id).map((el) => el.attrs.id);
  assert.equal(new Set(ids).size, ids.length, 'no id is used twice');
  assert.match(open[2].textContent, /Write your answer|Comment/, 'a question with no options takes a free answer');
  assert.match(open[3].textContent, /The page cannot answer it/);

  // The closed section: the answered question, with the chosen option marked.
  const closed = byClass(view, 'closed-questions')[0];
  assert.equal(closed.tagName, 'DETAILS');
  assert.equal(closed.attrs.open, undefined, 'closed when no closed question has the focus');
  const answered = byClass(closed, 'question-block')[0];
  assert.match(answered.textContent, /Answer: Drafts — after CI/);
  assert.ok(hasClass('chosen')(byClass(answered, 'choice')[0]));
});

test('PG3. the focus question is marked, a closed one opens its section, and an unknown id says so', () => {
  const page = loadPage();
  const state = makeRun();
  const focused = page('renderQuestions')(state, 'q2');
  assert.deepEqual(byClass(focused, 'focused').map((b) => b.attrs.id), ['question-q2']);
  const onClosed = page('renderQuestions')(state, 'q4');
  assert.equal(byClass(onClosed, 'closed-questions')[0].attrs.open, '');
  const unknown = page('renderQuestions')(state, 'q99');
  assert.match(byClass(unknown, 'error')[0].textContent, /No question q99 in this run/);
  // The old link of one question opens the same page at that question.
  page("location.hash = '#/run/x/question/q2'");
  assert.deepEqual({ ...page('parseHash()') }, { name: 'questions', id: 'x', question: 'q2' });
});

test('PG-D. a discarded task shows its mark and reason, sits with the work that is over, and its question says why it is closed', () => {
  const page = loadPage();
  const before = makeRun();
  const root = path.join(path.dirname(before.run.checkout), 'runs');
  const id = before.run.id;
  core.discard(root, id, 'l1', { reason: 'the user: search is out of scope' });
  const state = readRun(root, id);
  const l1 = state.layers.find((l) => l.id === 'l1');
  assert.equal(l1.column, 'done');
  // No time adds up after the discard: it is a final phase, like a merge.
  assert.ok(state.phaseTimes.l1.implementing >= 0);
  assert.equal(state.phaseTimes.l1.discarded, undefined);

  const card = page('layerCard')(state, l1);
  assert.match(card.textContent, /discarded/);
  assert.match(card.textContent, /Discarded at implementing \(parked\): the user: search is out of scope/);
  assert.equal(byClass(card, 'parked').length, 0, 'a discarded task is no longer parked');

  // The Done column: the discarded task is in the group of the work that is over, not with the open PRs.
  const groups = page('doneGroups')([{ state, l: l1 }], 'k', false).filter(Boolean);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].tagName, 'DETAILS');
  assert.match(groups[0].textContent, /Merged, delivered or discarded1/);

  // The question that parked it is withdrawn, and the page says why.
  const parked = state.questions.find((q) => q.question === 'Which index?');
  assert.equal(parked.withdrawn, true);
  assert.match(page('answerBlocked')(state, parked).textContent, /Withdrawn when a task of the project was discarded/);
  // An older withdrawal with no `by` still reads as an archive.
  assert.match(page('answerBlocked')(state, { ...parked, by: undefined }).textContent, /Withdrawn by the archive/);
});

test('PG-E. a discarded PR: the PRs tab shows it with its GitHub state, and the finish confirm names it until GitHub says it is closed', () => {
  const page = loadPage();
  const before = makeRun();
  const root = path.join(path.dirname(before.run.checkout), 'runs');
  const id = before.run.id;
  core.setLayer(root, id, 'l2', [['phase', 'implementing']]);
  core.setLayer(root, id, 'l2', [['pr', '41'], ['prUrl', 'https://github.com/o/r/pull/41'], ['phase', 'pr_open']]);
  core.discard(root, id, 'l2', { reason: 'the user drops it' });
  const state = readRun(root, id);

  const prs = page('renderPrs')(state);
  assert.match(prs.textContent, /0 PRs open, 0 merged, 1 of discarded task/);
  assert.match(prs.textContent, /A discard does not close its PR/);
  const cells = all(prs, (el) => el.dataset.gh !== undefined || el.attrs['data-gh'] !== undefined);
  assert.equal(cells.length, 1, 'the discarded PR has a GitHub cell');

  // The confirm: capture what it would show.
  page('openConfirm = (o) => { globalThis.shown = o; }');
  const facts = () => {
    page('confirmFinish')(state);
    return page('shown').content.map((n) => n?.textContent ?? '').join(' ');
  };
  assert.match(facts(), /1 PR of discarded task: #41 \(l2\)\. The discard did not close it, and this does not close it/);
  page(`ghCache.set('${id}/l2/41', { at: Date.now(), value: { state: 'OPEN' } })`);
  assert.match(facts(), /#41 \(l2, open on GitHub\)/);
  page(`ghCache.set('${id}/l2/41', { at: Date.now(), value: { state: 'CLOSED' } })`);
  assert.doesNotMatch(facts(), /discarded task/);

  // GitHub merged it later: the card says so.
  core.setLayer(root, id, 'l2', [['phase', 'merged']]);
  const after = readRun(root, id);
  const card = page('layerCard')(after, after.layers.find((l) => l.id === 'l2'));
  assert.match(card.textContent, /Discarded at pr open: the user drops it\. Its PR was merged on GitHub later\./);
});

