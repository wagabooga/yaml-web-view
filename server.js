// agent-os status page.
//
// One small program, no build step. It serves one page at
// http://localhost:4747 and answers only to this machine. On every page load
// it reads projects.txt and each project's files again, and builds the page
// as plain HTML. It never writes to a project: every file call below is a
// read (existsSync, readFileSync, readdirSync).
//
// Start it with:  node server.js

'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const yaml = require('./vendor/js-yaml.min.js');

const PORT = Number(process.env.PORT) || 4747;
const CONFIG = path.join(__dirname, 'projects.txt');

// ─── The rules ───────────────────────────────────────────────────
// Open task:    a task that is not accepted and not dropped, and is not a
//               parent (a parent is never built).
// Blocked task: a task whose status in its tasks file is `blocked`.
// Needs you:    one entry per task when a ralph log row is `parked`, a swarm
//               record is `needs-you` (or `parked`), a validate report is
//               `awaiting-manual`, or the task is `blocked`; left out when
//               the tasks file has the task accepted or dropped. Plus one
//               entry per line under PLAN.md's "Decide before starting".
const FINISHED = new Set(['accepted', 'dropped']);
const DEPENDENCY_MET = new Set(['implemented', 'accepted']);
const KNOWN_STATUS = new Set(['todo', 'in-progress', 'blocked', 'implemented', 'accepted', 'dropped']);
const SWARM_NEEDS = new Set(['needs-you', 'parked']);

// ─── Reading files ───────────────────────────────────────────────

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (e) {
    return null;
  }
}

function listFiles(dir, ext) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isFile() && d.name.endsWith(ext))
      .map((d) => d.name)
      .sort();
  } catch (e) {
    return [];
  }
}

function asText(value) {
  if (value === null || value === undefined) return '';
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value);
}

// A document's YAML frontmatter, or null when it has none.
function frontmatter(text) {
  if (!text.startsWith('---')) return null;
  const end = text.indexOf('\n---', 3);
  if (end === -1) return null;
  const data = yaml.load(text.slice(3, end));
  return data && typeof data === 'object' ? data : null;
}

function readConfig() {
  const text = readText(CONFIG);
  if (text === null) return null;
  return text.split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'))
    .map((line) => (line === '~' || line.startsWith('~/') ? path.join(os.homedir(), line.slice(1)) : line))
    .map((line) => path.resolve(__dirname, line));
}

function readBranch(root) {
  let gitDir = path.join(root, '.git');
  try {
    if (fs.statSync(gitDir).isFile()) {
      const pointer = /^gitdir:\s*(.+)$/m.exec(readText(gitDir) || '');
      if (!pointer) return '';
      gitDir = path.resolve(root, pointer[1].trim());
    }
  } catch (e) {
    return '';
  }
  const head = (readText(path.join(gitDir, 'HEAD')) || '').trim();
  if (!head) return '';
  const ref = /^ref:\s*refs\/heads\/(.+)$/.exec(head);
  return ref ? ref[1] : 'no branch, at ' + head.slice(0, 7);
}

function readName(root, planText) {
  const projectMd = readText(path.join(root, '.claude', 'project.md'));
  if (projectMd) {
    const m = /^- Name:\s*(.+)$/m.exec(projectMd);
    if (m) {
      const name = m[1].replace(/\s*\([^)]*\)\s*$/, '').trim();
      if (name && !name.startsWith('{')) return name;
    }
  }
  if (planText) {
    const m = /^# Plan:\s*(.+)$/m.exec(planText);
    if (m) return m[1].trim();
  }
  return path.basename(root);
}

// ─── PLAN.md ─────────────────────────────────────────────────────

function sectionLines(lines, heading) {
  const start = lines.findIndex((l) => l.trim().toLowerCase() === '## ' + heading.toLowerCase());
  if (start === -1) return null;
  const out = [];
  for (let i = start + 1; i < lines.length && !/^## /.test(lines[i]); i++) out.push(lines[i]);
  return out;
}

function readPlan(text) {
  if (text === null) return { state: 'none', steps: [], decide: [] };
  const lines = text.split('\n');
  const plan = { state: 'ok', steps: [], decide: [] };

  const decide = sectionLines(lines, 'Decide before starting') || [];
  for (const line of decide) {
    const m = /^\s*[-*]\s+(.+)$/.exec(line);
    if (m && !/^nothing\b/i.test(m[1].trim())) plan.decide.push(m[1].trim());
  }

  const build = sectionLines(lines, 'Build order');
  if (build === null) {
    plan.state = 'other-shape';
    return plan;
  }
  for (const line of build) {
    const m = /^\s*(?:(\d+(?:\.\d+)*)\.|[-*])\s+\*\*(.+?)\*\*/.exec(line);
    if (!m) continue;
    const number = m[1] || '';
    const done = /^(.*?)\.\s+Done\s+(\d{4}-\d{2}-\d{2})/.exec(m[2]);
    plan.steps.push({
      number,
      sub: number.includes('.'),
      title: done ? done[1] : m[2].replace(/\.\s*$/, ''),
      done: Boolean(done),
      doneDate: done ? done[2] : '',
    });
  }
  const empty = build.some((l) => /^nothing planned yet/i.test(l.trim()));
  const hasContent = build.some((l) => l.trim() && !l.trim().startsWith('<!--'));
  if (plan.steps.length === 0 && hasContent && !empty) plan.state = 'other-shape';
  return plan;
}

// ─── Tasks files, ralph logs, swarm records, validate reports ────

function readTasksFile(root, name, problems) {
  const rel = 'docs/tasks/' + name;
  const file = { rel, title: name, planStatus: '', tasks: [], ralph: [], readable: true };
  try {
    const data = yaml.load(readText(path.join(root, rel)) || '') || {};
    const plan = data.plan && typeof data.plan === 'object' ? data.plan : {};
    file.title = asText(plan.title) || name;
    file.planStatus = asText(plan.status);
    const list = Array.isArray(data.tasks) ? data.tasks : [];
    const byId = new Map();
    for (const t of list) {
      if (!t || typeof t !== 'object') continue;
      const task = {
        id: asText(t.id),
        title: asText(t.title),
        status: asText(t.status) || 'no status',
        dependsOn: Array.isArray(t.depends_on) ? t.depends_on.map(asText) : [],
        isParent: Array.isArray(t.children) && t.children.length > 0,
        parent: asText(t.parent),
        waitsOn: [],
      };
      file.tasks.push(task);
      byId.set(task.id, task);
    }
    for (const task of file.tasks) {
      if (task.status !== 'todo') continue;
      for (const dep of task.dependsOn) {
        const other = byId.get(dep);
        if (!other) task.waitsOn.push(dep + ' (not in this file)');
        else if (other.status === 'dropped') task.waitsOn.push(dep + ' (dropped)');
        else if (!DEPENDENCY_MET.has(other.status)) task.waitsOn.push(dep);
      }
    }
  } catch (e) {
    file.readable = false;
    problems.push('Could not read ' + rel + ': ' + firstLine(e.message));
  }
  return file;
}

function firstLine(message) {
  return String(message).split('\n')[0].slice(0, 200);
}

function relTasksFile(value) {
  return path.posix.normalize(asText(value).replace(/\\/g, '/')).replace(/^\.\//, '');
}

// Rows of the `## Tasks` table in a ralph log, as { task, state, 'waits on' }.
function ralphRows(text) {
  const lines = sectionLines(text.split('\n'), 'Tasks') || [];
  const table = lines.filter((l) => l.trim().startsWith('|'));
  if (table.length < 2) return [];
  const cells = (line) => line.trim().replace(/^\|/, '').replace(/\|$/, '').split(/(?<!\\)\|/).map((c) => c.replace(/\\\|/g, '|').trim());
  const header = cells(table[0]).map((c) => c.toLowerCase());
  return table.slice(1)
    .map(cells)
    .filter((row) => !row.every((c) => /^:?-*:?$/.test(c)))
    .map((row) => Object.fromEntries(header.map((h, i) => [h, row[i] || ''])));
}

// Every signal that a task waits on the person, before any is left out.
function readSignals(root, problems) {
  const signals = [];
  const each = (folder, handle) => {
    for (const name of listFiles(path.join(root, 'docs', folder), '.md')) {
      const rel = 'docs/' + folder + '/' + name;
      const text = readText(path.join(root, rel));
      if (text === null) continue;
      try {
        const fm = frontmatter(text);
        if (fm) handle(fm, text, rel);
      } catch (e) {
        problems.push('Could not read ' + rel + ': ' + firstLine(e.message));
      }
    }
  };

  const ralphLogs = [];
  each('ralph', (fm, text, rel) => {
    if (asText(fm.generated_by) !== 'ralph-dev-loop') return;
    const tasksFile = relTasksFile(fm.tasks_file);
    ralphLogs.push({ rel, tasksFile, status: asText(fm.status), updated: asText(fm.updated) });
    for (const row of ralphRows(text)) {
      if (row.state !== 'parked') continue;
      signals.push({ tasksFile, taskId: row.task, title: row.title || '', what: row['waits on'] || 'parked', rank: 2, from: rel, how: 'parked in the ralph log' });
    }
  });

  each('swarm', (fm, text, rel) => {
    if (!SWARM_NEEDS.has(asText(fm.status))) return;
    const needs = fm.needs && typeof fm.needs === 'object' ? fm.needs : {};
    const what = [asText(needs.kind), asText(needs.what)].filter(Boolean).join(': ');
    signals.push({ tasksFile: relTasksFile(fm.tasks_file), taskId: asText(fm.task), title: asText(fm.title), what: what || 'needs you', rank: 1, from: rel, how: 'swarm record at ' + asText(fm.status) });
  });

  each('validate', (fm, text, rel) => {
    if (asText(fm.status) !== 'awaiting-manual') return;
    signals.push({ tasksFile: relTasksFile(fm.tasks_file), taskId: asText(fm.task), title: asText(fm.title), what: 'manual check waiting', rank: 3, from: rel, how: 'validate report at awaiting-manual' });
  });

  return { signals, ralphLogs };
}

// ─── One project ─────────────────────────────────────────────────

function readProject(root) {
  const project = {
    root, name: path.basename(root), branch: '', found: true,
    plan: { state: 'none', steps: [], decide: [] },
    taskFiles: [], needs: [], problems: [], open: 0, blocked: 0,
  };
  try {
    if (!fs.statSync(root).isDirectory()) throw new Error('not a folder');
  } catch (e) {
    project.found = false;
    return project;
  }

  const planText = readText(path.join(root, 'docs', 'PLAN.md'));
  project.name = readName(root, planText);
  project.branch = readBranch(root);
  project.plan = readPlan(planText);

  for (const name of listFiles(path.join(root, 'docs', 'tasks'), '.yaml')) {
    project.taskFiles.push(readTasksFile(root, name, project.problems));
  }
  const { signals, ralphLogs } = readSignals(root, project.problems);

  const filesByRel = new Map(project.taskFiles.map((f) => [f.rel, f]));
  for (const log of ralphLogs) {
    const file = filesByRel.get(log.tasksFile);
    if (file) file.ralph.push(log);
  }

  // Blocked tasks are signals too, and the open and blocked counts.
  for (const file of project.taskFiles) {
    for (const task of file.tasks) {
      if (!KNOWN_STATUS.has(task.status)) {
        project.problems.push(file.rel + ': ' + task.id + ' has the status "' + task.status + '", which this page does not know. It is counted as open.');
      }
      if (task.isParent) continue;
      if (!FINISHED.has(task.status)) project.open += 1;
      if (task.status === 'blocked') {
        project.blocked += 1;
        signals.push({ tasksFile: file.rel, taskId: task.id, title: task.title, what: 'blocked: implement stopped and waits for you', rank: 4, from: file.rel, how: 'status blocked in the tasks file' });
      }
    }
  }

  // One entry per task; leave out tasks the tasks file has finished.
  const entries = new Map();
  for (const s of signals) {
    const file = filesByRel.get(s.tasksFile);
    const task = file ? file.tasks.find((t) => t.id === s.taskId) : null;
    if (task && FINISHED.has(task.status)) continue;
    const key = s.tasksFile + '#' + s.taskId;
    if (!entries.has(key)) {
      entries.set(key, { kind: 'task', tasksFile: s.tasksFile, taskId: s.taskId, title: (task && task.title) || s.title, what: s.what, rank: s.rank, sources: [], known: Boolean(task) });
    }
    const entry = entries.get(key);
    if (s.rank < entry.rank) { entry.what = s.what; entry.rank = s.rank; }
    if (!entry.sources.some((x) => x.from === s.from)) entry.sources.push({ from: s.from, how: s.how });
    if (task) task.needsYou = true;
  }
  project.needs = [...entries.values()];
  for (const line of project.plan.decide) {
    project.needs.push({ kind: 'plan', what: line, sources: [{ from: 'docs/PLAN.md', how: 'Decide before starting' }] });
  }
  return project;
}

// ─── The page ────────────────────────────────────────────────────

function esc(value) {
  return String(value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

const MARK = {
  accepted: ['good', '✓'],
  implemented: ['half', '◐'],
  'in-progress': ['run', '●'],
  todo: ['todo', '○'],
  blocked: ['bad', '✕'],
  dropped: ['off', '–'],
};

function mark(status) {
  const [cls, glyph] = MARK[status] || ['todo', '?'];
  return '<span class="mark ' + cls + '" aria-hidden="true">' + glyph + '</span>';
}

function plural(n, one, many) {
  return n + ' ' + (n === 1 ? one : many || one + 's');
}

function tile(label, value, flag) {
  const dot = flag && value > 0 ? '<span class="mark ' + flag + '" aria-hidden="true">' + (flag === 'bad' ? '✕' : '!') + '</span> ' : '';
  return '<div class="tile"><div class="tile-value">' + value + '</div><div class="tile-label">' + dot + esc(label) + '</div></div>';
}

function needLine(project, need) {
  const sources = need.sources.map((s) => '<span class="source">' + esc(s.how) + ', ' + esc(s.from) + '</span>').join('');
  const head = need.kind === 'plan'
    ? 'Plan decision'
    : esc(need.taskId) + (need.title ? ' ' + esc(need.title) : '');
  const unknown = need.kind === 'task' && !need.known ? ' <span class="note">(task not found in ' + esc(need.tasksFile || 'any tasks file') + ')</span>' : '';
  return '<li><span class="mark warn" aria-hidden="true">!</span><div><div><strong>' + esc(project.name) + '</strong> · ' + head + unknown + '</div>'
    + '<div class="what">' + esc(need.what) + '</div>' + sources + '</div></li>';
}

function planBlock(plan) {
  if (plan.state === 'none') return '<section><h3>Plan</h3><p class="empty">No docs/PLAN.md in this project.</p></section>';
  if (plan.state === 'other-shape') return '<section><h3>Plan</h3><p class="empty">docs/PLAN.md is not in the agent-os shape, so its steps are not read.</p></section>';
  if (plan.steps.length === 0) return '<section><h3>Plan</h3><p class="empty">Nothing planned yet.</p></section>';
  const top = plan.steps.filter((s) => !s.sub);
  const done = top.filter((s) => s.done).length;
  const anyOpen = plan.steps.some((s) => !s.done);
  const rows = plan.steps.map((s) => '<li class="row' + (s.sub ? ' sub' : '') + (s.done ? ' done' : '') + '">'
    + mark(s.done ? 'accepted' : 'todo')
    + '<span class="id">' + esc(s.number || 'then') + '</span>'
    + '<span class="title">' + esc(s.title) + '</span>'
    + '<span class="state">' + (s.done ? 'Done ' + esc(s.doneDate) : 'Open') + '</span></li>').join('');
  return '<section><details' + (anyOpen ? ' open' : '') + '><summary><h3>Plan</h3><span class="sum">' + done + ' of ' + plural(top.length, 'step') + ' done</span></summary><ul class="rows">' + rows + '</ul></details></section>';
}

function tasksBlock(file) {
  if (!file.readable) return '<section><h3>' + esc(file.rel) + '</h3><p class="empty">This tasks file could not be read.</p></section>';
  const counts = {};
  for (const t of file.tasks) counts[t.status] = (counts[t.status] || 0) + 1;
  const order = ['todo', 'in-progress', 'blocked', 'implemented', 'accepted', 'dropped'];
  const names = [...order.filter((s) => counts[s]), ...Object.keys(counts).filter((s) => !order.includes(s))];
  const summary = file.tasks.length === 0 ? 'no tasks' : plural(file.tasks.length, 'task') + ': ' + names.map((s) => counts[s] + ' ' + s).join(', ');
  const live = file.tasks.some((t) => !t.isParent && !FINISHED.has(t.status));
  const ralph = file.ralph.filter((r) => r.status && r.status !== 'done')
    .map((r) => '<p class="note">ralph run: ' + esc(r.status) + ', last updated ' + esc(r.updated || 'unknown') + ' (' + esc(r.rel) + ')</p>').join('');
  const rows = file.tasks.map((t) => {
    const notes = [];
    if (t.isParent) notes.push('parent, never built');
    if (t.parent) notes.push('part of ' + t.parent);
    if (t.waitsOn.length) notes.push('after ' + t.waitsOn.join(', '));
    if (t.needsYou) notes.push('needs you');
    return '<li class="row' + (t.parent ? ' sub' : '') + (FINISHED.has(t.status) ? ' done' : '') + '">'
      + mark(t.status)
      + '<span class="id">' + esc(t.id) + '</span>'
      + '<span class="title">' + esc(t.title) + (notes.length ? ' <span class="note">' + esc(notes.join(' · ')) + '</span>' : '') + '</span>'
      + '<span class="state">' + (t.needsYou ? '<span class="mark warn" aria-hidden="true">!</span> ' : '') + esc(t.status) + '</span></li>';
  }).join('');
  return '<section><details' + (live ? ' open' : '') + '><summary><h3>' + esc(file.title) + '</h3><span class="sum">' + esc(summary) + '</span></summary>'
    + '<p class="note">' + esc(file.rel) + (file.planStatus && file.planStatus !== 'ready' ? ' · plan is ' + esc(file.planStatus) : '') + '</p>' + ralph
    + (file.tasks.length ? '<ul class="rows">' + rows + '</ul>' : '<p class="empty">This tasks file has no tasks.</p>') + '</details></section>';
}

function projectCard(p) {
  if (!p.found) {
    return '<article class="card"><header><h2>' + esc(p.name) + '</h2></header><p class="path">' + esc(p.root) + '</p>'
      + '<p class="empty">Folder not found. Check this line in projects.txt.</p></article>';
  }
  const counts = [plural(p.open, 'open task'), p.blocked + ' blocked', p.needs.length + (p.needs.length === 1 ? ' needs you' : ' need you')].join(' · ');
  const problems = p.problems.map((x) => '<p class="problem"><span class="mark bad" aria-hidden="true">✕</span> ' + esc(x) + '</p>').join('');
  const tasks = p.taskFiles.length
    ? p.taskFiles.map(tasksBlock).join('')
    : '<section><h3>Tasks</h3><p class="empty">No tasks files in docs/tasks/.</p></section>';
  return '<article class="card"><header><h2>' + esc(p.name) + '</h2><span class="sum">' + esc(counts) + '</span></header>'
    + '<p class="path">' + esc(p.root) + (p.branch ? ' · branch ' + esc(p.branch) : ' · not a git folder') + '</p>'
    + problems + planBlock(p.plan) + tasks + '</article>';
}

const CSS = `
:root { color-scheme: light dark; --page:#f5f5f5; --surface:#ffffff; --ink:#191919; --ink2:#666666; --line:rgba(11,11,11,0.10); --good:#0aac23; --warn:#fbb315; --bad:#dc3c3d; --serious:#f18a59; }
@media (prefers-color-scheme: dark) { :root { --page:#101010; --surface:#191919; --ink:#efefef; --ink2:#9c9c9c; --line:rgba(255,255,255,0.10); } }
* { box-sizing: border-box; }
body { margin:0; background:var(--page); color:var(--ink); font:14px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
main { max-width: 900px; margin: 0 auto; padding: 24px 16px 48px; }
h1 { font-size: 20px; margin: 0; }
h2 { font-size: 16px; margin: 0; }
h3 { font-size: 14px; margin: 0; display: inline; }
.top { display:flex; justify-content:space-between; align-items:baseline; gap:12px; flex-wrap:wrap; margin-bottom:16px; }
.sum, .path, .note, .source, .tile-label, .state, .empty, .read { color: var(--ink2); }
.sum, .path, .note, .source, .state, .read { font-size: 12.5px; }
.tiles { display:grid; grid-template-columns: repeat(4, 1fr); gap: 8px; margin-bottom: 16px; }
.tile, .card, .needs { background: var(--surface); border: 1px solid var(--line); border-radius: 10px; }
.tile { padding: 12px 14px; }
.tile-value { font-size: 28px; font-weight: 600; font-variant-numeric: tabular-nums; line-height: 1.2; }
.needs, .card { padding: 14px 16px; margin-bottom: 12px; }
.needs ul { list-style:none; margin: 10px 0 0; padding: 0; display:grid; gap: 10px; }
.needs li { display:flex; gap: 10px; align-items:flex-start; }
.what { margin-top: 2px; }
.source { display:block; }
.card header { display:flex; justify-content:space-between; align-items:baseline; gap: 12px; flex-wrap:wrap; }
.path { margin: 2px 0 0; word-break: break-all; }
section { border-top: 1px solid var(--line); margin-top: 12px; padding-top: 10px; }
summary { cursor: pointer; }
summary .sum { margin-left: 8px; }
.rows { list-style:none; margin: 8px 0 0; padding: 0; }
.row { display:grid; grid-template-columns: 20px 44px 1fr auto; gap: 8px; align-items: baseline; padding: 3px 0; }
.row.sub { padding-left: 20px; }
.row.done .title, .row.done .id { color: var(--ink2); }
.id { font-variant-numeric: tabular-nums; }
.state { white-space: nowrap; text-align: right; }
.empty, .problem, section > .note, details > .note { margin: 6px 0 0; }
.mark { display:inline-block; width: 16px; height: 16px; line-height: 16px; border-radius: 50%; text-align:center; font-size: 11px; font-weight: 700; flex: none; }
.mark.good { color: var(--good); }
.mark.half { color: var(--ink); }
.mark.run { color: var(--ink); }
.mark.todo, .mark.off { color: var(--ink2); }
.mark.bad { background: var(--bad); color: #ffffff; }
.mark.warn { background: var(--warn); color: #0b0b0b; }
@media (max-width: 560px) { .tiles { grid-template-columns: repeat(2, 1fr); } .row { grid-template-columns: 20px 40px 1fr; } .state { grid-column: 3; text-align: left; } }
`;

function renderPage() {
  const roots = readConfig();
  const now = new Date().toLocaleTimeString('en-GB');
  const head = '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>agent-os projects</title><style>' + CSS + '</style></head><body><main>';
  const top = '<div class="top"><h1>agent-os projects</h1><span class="read">Read from the files at ' + esc(now) + '. Reload the page to read them again.</span></div>';
  if (roots === null) {
    return head + top + '<div class="card"><p class="empty">No projects.txt found at ' + esc(CONFIG) + '. Create it with one project folder path per line.</p></div></main></body></html>';
  }
  const projects = roots.map((root) => {
    try {
      return readProject(root);
    } catch (e) {
      return { root, name: path.basename(root), branch: '', found: true, plan: { state: 'none', steps: [], decide: [] }, taskFiles: [], needs: [], open: 0, blocked: 0, problems: ['This project could not be read: ' + firstLine(e.message)] };
    }
  });
  const open = projects.reduce((n, p) => n + p.open, 0);
  const blocked = projects.reduce((n, p) => n + p.blocked, 0);
  const needs = projects.reduce((n, p) => n + p.needs.length, 0);
  const tiles = '<div class="tiles">' + tile('Projects', projects.length) + tile('Open tasks', open) + tile('Blocked', blocked, 'bad') + tile('Needs you', needs, 'warn') + '</div>';
  const needList = projects.flatMap((p) => p.needs.map((n) => needLine(p, n))).join('');
  const needsPanel = '<div class="needs"><h2>Needs you</h2>' + (needList ? '<ul>' + needList + '</ul>' : '<p class="empty">Nothing is waiting on you.</p>') + '</div>';
  const cards = projects.length
    ? projects.map(projectCard).join('')
    : '<div class="card"><p class="empty">projects.txt lists no projects. Add one project folder path per line.</p></div>';
  return head + top + tiles + needsPanel + cards + '</main></body></html>';
}

// ─── The server ──────────────────────────────────────────────────

const server = http.createServer((req, res) => {
  const host = String(req.headers.host || '');
  const local = host === 'localhost:' + PORT || host === '127.0.0.1:' + PORT;
  const url = (req.url || '').split('?')[0];
  if (!local || req.method !== 'GET' || url !== '/') {
    res.writeHead(local ? 404 : 403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(local ? 'Not found' : 'This page answers only on this machine.');
    return;
  }
  let body;
  let code = 200;
  try {
    body = renderPage();
  } catch (e) {
    code = 500;
    body = '<!doctype html><meta charset="utf-8"><title>agent-os projects</title><p>The page could not be built: ' + esc(firstLine(e.message)) + '</p>';
  }
  res.writeHead(code, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
});

server.listen(PORT, '127.0.0.1', () => {
  console.log('agent-os status page: http://localhost:' + PORT);
});
