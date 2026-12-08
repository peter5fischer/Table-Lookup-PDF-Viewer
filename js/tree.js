// Builds the on-screen tree from the stored PDFs and the settings file.
//  - A drawing can be placed in up to MAX_PLACES categories.
//  - A drawing can have child drawings; it then works like a category for them (and can still be opened itself).
//  - Several revisions of one number collapse to the newest; older ones stay reachable from the full list.
import { norm, revRank } from './categories.js';
import { MAX_PLACES } from './config.js';

export function buildModel(allFiles, cfg) {
  const warnings = [];
  const hide = new Set(cfg.hide.map(norm));
  const files = allFiles.filter(f => !hide.has(f.key));
  const hidden = allFiles.length - files.length;

  for (const f of files) { f.kids = []; f.parents = []; f.places = []; f.older = []; f.supersededBy = null; }

  // one entry per drawing number: the newest revision
  const byKey = new Map();
  for (const f of files) (byKey.get(f.key) || byKey.set(f.key, []).get(f.key)).push(f);
  const canonical = [];
  for (const list of byKey.values()) {
    list.sort((a, b) => revRank(b.rev) - revRank(a.rev));
    const best = list[0];
    best.older = list.slice(1);
    best.older.forEach(o => { o.supersededBy = best; });
    canonical.push(best);
  }
  const find = ref => (byKey.get(norm(ref)) || [])[0] || null;

  const said = new Set();
  const missing = (ref, where) => {
    const k = norm(ref) + '|' + where;
    if (said.has(k)) return;
    said.add(k);
    warnings.push(`"${ref}" (${where}) is in the settings file but no PDF with that number was found.`);
  };

  // parents and children
  for (const rel of cfg.children) {
    const p = find(rel.parent);
    if (!p) { missing(rel.parent, 'parent drawing'); continue; }
    for (const c of rel.children) {
      const cf = find(c);
      if (!cf) { missing(c, 'child of ' + rel.parent); continue; }
      if (cf === p) { warnings.push(`"${rel.parent}" is listed as its own child.`); continue; }
      if (!p.kids.includes(cf)) { p.kids.push(cf); cf.parents.push(p); }
    }
  }

  // categories (order = order in the file)
  const cats = cfg.categories.map(cat => {
    const C = { name: cat.name, drawings: [], subs: [], count: 0 };
    const place = (refs, list, subName) => {
      for (const ref of refs) {
        const f = find(ref);
        if (!f) { missing(ref, 'in ' + cat.name + (subName ? ' > ' + subName : '')); continue; }
        if (list.includes(f)) continue;
        if (f.places.length >= MAX_PLACES) { warnings.push(`"${ref}" is in more than ${MAX_PLACES} categories, so "${cat.name}" was skipped for it.`); continue; }
        list.push(f); f.places.push({ category: cat.name, sub: subName || '' });
      }
    };
    place(cat.drawings, C.drawings, '');
    cat.subs.forEach(s => { const S = { name: s.name, drawings: [], count: 0 }; place(s.drawings, S.drawings, s.name); C.subs.push(S); });
    return C;
  });

  // everything not reachable from a category goes to Uncategorized (a drawing that is only a child is reachable through its parent)
  const reached = new Set();
  const visit = f => { if (reached.has(f)) return; reached.add(f); f.kids.forEach(visit); };
  const countOf = lists => { const seen = new Set(); const v = f => { if (seen.has(f)) return; seen.add(f); f.kids.forEach(v); }; lists.flat().forEach(v); return seen.size; };
  cats.forEach(C => C.drawings.concat(...C.subs.map(s => s.drawings)).forEach(visit));
  const byName = (a, b) => a.base.localeCompare(b.base, undefined, { numeric: true });
  const uncategorized = [];
  [...canonical].sort(byName).filter(f => !reached.has(f) && f.parents.length === 0).forEach(f => { uncategorized.push(f); visit(f); });
  [...canonical].sort(byName).filter(f => !reached.has(f)).forEach(f => { uncategorized.push(f); visit(f); });   // only possible if parents form a loop
  cats.forEach(C => { C.subs.forEach(S => { S.count = countOf([S.drawings]); }); C.count = countOf([C.drawings, ...C.subs.map(s => s.drawings)]); });

  if (!cfg.categories.length && allFiles.length) warnings.unshift('The settings in use have no categories, so every drawing is listed as Uncategorized.');

  return {
    files, canonical, cats, uncategorized, warnings, hidden,
    placed: canonical.filter(f => f.places.length).length,
    parents: canonical.filter(f => f.kids.length).length,
  };
}
