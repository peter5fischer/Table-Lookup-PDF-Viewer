// Filename parsing and category matching. The rules themselves come from minimeg.json (see config.js).

export const UNCAT = 'Uncategorized';
export const tokenize = s => s.toUpperCase().split(/[\s\-_]+/).filter(Boolean);
// Used for searching: ignore case, hyphens, spaces, underscores and dots.
export const norm = s => s.toUpperCase().replace(/[\s\-_.]+/g, '');

export const DEFAULT_REV = /rev([A-Za-z]{1,2})$/i;

// "EOE2FP-BASEFRAME-WrevB.pdf" -> base "EOE2FP-BASEFRAME-W", rev "B"
export function parseName(filename, revRe = DEFAULT_REV) {
  const stem = filename.replace(/\.pdf$/i, '');
  const m = revRe.exec(stem);
  const base = m ? stem.slice(0, m.index) : stem;
  const rev = m ? (m[1] || '').toUpperCase() : '';
  return { base, rev, tokens: tokenize(base), key: norm(base) };
}

// Does the pattern appear as whole, consecutive tokens inside the file's tokens?
// A pattern token ending in * matches any token that starts with the text before the *.
export function matchesTokens(patternTokens, fileTokens) {
  const p = patternTokens, n = fileTokens.length;
  for (let i = 0; i + p.length <= n; i++) {
    let ok = true;
    for (let j = 0; j < p.length; j++) {
      const pt = p[j], ft = fileTokens[i + j];
      if (!(pt.endsWith('*') ? ft.startsWith(pt.slice(0, -1)) : pt === ft)) { ok = false; break; }
    }
    if (ok) return true;
  }
  return false;
}

// Most specific rule wins: more tokens first, then more characters, then earlier in the file.
export function classify(tokens, rules) {
  let best = null, bestScore = -1;
  for (const r of rules) {
    if (!matchesTokens(r.tokens, tokens)) continue;
    const score = r.tokens.length * 1000 + r.tokens.join('').length;
    if (score > bestScore) { best = r; bestScore = score; }
  }
  return best;
}

// Group classified files into Category > Subcategory (order follows the order in minimeg.json).
export function buildTree(files, rules) {
  const catOrder = new Map(), subOrder = new Map();
  rules.forEach(r => {
    catOrder.set(r.category, Math.min(catOrder.get(r.category) ?? 1e9, r.order));
    const k = r.category + '\u0000' + r.sub;
    subOrder.set(k, Math.min(subOrder.get(k) ?? 1e9, r.order));
  });
  const cats = new Map();
  for (const f of files) {
    const c = f.category, s = f.sub;
    if (!cats.has(c)) cats.set(c, { name: c, order: c === UNCAT ? 1e12 : catOrder.get(c) ?? 1e9, subs: new Map(), files: [] });
    const cat = cats.get(c);
    if (s) {
      if (!cat.subs.has(s)) cat.subs.set(s, { name: s, order: subOrder.get(c + '\u0000' + s) ?? 1e9, files: [] });
      cat.subs.get(s).files.push(f);
    } else cat.files.push(f);
  }
  const byName = (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true });
  const byFile = (a, b) => a.base.localeCompare(b.base, undefined, { numeric: true });
  const sorted = [...cats.values()].sort((a, b) => a.order - b.order || byName(a, b));
  sorted.forEach(c => {
    c.subs = [...c.subs.values()].sort((a, b) => a.order - b.order || byName(a, b));
    c.count = c.files.length + c.subs.reduce((n, s) => n + s.files.length, 0);
    c.files.sort(byFile); c.subs.forEach(s => s.files.sort(byFile));
  });
  return sorted;
}
