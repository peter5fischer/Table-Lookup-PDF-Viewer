// Part-number lookup. One function, resolve(text), used by search now and by QR scanning / BOM tap-to-open later.
// Layers, in order:  1 exact (after normalize)  2 variant suffix stripped  3 alias from minimeg.json  4 no match.
import { norm } from './categories.js';

const revRank = r => (r ? r.length * 100 + [...r].reduce((n, ch) => n * 27 + (ch.charCodeAt(0) - 64), 0) : 0);

export class Lookup {
  constructor(files, cfg) {
    this.cfg = cfg;
    this.byKey = new Map();      // normalized number -> files (several if several revisions exist)
    this.byVariant = new Map();  // normalized number with variant suffix stripped -> files
    for (const f of files) {
      const k = this.nk(f.base);
      (this.byKey.get(k) || this.byKey.set(k, []).get(k)).push(f);
      const v = this.strip(k);
      (this.byVariant.get(v) || this.byVariant.set(v, []).get(v)).push(f);
    }
  }

  nk(s) {
    let k = norm(String(s));
    for (const r of this.cfg.normalizeRules) { r.re.lastIndex = 0; k = k.replace(r.re, r.replace); }
    return k;
  }

  strip(k) {
    for (const s of this.cfg.variantSuffixes) if (k.length > s.length && k.endsWith(s)) return k.slice(0, -s.length);
    return k;
  }

  result(status, files, note = '') {
    const sorted = [...files].sort((a, b) => revRank(b.rev) - revRank(a.rev));
    return { status, files: sorted, best: sorted[0] || null, older: sorted.slice(1), note };
  }

  resolve(text) {
    const q = this.nk(text);
    if (!q) return this.result('none', []);

    let l = this.byKey.get(q);
    if (l) return this.result('exact', l);

    const sq = this.strip(q);
    l = this.byVariant.get(sq);
    if (l) {
      const numbers = new Set(l.map(f => this.nk(f.base)));
      return numbers.size === 1 ? this.result('variant', l) : this.result('ambiguous', l);
    }

    const a = this.cfg.aliases.get(norm(text)) || this.cfg.aliases.get(q);
    if (a) {
      const t = this.byKey.get(this.nk(a.target));
      if (t) return this.result('alias', t, a.note);
      return this.result('none', [], `Alias "${a.alias}" points to "${a.target}", which is not in the library.`);
    }
    return this.result('none', []);
  }
}
