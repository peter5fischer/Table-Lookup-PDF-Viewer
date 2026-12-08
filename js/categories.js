// File-name helpers. The tree itself comes from minimeg.json (see tree.js); only the revision tag is read from the name.

export const UNCAT = 'Uncategorized';

// Used for matching and searching: ignore case, hyphens, spaces, underscores and dots.
export const norm = s => String(s).toUpperCase().replace(/[\s\-_.]+/g, '');

export const DEFAULT_REV = /[\s_-]?rev([A-Za-z0-9]{1,2})$/i;   // revA, revB, REV01, " REV01"

// "AB100-PART-WrevB.pdf" -> base "AB100-PART-W", rev "B"
export function parseName(filename, revRe = DEFAULT_REV) {
  const stem = filename.replace(/\.pdf$/i, '');
  const m = revRe.exec(stem);
  const base = (m ? stem.slice(0, m.index) : stem).trim();
  const rev = m ? (m[1] || '').toUpperCase() : '';
  return { base, rev, key: norm(base) };
}

// Higher = newer. A number or longer tag beats a shorter one (B < C < AA).
export const revRank = r => (r ? r.length * 1e6 + [...r].reduce((n, ch) => n * 128 + ch.charCodeAt(0), 0) : 0);
