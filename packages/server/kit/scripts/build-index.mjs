#!/usr/bin/env node
// Rebuilds the two generated parts of the knowledge base from the project sheets, without a model:
// the project index in AGENTS.md and the system map in system-map.md.
//
//   node scripts/build-index.mjs
//
// The base is ${KB_BASE:-<folder of the script>/..}. Reads projects/*/overview.md (front matter
// `project`, `aliases`, `summary`, `terms`, and the "## Dependencies" section) and `root` and the
// projects' `path` in locations.yaml (never locations.local.yaml, which is personal). Writes only
// between the markers (`kb-index:start`..`kb-index:end`, `kb-system-map:start`..`kb-system-map:end`),
// and only when the content changes. Needs Node 20 or later, no dependency.
//
// Dependencies grammar, one bullet per label, continuation lines indented, `**` around the label
// allowed:
//   - Calls: `id`[, `id`...] — why      edges this -> id          (Publishes to: same)
//   - Called by: `id`[, ...] — why      edges id -> this          (Consumes from: same)
//   - Library: `id`[, ...] — why        shared library, not a call (Libraries, Uses library)
// `[(name)]` is a system outside the base. Other labels are ignored.
import { existsSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ID_RE = /^[a-z0-9][a-z0-9._-]*$/;
const WHY_MAX = 60;
const INLINE_WHY_MAX_TARGETS = 8;
const CHECK_LISTED = 20;

const INDEX_START = '<!-- kb-index:start';
const INDEX_END = '<!-- kb-index:end -->';
const MAP_START = '<!-- kb-system-map:start';
const MAP_END = '<!-- kb-system-map:end -->';

const CALLS = new Set(['calls', 'publishes to']);
const CALLED_BY = new Set(['called by', 'consumes from']);
const LIBRARY = new Set(['library', 'libraries', 'uses library', 'uses libraries']);

// ---------------------------------------------------------------------------------------------
// Reading the sheets

/** Strips surrounding quotes and a trailing ` # comment` from a front matter value. */
function scalar(raw) {
  let value = raw.trim();
  const quoted = /^(["'])(.*)\1/.exec(value);
  if (quoted) return quoted[2].trim();
  value = value.replace(/\s+#.*$/, '').trim();
  return value;
}

/** An inline list `[a, b]` (or a bare `a, b`), commas inside quotes kept. */
function inlineList(raw) {
  let value = raw.replace(/\s+#.*$/, '').trim();
  if (value.startsWith('[') && value.endsWith(']')) value = value.slice(1, -1);
  const items = [];
  let current = '';
  let quote = '';
  for (const ch of value) {
    if (quote) {
      if (ch === quote) quote = '';
      else current += ch;
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === ',') {
      items.push(current);
      current = '';
    } else current += ch;
  }
  items.push(current);
  return items.map((item) => item.trim()).filter((item) => item !== '');
}

/** The front matter keys the index needs, and the body that follows. */
function splitFrontMatter(text) {
  const match = /^\uFEFF?---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n|$)/.exec(text);
  if (!match) return undefined;
  const keys = new Map();
  const lines = match[1].split('\n');
  for (let i = 0; i < lines.length; i++) {
    const key = /^([A-Za-z_-]+):[ \t]*(.*)$/.exec(lines[i]);
    if (!key) continue;
    let value = key[2];
    if (value.trim() === '' || /^[|>][-+]?$/.test(value.trim())) {
      // A block: `- item` lines, or an indented text.
      const block = [];
      while (i + 1 < lines.length && /^[ \t]+\S/.test(lines[i + 1])) block.push(lines[++i].trim());
      value = block.every((line) => line.startsWith('- '))
        ? `[${block.map((line) => line.slice(2).trim()).join(', ')}]`
        : block.join(' ');
    }
    keys.set(key[1], value);
  }
  return { keys, body: text.slice(match[0].length) };
}

/** The Dependencies bullets as `{ label, text }`, continuation lines joined to their bullet. */
function dependencyBullets(body) {
  const lines = body.replace(/<!--[\s\S]*?-->/g, '').split('\n');
  const start = lines.findIndex((line) => /^##[ \t]+Dependencies[ \t]*$/i.test(line));
  if (start < 0) return [];
  const bullets = [];
  for (const line of lines.slice(start + 1)) {
    if (/^#{1,2}[ \t]/.test(line)) break;
    const bullet = /^[-*+][ \t]+(.*)$/.exec(line);
    if (bullet) bullets.push(bullet[1].trim());
    else if (/^[ \t]+\S/.test(line) && bullets.length > 0)
      bullets[bullets.length - 1] += ` ${line.trim()}`;
  }
  const parsed = [];
  for (const bullet of bullets) {
    const match =
      /^(?:\*\*|__)?([A-Za-z][A-Za-z ]*?)[ \t]*(?:\*\*|__)?[ \t]*:[ \t]*(?:\*\*|__)?[ \t]*(.*)$/.exec(
        bullet,
      );
    if (match)
      parsed.push({ label: match[1].toLowerCase().replace(/\s+/g, ' '), text: match[2].trim() });
  }
  return parsed;
}

/** First clause of a reason, cut around WHY_MAX characters on a word, backticks balanced. */
function shortWhy(raw) {
  let why = raw.trim().split(/\.(?:\s|$)|;\s/)[0] ?? '';
  // A parenthesis after a few words starts a detail (a path, a client): leave it out.
  const detail = why.search(/\s\(/);
  if (detail >= 12) why = why.slice(0, detail);
  why = why.trim().replace(/[,:]$/, '');
  let cut = false;
  if (why.length > WHY_MAX) {
    const head = why.slice(0, WHY_MAX + 1);
    const space = head.lastIndexOf(' ');
    why = (space > WHY_MAX / 2 ? head.slice(0, space) : head.slice(0, WHY_MAX)).trimEnd();
    cut = true;
  }
  // Unbalanced backticks or parentheses, left by the cut or by the source: drop the open part.
  const count = (text, ch) => [...text].filter((c) => c === ch).length;
  if (count(why, '`') % 2 === 1) why = why.slice(0, why.lastIndexOf('`')).trimEnd();
  while (count(why, '(') > count(why, ')')) why = why.slice(0, why.lastIndexOf('(')).trimEnd();
  while (why.endsWith(')') && count(why, ')') > count(why, '(')) why = why.slice(0, -1);
  return cut ? `${why}…` : why;
}

/**
 * What a dependency line names: project-like ids, external systems `[(name)]`, and its reason.
 * `known` (ids that have a sheet) lets bare words, without backticks, count when they are projects.
 */
export function parseTargets(text, known = new Set()) {
  const separator = /\s[—–]\s|\s--?\s|(?<=[`\]])\s*:\s/.exec(text);
  // Without a reason, what follows the first clause is a remark, not more ids.
  const idsPart = separator ? text.slice(0, separator.index) : text.split(/;|\.\s/)[0];
  const why = separator ? shortWhy(text.slice(separator.index + separator[0].length)) : '';
  const externals = [];
  let rest = idsPart.replace(/`?\[\(([^)\]]+)\)\]`?/g, (_all, name) => {
    externals.push(name.trim());
    return ' ';
  });
  rest = rest.replace(/\([^)]*\)/g, ' ');
  const ids = [...rest.matchAll(/`([^`]+)`/g)]
    .map((m) => m[1].trim())
    .filter((id) => ID_RE.test(id));
  if (!rest.includes('`')) {
    // Bare words: only a project of the base is believed.
    for (const word of rest.split(/[\s,;&]+|\band\b/)) {
      const id = word.replace(/^\*+|\*+$/g, '');
      if (known.has(id) && !ids.includes(id)) ids.push(id);
    }
  }
  return { ids: [...new Set(ids)], externals: [...new Set(externals)], why };
}

/** A sheet's data, or undefined without front matter. */
export function parseSheet(folder, text) {
  const split = splitFrontMatter(text.replace(/\r\n?/g, '\n'));
  if (!split) return undefined;
  const { keys, body } = split;
  const project = scalar(keys.get('project') ?? '');
  return {
    folder,
    id: project || folder,
    aliases: inlineList(keys.get('aliases') ?? ''),
    terms: inlineList(keys.get('terms') ?? ''),
    summary: scalar(keys.get('summary') ?? '').replace(/\s+/g, ' '),
    bullets: dependencyBullets(body),
  };
}

/** `root` and the projects' own `path` from locations.yaml, as written (`${root}` expanded). */
export function parseLocations(text) {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  let root = '';
  const paths = new Map();
  let inProjects = false;
  let current = '';
  for (const line of lines) {
    if (/^\s*(#.*)?$/.test(line)) continue;
    const top = /^([A-Za-z_-]+):[ \t]*(.*)$/.exec(line);
    if (top) {
      inProjects = top[1] === 'projects';
      if (top[1] === 'root') root = scalar(top[2]);
      continue;
    }
    if (!inProjects) continue;
    const project = /^[ \t]+([^\s:#]+):[ \t]*(?:#.*)?$/.exec(line);
    if (project) current = project[1];
    const own = /^[ \t]+path:[ \t]*(.*)$/.exec(line);
    if (own && current) paths.set(current, scalar(own[1]).replaceAll('${root}', root));
  }
  return { root, paths };
}

// ---------------------------------------------------------------------------------------------
// The links

/** Nodes and edges of the whole base, and the libraries with their users. */
export function collectLinks(sheets) {
  const known = new Set(sheets.map((sheet) => sheet.id));
  const edges = new Map(); // "from\0to" -> edge
  const libraries = new Map();
  const notes = [];

  const node = (key) =>
    key.startsWith('ext:')
      ? { key, kind: 'ext', name: key.slice(4) }
      : { key, kind: known.has(key) ? 'project' : 'plain' };
  const edge = (from, to) => {
    const key = `${from}\0${to}`;
    if (!edges.has(key))
      edges.set(key, { from: node(from), to: node(to), caller: undefined, callee: undefined });
    return edges.get(key);
  };

  for (const sheet of sheets) {
    for (const { label, text } of sheet.bullets) {
      const calls = CALLS.has(label);
      const calledBy = CALLED_BY.has(label);
      const library = LIBRARY.has(label);
      if (!calls && !calledBy && !library) continue;
      const { ids, externals, why } = parseTargets(text, known);
      const targets = [...ids, ...externals.map((name) => `ext:${name}`)];
      if (library) {
        for (const id of ids) {
          if (!libraries.has(id)) libraries.set(id, new Set());
          libraries.get(id).add(sheet.id);
        }
        continue;
      }
      if (targets.length === 0 && text !== '' && !/^(none|n\/a|nothing|no|-|—|–)\b/i.test(text)) {
        notes.push(`${sheet.folder}: no id found in "${label}: ${text.slice(0, 50)}"`);
      }
      for (const target of targets) {
        if (target === sheet.id) continue;
        const link = calls ? edge(sheet.id, target) : edge(target, sheet.id);
        const side = calls ? 'caller' : 'callee';
        link[side] ??= { sheet, why };
      }
    }
  }
  // A library for one sheet is a library for all: some write "Calls: `common`" for shared code.
  for (const [key, link] of edges) {
    const users = link.to.kind === 'ext' ? undefined : libraries.get(link.to.key);
    if (users === undefined) continue;
    users.add(link.from.key);
    edges.delete(key);
  }
  return { known, edges: [...edges.values()].sort(byEdge), libraries, notes };
}

/** Plain code point order: the same result on every machine. */
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const byEdge = (a, b) => cmp(a.from.key, b.from.key) || cmp(a.to.key, b.to.key);
const label = (n) => (n.kind === 'ext' ? n.name : n.key);
const sheetPath = (sheet) => `projects/${sheet.folder}/overview.md`;
const sheetOf = (edge) => edge.caller?.sheet ?? edge.callee?.sheet;
const whyOf = (edge) => edge.caller?.why || edge.callee?.why || '';
const between = (edge) => edge.from.kind === 'project' && edge.to.kind === 'project';

/** Links that only one of two documented projects states. */
function toCheck(edges) {
  return edges
    .filter((edge) => between(edge) && (edge.caller === undefined) !== (edge.callee === undefined))
    .map((edge) =>
      edge.caller
        ? `${edge.from.key} → ${edge.to.key}: ${edge.to.key} does not list ${edge.from.key} under Called by`
        : `${edge.from.key} → ${edge.to.key}: ${edge.from.key} does not list ${edge.to.key} under Calls`,
    );
}

// ---------------------------------------------------------------------------------------------
// Writing the parts

const cell = (text) => text.replace(/\s+/g, ' ').trim().replaceAll('|', '\\|');

/**
 * A Markdown table. Cells are not padded (a padded table of fifty projects doubles the size of
 * AGENTS.md, which every conversation loads); the separator is as wide as its header, which is
 * how Prettier writes a table with no row.
 */
function table(header, rows) {
  const line = (row) => `| ${row.join(' | ')} |`;
  return [
    line(header),
    line(header.map((text) => '-'.repeat(Math.max(3, text.length)))),
    ...rows.map((row) => line(row.map(cell))),
  ].join('\n');
}

/** The content between the index markers of AGENTS.md. */
export function indexContent(sheets, links, locations) {
  const rows = sheets.map((sheet) => [
    sheet.id,
    sheet.aliases.join(', '),
    sheet.terms.join(', '),
    sheet.summary,
    sheetPath(sheet),
  ]);
  const parts = [table(['Project', 'Aliases', 'Terms', 'Summary', 'Sheet'], rows)];

  const own = [...locations.paths]
    .sort(([a], [b]) => cmp(a, b))
    .map(([id, folder]) => `${id}: \`${folder}\``);
  const clones = [];
  if (locations.root) clones.push(`\`${locations.root}/<id>\``);
  if (own.length > 0) clones.push(`${locations.root ? 'elsewhere: ' : ''}${own.join(', ')}`);
  if (clones.length > 0) parts.push(`Clones: ${clones.join('; ')}`);

  const callers = new Map();
  for (const edge of links.edges.filter(between)) {
    if (!callers.has(edge.from.key)) callers.set(edge.from.key, []);
    callers.get(edge.from.key).push(edge);
  }
  if (callers.size > 0) {
    const calls = [...callers].map(([from, list]) => [
      from,
      list
        .map((edge) =>
          list.length > INLINE_WHY_MAX_TARGETS || !whyOf(edge)
            ? edge.to.key
            : `${edge.to.key} (${whyOf(edge)})`,
        )
        .join(', '),
    ]);
    parts.push(`Who calls whom:\n\n${table(['From', 'Calls'], calls)}`);
  }
  return parts.join('\n\n');
}

/** The content between the system map markers. */
export function systemMapContent(sheets, links) {
  const keyed = new Map(sheets.map((sheet) => [sheet.id, { key: sheet.id, kind: 'project' }]));
  for (const edge of links.edges) {
    for (const n of [edge.from, edge.to]) if (!keyed.has(n.key)) keyed.set(n.key, n);
  }
  if (keyed.size === 0) return 'No project documented yet.';

  const parts = [];
  const nodes = [...keyed.values()].sort((a, b) => cmp(a.key, b.key));
  if (links.edges.length === 0) {
    parts.push('No call between projects documented yet.');
  } else {
    const names = new Map();
    const used = new Set();
    for (const n of nodes) {
      let name = `n_${n.key.replace(/[^A-Za-z0-9]/g, '_')}`;
      while (used.has(name)) name += '_';
      used.add(name);
      names.set(n.key, name);
    }
    const text = (value) => value.replaceAll('`', '').replaceAll('"', "'");
    const drawn = nodes.map((n) =>
      n.kind === 'ext'
        ? `  ${names.get(n.key)}[("${text(n.name)}")]`
        : `  ${names.get(n.key)}["${text(n.key)}"]`,
    );
    const arrows = links.edges.map((edge) => {
      const why = whyOf(edge);
      return `  ${names.get(edge.from.key)} -->${why ? `|"${text(why)}"|` : ''} ${names.get(edge.to.key)}`;
    });
    parts.push(['```mermaid', 'flowchart LR', ...drawn, ...arrows, '```'].join('\n'));
    parts.push(
      table(
        ['From', 'To', 'Why', 'Source sheet'],
        links.edges.map((edge) => [
          edge.from.kind === 'ext' ? `${edge.from.name} (external)` : edge.from.key,
          edge.to.kind === 'ext' ? `${edge.to.name} (external)` : edge.to.key,
          whyOf(edge),
          sheetPath(sheetOf(edge)),
        ]),
      ),
    );
  }
  if (links.libraries.size > 0) {
    const lines = [...links.libraries]
      .sort(([a], [b]) => cmp(a, b))
      .map(([id, users]) => `- ${id}: used by ${[...users].sort().join(', ')}`);
    parts.push(`Libraries:\n\n${lines.join('\n')}`);
  }
  const check = toCheck(links.edges);
  if (check.length > 0) parts.push(`To check:\n\n${check.map((line) => `- ${line}`).join('\n')}`);
  return parts.join('\n\n');
}

/** `text` with what lies between the markers replaced; throws when a marker is missing. */
export function replaceBetween(text, startMarker, endMarker, content, name) {
  const crlf = text.includes('\r\n');
  const source = text.replace(/\r\n/g, '\n');
  const start = source.indexOf(startMarker);
  const startClose = start < 0 ? -1 : source.indexOf('-->', start);
  const end = startClose < 0 ? -1 : source.indexOf(endMarker, startClose);
  if (start < 0 || startClose < 0 || end < 0) {
    throw new Error(`${name}: marker "${startMarker}" … "${endMarker}" not found`);
  }
  const head = source.slice(0, startClose + 3);
  const result = `${head}\n\n${content}\n\n${source.slice(end)}`;
  return crlf ? result.replaceAll('\n', '\r\n') : result;
}

// ---------------------------------------------------------------------------------------------
// The base

/** Rebuilds both parts in `base`. Returns what changed; throws before writing anything on error. */
export function buildBase(base) {
  const warnings = [];
  const sheets = [];
  const projectsDir = path.join(base, 'projects');
  const folders = existsSync(projectsDir)
    ? readdirSync(projectsDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort()
    : [];
  for (const folder of folders) {
    const file = path.join(projectsDir, folder, 'overview.md');
    if (!existsSync(file)) continue;
    const sheet = parseSheet(folder, readFileSync(file, 'utf8'));
    if (sheet) sheets.push(sheet);
    else warnings.push(`projects/${folder}/overview.md: no front matter, skipped`);
  }
  sheets.sort((a, b) => cmp(a.id, b.id));

  const locationsFile = path.join(base, 'locations.yaml');
  const locations = existsSync(locationsFile)
    ? parseLocations(readFileSync(locationsFile, 'utf8'))
    : { root: '', paths: new Map() };
  const links = collectLinks(sheets);
  warnings.push(...links.notes);

  const targets = [
    ['AGENTS.md', INDEX_START, INDEX_END, indexContent(sheets, links, locations)],
    ['system-map.md', MAP_START, MAP_END, systemMapContent(sheets, links)],
  ];
  const writes = [];
  for (const [name, start, end, content] of targets) {
    const file = path.join(base, name);
    if (!existsSync(file)) throw new Error(`${name} not found in ${base}`);
    const before = readFileSync(file, 'utf8');
    const after = replaceBetween(before, start, end, content, name);
    if (after !== before) writes.push([name, file, after]);
  }
  for (const [, file, after] of writes) writeFileSync(file, after);

  return {
    projects: sheets.length,
    links: links.edges.length,
    changed: writes.map(([name]) => name),
    toCheck: toCheck(links.edges),
    warnings,
  };
}

function main() {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const base = path.resolve(process.env.KB_BASE || path.join(here, '..'));
  let result;
  try {
    result = buildBase(base);
  } catch (error) {
    console.error(`build-index: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
  for (const warning of result.warnings.slice(0, CHECK_LISTED))
    console.error(`warning: ${warning}`);
  if (result.warnings.length > CHECK_LISTED)
    console.error(`warning: … and ${result.warnings.length - CHECK_LISTED} more`);
  console.log(
    `${result.projects} projects, ${result.links} links. ${result.changed.length > 0 ? `Changed: ${result.changed.join(', ')}.` : 'Nothing changed.'}`,
  );
  if (result.toCheck.length > 0) {
    console.log(`To check (${result.toCheck.length}):`);
    for (const line of result.toCheck.slice(0, CHECK_LISTED)) console.log(`- ${line}`);
    if (result.toCheck.length > CHECK_LISTED)
      console.log(`… and ${result.toCheck.length - CHECK_LISTED} more`);
  }
}

if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  main();
}
