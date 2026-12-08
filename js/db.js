// Tiny IndexedDB helper. Stores: kv (settings, folder handle), meta (one row per PDF), blobs (the PDF data).
const NAME = 'minimeg-viewer';
let dbp;

function db() {
  if (!dbp) {
    dbp = new Promise((resolve, reject) => {
      const r = indexedDB.open(NAME, 1);
      r.onupgradeneeded = () => {
        const d = r.result;
        d.createObjectStore('kv');
        d.createObjectStore('meta', { keyPath: 'path' });
        d.createObjectStore('blobs', { keyPath: 'path' });
      };
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
  }
  return dbp;
}

async function run(stores, mode, fn) {
  const d = await db();
  return new Promise((resolve, reject) => {
    const t = d.transaction(stores, mode);
    const out = fn(...[].concat(stores).map(s => t.objectStore(s)));
    t.oncomplete = () => resolve(out && 'result' in out ? out.result : out);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
}

export const kvGet = k => run('kv', 'readonly', s => s.get(k));
export const kvSet = (k, v) => run('kv', 'readwrite', s => s.put(v, k));
export const kvDel = k => run('kv', 'readwrite', s => s.delete(k));

export const listMeta = () => run('meta', 'readonly', s => s.getAll());
export const getBlob = async path => (await run('blobs', 'readonly', s => s.get(path)))?.blob;

export function savePdf(meta, blob) {
  return run(['meta', 'blobs'], 'readwrite', (m, b) => {
    m.put(meta);
    return b.put({ path: meta.path, blob });
  });
}

export function deletePdfs(paths) {
  return run(['meta', 'blobs'], 'readwrite', (m, b) => {
    paths.forEach(p => { m.delete(p); b.delete(p); });
  });
}

export function clearLibrary() {
  return run(['meta', 'blobs'], 'readwrite', (m, b) => { m.clear(); b.clear(); });
}
