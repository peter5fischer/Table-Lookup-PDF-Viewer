// Reads and checks minimeg.json (the settings file kept at the top of the drawing folder).
// The file describes the whole tree explicitly. Nothing is guessed from file names except the revision tag.
// Rule: a mistake in the file never crashes the app. Bad entries are skipped and reported in plain words.
import { DEFAULT_REV } from './categories.js';

export const CONFIG_NAME = 'minimeg.json';    // the file people edit, kept in the drawing folder
export const DEFAULTS_URL = 'defaults.json';  // empty starter settings shipped with the app (a different name on purpose, so it can never overwrite the real file)
export const MAX_PLACES = 5;                  // one drawing can sit in at most this many categories

function jsonProblem(e, text) {
  let line, col;
  let m = /line (\d+) column (\d+)/.exec(e.message);
  if (m) { line = +m[1]; col = +m[2]; }
  else if ((m = /position (\d+)/.exec(e.message))) {
    const before = text.slice(0, +m[1]);
    line = before.split('\n').length; col = +m[1] - before.lastIndexOf('\n');
  }
  const where = line ? ` near line ${line}, column ${col}` : '';
  return `The file is not valid JSON${where}. Usual causes: a missing comma between items, a missing quote, or a comma after the last item in a list.`;
}

// Returns { ok, config, problems[], errors[] }
export function parseConfigText(text) {
  let raw;
  try { raw = JSON.parse(String(text).replace(/^﻿/, '')); }
  catch (e) { return { ok: false, errors: [jsonProblem(e, String(text))], problems: [] }; }
  return validateConfig(raw);
}

const isObj = v => v && typeof v === 'object' && !Array.isArray(v);
const str = v => (typeof v === 'string' ? v.trim() : '');
const strList = v => (Array.isArray(v) ? v.map(str).filter(Boolean) : []);

export function validateConfig(raw) {
  const problems = [];
  if (!isObj(raw)) return { ok: false, errors: ['The file must contain one JSON object { ... } at the top level.'], problems };

  const cfg = {
    raw,
    version: raw.version ?? null,
    updated: str(raw.updated),
    libraryName: str(raw.libraryName),
    defaults: { openMode: null, emailRecipient: '' },
    revisionRe: DEFAULT_REV,
    categories: [],   // [{ name, drawings: [number], subs: [{ name, drawings: [number] }] }]
    children: [],     // [{ parent: number, children: [number] }]
    hide: [],         // [number]
  };

  if (raw.defaults !== undefined) {
    if (!isObj(raw.defaults)) problems.push('"defaults" should be an object { ... }.');
    else {
      if (['browser', 'app'].includes(raw.defaults.openMode)) cfg.defaults.openMode = raw.defaults.openMode;
      else if (raw.defaults.openMode !== undefined) problems.push('defaults.openMode must be "browser" or "app".');
      cfg.defaults.emailRecipient = str(raw.defaults.emailRecipient);
    }
  }

  if (raw.revisionPattern !== undefined) {
    try {
      const src = String(raw.revisionPattern);
      const re = new RegExp(src, 'i');
      if (!/\((?!\?)/.test(src)) throw new Error('needs one ( ) group around the revision letters');
      cfg.revisionRe = re;
    } catch (e) { problems.push(`"revisionPattern" was ignored (${e.message}). Using the default.`); }
  }

  // categories: category > subcategory > drawing numbers, in the order they should appear
  if (raw.categories !== undefined && !Array.isArray(raw.categories)) {
    return { ok: false, errors: ['"categories" must be a list [ ... ].'], problems };
  }
  const byName = new Map();
  (raw.categories || []).forEach((c, ci) => {
    const name = str(c && c.name);
    if (!isObj(c) || !name) { problems.push(`categories item ${ci + 1}: needs a "name".`); return; }
    let cat = byName.get(name.toLowerCase());
    if (!cat) { cat = { name, drawings: [], subs: [] }; byName.set(name.toLowerCase(), cat); cfg.categories.push(cat); }
    cat.drawings.push(...strList(c.drawings));
    if (c.drawings !== undefined && !Array.isArray(c.drawings)) problems.push(`Category "${name}": "drawings" must be a list.`);
    if (c.subcategories !== undefined && !Array.isArray(c.subcategories)) problems.push(`Category "${name}": "subcategories" must be a list.`);
    (Array.isArray(c.subcategories) ? c.subcategories : []).forEach((s, si) => {
      const sn = str(s && s.name);
      if (!isObj(s) || !sn) { problems.push(`Category "${name}": subcategory ${si + 1} needs a "name".`); return; }
      let sub = cat.subs.find(x => x.name.toLowerCase() === sn.toLowerCase());
      if (!sub) { sub = { name: sn, drawings: [] }; cat.subs.push(sub); }
      sub.drawings.push(...strList(s.drawings));
    });
  });

  // children: a parent drawing that works like a category for the drawings that belong to it
  if (raw.children !== undefined && !Array.isArray(raw.children)) problems.push('"children" must be a list.');
  (Array.isArray(raw.children) ? raw.children : []).forEach((r, i) => {
    const parent = str(r && r.parent);
    if (!parent) { problems.push(`children item ${i + 1}: needs a "parent".`); return; }
    const kids = strList(r.children);
    const same = cfg.children.find(x => x.parent.toLowerCase() === parent.toLowerCase());
    if (same) same.children.push(...kids); else cfg.children.push({ parent, children: kids });
  });

  if (raw.hide !== undefined && !Array.isArray(raw.hide)) problems.push('"hide" must be a list of drawing numbers.');
  cfg.hide = strList(raw.hide);

  // settings files from the earlier version used patterns, aliases and so on. Say so instead of silently ignoring them.
  const legacy = ['ignore', 'overrides', 'aliases', 'normalize', 'variantSuffixes'].some(k => Array.isArray(raw[k]) && raw[k].length)
    || (raw.categories || []).some(c => c && (c.patterns || (c.subcategories || []).some(s => s && s.patterns)));
  if (legacy) problems.push('This settings file is in the earlier format (patterns, aliases, exceptions). Those parts are ignored. Ask for a new file made from the current Excel template.');

  return { ok: true, config: cfg, problems, errors: [] };
}
