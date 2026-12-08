// Reads and checks minimeg.json (the configuration file kept in the PDF folder).
// Rule: a mistake in the file never crashes the app. Bad entries are skipped and reported in plain words.
import { tokenize, norm, DEFAULT_REV } from './categories.js';

export const CONFIG_NAME = 'minimeg.json';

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
    rules: [], categoryNames: [], catOrder: new Map(), subOrder: new Map(),
    ignore: [], overrides: new Map(), aliases: new Map(),
    normalizeRules: [], variantSuffixes: [],
  };

  // defaults
  if (raw.defaults !== undefined) {
    if (!isObj(raw.defaults)) problems.push('"defaults" should be an object { ... }.');
    else {
      if (['browser', 'app'].includes(raw.defaults.openMode)) cfg.defaults.openMode = raw.defaults.openMode;
      else if (raw.defaults.openMode !== undefined) problems.push('defaults.openMode must be "browser" or "app".');
      cfg.defaults.emailRecipient = str(raw.defaults.emailRecipient);
    }
  }

  // revision tag
  if (raw.revisionPattern !== undefined) {
    try {
      const re = new RegExp(String(raw.revisionPattern), 'i');
      if (!/\((?!\?)/.test(String(raw.revisionPattern))) throw new Error('needs one ( ) group around the revision letters');
      cfg.revisionRe = re;
    } catch (e) { problems.push(`"revisionPattern" was ignored (${e.message}). Using the default.`); }
  }

  // categories (nested: category > subcategories; order in the file = order on screen)
  if (raw.categories !== undefined && !Array.isArray(raw.categories)) {
    return { ok: false, errors: ['"categories" must be a list [ ... ].'], problems };
  }
  (raw.categories || []).forEach((c, ci) => {
    const name = str(c && c.name);
    if (!isObj(c) || !name) { problems.push(`categories item ${ci + 1}: needs a "name".`); return; }
    cfg.categoryNames.push(name);
    cfg.catOrder.set(name, ci);
    const add = (patterns, sub, si) => {
      (Array.isArray(patterns) ? patterns : []).forEach(p => {
        const pat = str(p);
        if (!pat) return;
        cfg.rules.push({ pattern: pat, tokens: tokenize(pat), category: name, sub, order: ci * 1000 + si });
      });
      if (patterns !== undefined && !Array.isArray(patterns)) problems.push(`Category "${name}"${sub ? ' > ' + sub : ''}: "patterns" must be a list.`);
    };
    add(c.patterns, '', 0);
    if (c.subcategories !== undefined && !Array.isArray(c.subcategories)) problems.push(`Category "${name}": "subcategories" must be a list.`);
    const subs = Array.isArray(c.subcategories) ? c.subcategories : [];
    if (subs.length > 5) problems.push(`Category "${name}" has ${subs.length} subcategories (the plan says up to 5).`);
    subs.forEach((s, si) => {
      const sn = str(s && s.name);
      if (!isObj(s) || !sn) { problems.push(`Category "${name}": subcategory ${si + 1} needs a "name".`); return; }
      cfg.subOrder.set(name + '\u0000' + sn, si + 1);
      add(s.patterns, sn, si + 1);
    });
  });

  // ignore: files to hide (same pattern style as categories)
  if (raw.ignore !== undefined && !Array.isArray(raw.ignore)) problems.push('"ignore" must be a list of patterns.');
  (Array.isArray(raw.ignore) ? raw.ignore : []).forEach(p => {
    if (p && typeof p === 'object' && str(p.file)) { cfg.ignore.push({ pattern: str(p.file), exactKey: norm(p.file) }); return; }  // one exact drawing
    const pat = typeof p === 'string' ? p : p && p.pattern;
    if (str(pat)) cfg.ignore.push({ pattern: str(pat), tokens: tokenize(pat) });                                                   // every drawing matching the pattern
  });

  // overrides: pin one specific drawing to a category (edge cases)
  if (raw.overrides !== undefined && !Array.isArray(raw.overrides)) problems.push('"overrides" must be a list.');
  (Array.isArray(raw.overrides) ? raw.overrides : []).forEach((o, i) => {
    const file = str(o && o.file), category = str(o && o.category);
    if (!file || !category) { problems.push(`overrides item ${i + 1}: needs "file" and "category".`); return; }
    cfg.overrides.set(norm(file), { file, category, sub: str(o.subcategory), note: str(o.note) });
  });

  // normalize: text fixes applied to both sides before lookup
  if (raw.normalize !== undefined && !Array.isArray(raw.normalize)) problems.push('"normalize" must be a list.');
  (Array.isArray(raw.normalize) ? raw.normalize : []).forEach((n, i) => {
    try {
      cfg.normalizeRules.push({ re: new RegExp(String(n.pattern), 'g'), replace: String(n.replace ?? ''), pattern: String(n.pattern), note: str(n.note) });
    } catch (e) { problems.push(`normalize item ${i + 1} was skipped (${e.message}).`); }
  });

  // variantSuffixes: endings that mean "same drawing, other variant" (-LH, -RH, -T, -B, trailing S)
  if (raw.variantSuffixes !== undefined && !Array.isArray(raw.variantSuffixes)) problems.push('"variantSuffixes" must be a list.');
  cfg.variantSuffixes = (Array.isArray(raw.variantSuffixes) ? raw.variantSuffixes : [])
    .map(s => norm(String(s))).filter(Boolean).sort((a, b) => b.length - a.length);

  // aliases: another name for a drawing (BOM spelling, title-block spelling, old numbers)
  if (raw.aliases !== undefined && !Array.isArray(raw.aliases)) problems.push('"aliases" must be a list.');
  (Array.isArray(raw.aliases) ? raw.aliases : []).forEach((a, i) => {
    const alias = str(a && a.alias), target = str(a && a.target);
    if (!alias || !target) { problems.push(`aliases item ${i + 1}: needs "alias" and "target".`); return; }
    cfg.aliases.set(norm(alias), { alias, target, note: str(a.note) });
  });

  return { ok: true, config: cfg, problems, errors: [] };
}
