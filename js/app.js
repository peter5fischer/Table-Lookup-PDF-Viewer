// Drawing library viewer - main app logic.
import { kvGet, kvSet, kvDel, listMeta, getBlob, savePdf, deletePdfs, clearLibrary } from './db.js';
import { parseName, norm, UNCAT } from './categories.js';
import { parseConfigText, CONFIG_NAME, DEFAULTS_URL } from './config.js';
import { buildModel } from './tree.js';

const APP_VERSION = '1.4';   // must equal <meta name="viewer-version"> in index.html

// If index.html and the scripts ever come from different releases, a missing element must not crash startup.
const missingIds = new Set();
const stub = new Proxy(function () {}, { get: (t, k) => (k === 'then' ? undefined : k === Symbol.toPrimitive ? () => '' : stub), set: () => true, apply: () => stub });
const $ = id => { const el = document.getElementById(id); if (!el) { missingIds.add(id); return stub; } return el; };
const state = {
  metas: [],            // stored PDF records straight from the database
  files: [],            // visible drawings (see tree.js for the fields added to each)
  model: null,          // { cats, uncategorized, warnings, hidden, ... } built from files + settings
  cfg: null, cfgSource: 'built-in', cfgText: '', cfgProblems: [], cfgError: '',
  scanInfo: null,       // what the last scan found: { kind, folder, found, modified, hint }
  settings: { openMode: null, email: '' },   // openMode null = never chosen, follow the config default
  lastScanned: null,
  recents: [],          // newest first, array of paths
  navList: [],          // order used by next/previous in the viewer
  curPath: null,
  handle: null,
};

/* ------------------------------------------------------------------ small helpers */
let toastTimer;
function toast(msg, ms = 3500) {
  const t = $('toast'); t.textContent = msg; t.hidden = false;
  clearTimeout(toastTimer); if (ms) toastTimer = setTimeout(() => t.hidden = true, ms);
}
const fmtDate = ts => ts ? new Date(ts).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : '';
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const isTouch = () => matchMedia('(pointer:coarse)').matches;
const hasHandlePicker = 'showDirectoryPicker' in window;

/* ------------------------------------------------------------------ configuration (minimeg.json) */
// Priority: file found in the drawing folder > file loaded by hand in Settings > the empty starter shipped with the app.
async function loadConfig() {
  for (const [source, key] of [['folder', 'folderConfig'], ['loaded', 'loadedConfig']]) {
    const rec = await kvGet(key);
    if (!rec) continue;
    const r = parseConfigText(rec.text);
    if (r.ok) return useConfig(r, source, rec.text);
  }
  let text = '{}';
  try { text = await (await fetch(DEFAULTS_URL, { cache: 'no-cache' })).text(); } catch {}
  let r = parseConfigText(text);
  if (!r.ok) r = parseConfigText('{}');
  useConfig(r, 'built-in', text);
}

function useConfig(r, source, text) {
  state.cfg = r.config; state.cfgProblems = r.problems; state.cfgSource = source; state.cfgText = text;
}

// Re-derive everything shown on screen from the stored PDFs + the active settings.
function rebuildFiles() {
  const cfg = state.cfg;
  const all = state.metas.map(m => ({ ...m, ...parseName(m.name, cfg.revisionRe) }));
  all.sort((a, b) => a.base.localeCompare(b.base, undefined, { numeric: true }));
  state.model = buildModel(all, cfg);
  state.files = state.model.files;
}

/* ------------------------------------------------------------------ library data */
async function loadLibrary() {
  state.metas = await listMeta();
  rebuildFiles();
}

// items: [{path, file}] -> full sync (adds changed, removes missing).
// scan: what the scan saw besides PDFs: { kind, folder, cfgText, cfgModified, other[], elsewhere[] }
async function ingest(items, scan) {
  const have = new Map((await listMeta()).map(m => [m.path, m]));
  const seen = new Set();
  let done = 0, changed = 0;
  for (const it of items) {
    seen.add(it.path);
    const old = have.get(it.path);
    if (!old || old.size !== it.file.size || old.mtime !== it.file.lastModified) {
      await savePdf({ path: it.path, name: it.file.name, size: it.file.size, mtime: it.file.lastModified }, it.file);
      changed++;
    }
    if (++done % 5 === 0) toast(`Scanning… ${done} of ${items.length}`, 0);
  }
  const gone = [...have.keys()].filter(p => !seen.has(p));
  if (gone.length) await deletePdfs(gone);
  state.lastScanned = Date.now();
  await kvSet('lastScanned', state.lastScanned);

  const found = scan.cfgText !== null;
  let msg = '';
  if (found) {
    const r = parseConfigText(scan.cfgText);
    if (r.ok) { await kvSet('folderConfig', { text: scan.cfgText, at: Date.now(), modified: scan.cfgModified }); state.cfgError = ''; }
    else { state.cfgError = `The ${CONFIG_NAME} in the folder has a problem, so the previous settings are still in use. ${r.errors[0]}`; msg = ` ⚠ ${CONFIG_NAME} has an error: see Settings.`; }
  }
  state.scanInfo = { kind: scan.kind, folder: scan.folder, found, modified: scan.cfgModified || null, hint: found ? '' : missingHint(scan) };
  await kvSet('scanInfo', state.scanInfo);
  await loadConfig();
  await loadLibrary();
  state.recents = state.recents.filter(p => state.files.some(f => f.path === p));
  if (found && !msg && state.model.warnings.length) msg = ' ⚠ the settings file needs attention: see Settings.';
  if (!found) msg = ' ⚠ ' + state.scanInfo.hint;
  renderAll();
  toast(`Done: ${items.length} PDFs (${changed} new or updated, ${gone.length} removed).${msg}`, msg ? 14000 : 3500);
}

// Plain-words reason why no settings file was used from this scan.
function missingHint(scan) {
  const where = scan.folder ? `the top of "${scan.folder}"` : 'the files you picked';
  const near = (scan.other || []).find(n => /minimeg/i.test(n));
  if (near) return `Found "${near}", but the file must be named exactly ${CONFIG_NAME}. Windows can hide a ".txt" ending: in File Explorer choose View > Show > File name extensions, then rename it.`;
  if ((scan.elsewhere || []).length) return `Found ${CONFIG_NAME} inside "${scan.elsewhere[0]}". Move it to ${where}.`;
  if (scan.kind === 'files') return `${CONFIG_NAME} was not among the files you picked. Select it together with the PDFs.`;
  return `No ${CONFIG_NAME} at ${where}. Is this the folder that holds it?`;
}

async function walk(dir, prefix, out) {
  for await (const [name, h] of dir.entries()) {
    if (h.kind === 'directory') await walk(h, prefix + name + '/', out);
    else if (/\.pdf$/i.test(name)) out.items.push({ path: prefix + name, file: await h.getFile() });
    else if (name.toLowerCase() === CONFIG_NAME) {
      if (!prefix) { const f = await h.getFile(); out.cfgText = await f.text(); out.cfgModified = f.lastModified; }
      else out.elsewhere.push(prefix + name);
    } else if (!prefix) out.other.push(name);
  }
}

// Folder problems get one plain message: "Folder not connected: ...". Returns true if the scan worked.
async function folderFailed(e) {
  const why = e && e.name === 'NotAllowedError' || e && e.name === 'SecurityError' ? 'access to the folder was not allowed. Choose Connect folder and allow access.'
    : e && e.name === 'NotFoundError' ? 'the folder was moved, renamed or is not available (is OneDrive finished syncing?). Connect it again.'
    : (e && e.message) || 'unknown problem.';
  if (e && (e.name === 'NotFoundError' || e.name === 'SecurityError')) { state.handle = null; await kvDel('dirHandle'); }
  renderStatus();
  toast('Folder not connected: ' + why, 9000);
  console.error(e);
  return false;
}

async function scanHandle(handle) {
  toast('Scanning folder…', 0);
  try {
    const out = { items: [], cfgText: null, cfgModified: null, other: [], elsewhere: [], kind: 'folder', folder: handle.name };
    await walk(handle, '', out);
    await ingest(out.items, out);
    return true;
  } catch (e) { return folderFailed(e); }
}

async function pickWithHandle() {
  try {
    const h = await window.showDirectoryPicker({ mode: 'read' });
    state.handle = h; await kvSet('dirHandle', h);
    $('libDlg').close();
    await scanHandle(h);
  } catch (e) { if (e.name !== 'AbortError') folderFailed(e); }
}

async function pickFromInput(e, hasRelPath) {
  const all = [...e.target.files];
  e.target.value = '';
  const rel = f => (hasRelPath && f.webkitRelativePath) ? (f.webkitRelativePath.split('/').slice(1).join('/') || f.name) : f.name;
  const pdfs = all.filter(f => /\.pdf$/i.test(f.name));
  const isCfg = f => f.name.toLowerCase() === CONFIG_NAME;
  const cfgFile = all.find(f => isCfg(f) && rel(f).toLowerCase() === CONFIG_NAME);
  if (!pdfs.length) { toast('No PDF files found in that selection.'); return; }
  $('libDlg').close();
  const top = hasRelPath && all[0] && all[0].webkitRelativePath ? all[0].webkitRelativePath.split('/')[0] : '';
  await ingest(pdfs.map(f => ({ path: rel(f), file: f })), {
    kind: hasRelPath ? 'folder' : 'files', folder: top,
    cfgText: cfgFile ? await cfgFile.text() : null, cfgModified: cfgFile ? cfgFile.lastModified : null,
    other: all.filter(f => !/\.pdf$/i.test(f.name) && !isCfg(f) && rel(f) === f.name).map(f => f.name),
    elsewhere: all.filter(f => isCfg(f) && rel(f).toLowerCase() !== CONFIG_NAME).map(rel),
  });
}

// Folder button: rescan the remembered folder if we have one and may read it; otherwise open the chooser.
async function refresh() {
  if (state.handle) {
    try {
      let perm = await state.handle.queryPermission({ mode: 'read' });
      if (perm !== 'granted') perm = await state.handle.requestPermission({ mode: 'read' });
      if (perm === 'granted') { await scanHandle(state.handle); return; }
      toast('Folder not connected: access to the folder was not allowed.', 7000);
    } catch (e) { await folderFailed(e); }
  }
  openLibDlg();
}

function openLibDlg() {
  $('pickHandle').hidden = !hasHandlePicker;
  $('libNote').textContent = hasHandlePicker
    ? 'On this computer the first option remembers the folder; use the refresh button to rescan it.'
    : 'This browser cannot remember a folder. The PDFs are copied into the browser, so you only need to pick again when drawings change.';
  if ($('setDlg').open) $('setDlg').close();
  $('libDlg').showModal();
}

/* ------------------------------------------------------------------ rendering: header, tree, lists */
function renderStatus() {
  $('count').textContent = state.files.length ? `${state.files.length} drawings` : state.handle ? 'Folder connected, nothing scanned yet' : 'No folder connected';
  renderFolderBtn();
  const cfgBit = state.cfgSource === 'folder' ? ` · Settings file${state.cfg.updated ? ' updated ' + state.cfg.updated : ''}`
    : state.cfgSource === 'loaded' ? ' · Settings file loaded by hand' : ' · No settings file in use';
  const attention = state.cfgError || state.cfgProblems.length || (state.model && state.model.warnings.length) || (state.scanInfo && !state.scanInfo.found);
  $('scanned').textContent = (state.lastScanned ? 'Last scanned ' + fmtDate(state.lastScanned) : '') + (state.files.length ? cfgBit : '') +
    (attention && state.files.length ? ' · ⚠ see Settings' : '');
  document.title = state.cfg.libraryName || 'Drawing library';
}

// The folder button says what it will do: Connect folder (nothing connected), Sync (folder remembered), Update files (files picked by hand).
function renderFolderBtn() {
  const b = $('folderBtn'), have = state.metas.length > 0;
  const mode = state.handle ? 'sync' : have ? 'update' : 'connect';
  const label = { connect: 'Connect folder', sync: 'Sync', update: 'Update files' }[mode];
  $('folderIc').textContent = mode === 'connect' ? '+' : '\u21BB';
  $('folderLbl').textContent = label;
  b.setAttribute('aria-label', label);
  b.title = mode === 'sync' ? 'Rescan the connected folder' : mode === 'update' ? 'Pick the files again to update' : 'Choose the folder with the drawings';
  b.classList.toggle('attention', mode === 'connect');
  $('menuBtn').hidden = !have && !state.files.length;
}

const whereOf = f =>
  f.supersededBy ? `Older revision of ${f.supersededBy.base}`
  : f.places.length ? f.places[0].category + (f.places[0].sub ? ' › ' + f.places[0].sub : '') + (f.places.length > 1 ? `  +${f.places.length - 1}` : '')
  : f.parents.length ? 'In ' + f.parents[0].base + (f.parents.length > 1 ? `  +${f.parents.length - 1}` : '')
  : UNCAT;

function fileRow(f) {
  const b = document.createElement('button');
  b.type = 'button'; b.className = 'file'; b.dataset.path = f.path;
  b.innerHTML = `<span class="nm">${esc(f.base)}</span>${f.rev ? `<span class="badge">rev ${esc(f.rev)}</span>` : ''}` +
    (f.kids.length ? `<span class="badge kid">${f.kids.length} related</span>` : '') +
    `<span class="ct">${esc(whereOf(f))}</span>`;
  return b;
}

// One drawing in the tree. A drawing with children shows a small arrow to expand them; tapping its name still opens it.
function nodeEl(f, trail) {
  const wrap = document.createElement('div'); wrap.className = 'node';
  const row = document.createElement('div'); row.className = 'nrow';
  const open = f.kids.length > 0 && !trail.has(f);
  const chev = document.createElement(open ? 'button' : 'span');
  chev.className = 'chev' + (open ? '' : ' sp');
  if (open) { chev.type = 'button'; chev.dataset.toggle = '1'; chev.setAttribute('aria-expanded', 'false'); chev.setAttribute('aria-label', `Show ${f.kids.length} related drawings`); chev.textContent = '\u25B8'; }
  const b = document.createElement('button');
  b.type = 'button'; b.className = 'tf'; b.dataset.path = f.path;
  b.innerHTML = `<span>${esc(f.base)}</span>${f.rev ? `<span class="badge">rev ${esc(f.rev)}</span>` : ''}${open ? `<span class="badge kid">${f.kids.length}</span>` : ''}`;
  row.append(chev, b); wrap.append(row);
  if (open) {
    const box = document.createElement('div'); box.className = 'tl kids'; box.hidden = true;
    const next = new Set(trail).add(f);
    f.kids.forEach(k => box.append(nodeEl(k, next)));
    wrap.append(box);
  }
  return wrap;
}

function listEl(files) {
  const box = document.createElement('div'); box.className = 'tl';
  files.forEach(f => box.append(nodeEl(f, new Set())));
  return box;
}

function groupEl(name, count, inner, cls) {
  const d = document.createElement('details'); if (cls) d.className = cls;
  const sm = document.createElement('summary');
  sm.innerHTML = `${esc(name)}<span class="n">${count}</span>`;
  d.append(sm, ...inner);
  return d;
}

function renderTree() {
  const root = $('tree'); root.replaceChildren();
  const m = state.model;
  if (!m || !state.files.length) { root.innerHTML = '<div class="empty">Categories appear here once a library is loaded.</div>'; return; }
  for (const c of m.cats) {
    if (!c.count && !c.subs.length) continue;
    const inner = [];
    if (c.drawings.length) inner.push(listEl(c.drawings));
    c.subs.forEach(sb => inner.push(groupEl(sb.name, sb.count, [listEl(sb.drawings)], 'sub')));
    root.append(groupEl(c.name, c.count, inner));
  }
  if (m.uncategorized.length) root.append(groupEl(UNCAT, m.uncategorized.length, [listEl(m.uncategorized)]));
}

function matchFiles(q) {
  const terms = q.split(/\s+/).map(norm).filter(Boolean);
  if (!terms.length) return null;
  const out = [];
  for (const f of state.files) {
    const where = f.places.map(p => p.category + ' ' + p.sub).join(' ') + ' ' + f.parents.map(p => p.base).join(' ');
    const hay = norm(f.base + ' ' + where);
    if (!terms.every(t => hay.includes(t))) continue;
    let rank = 3;
    if (f.key === terms.join('')) rank = 0;
    else if (f.key.startsWith(terms[0])) rank = 1;
    else if (terms.every(t => f.key.includes(t))) rank = 2;
    out.push({ f, rank });
  }
  out.sort((a, b) => a.rank - b.rank || a.f.base.localeCompare(b.f.base, undefined, { numeric: true }));
  return out.map(x => x.f);
}

function renderList() {
  const q = $('search').value.trim();
  const hits = matchFiles(q);
  const list = hits ?? state.files;
  $('listTitle').textContent = hits ? `${list.length} match${list.length === 1 ? '' : 'es'}` : 'All drawings';
  const el = $('list'); el.replaceChildren();
  if (!state.files.length) {
    el.innerHTML = '<div class="empty">No drawings yet.<br><button type="button" class="chip" id="firstPick">Connect folder</button></div>';
    $('firstPick').onclick = openLibDlg;
  } else if (!list.length) {
    el.innerHTML = '<div class="empty">Nothing matches that search.</div>';
  } else list.forEach(f => el.appendChild(fileRow(f)));
  state.navList = list.map(f => f.path);
}

function renderRecents() {
  const items = state.recents.map(p => state.files.find(f => f.path === p)).filter(Boolean).slice(0, 12);
  $('recentsWrap').hidden = !items.length || !!$('search').value.trim();
  const box = $('recents'); box.replaceChildren();
  for (const f of items) {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'chip'; b.dataset.path = f.path;
    b.textContent = f.base + (f.rev ? ' · ' + f.rev : '');
    box.appendChild(b);
  }
}

function renderAll() { renderStatus(); renderTree(); renderList(); renderRecents(); renderSettingsInfo(); }

/* ------------------------------------------------------------------ opening drawings */
function addRecent(path) {
  state.recents = [path, ...state.recents.filter(p => p !== path)].slice(0, 20);
  kvSet('recents', state.recents); renderRecents();
}

async function openPath(path, listOverride) {
  const f = state.files.find(x => x.path === path);
  if (!f) return;
  const blob = await getBlob(path);
  if (!blob) { toast('That file is missing from the stored library. Try refresh.'); return; }
  if (listOverride) state.navList = listOverride;
  addRecent(path);
  document.body.classList.remove('menu-open');
  if (effectiveMode() === 'app') return openExternal(f, blob);
  return openInViewer(f, blob, true);
}

// "Open in default PDF app": a web page cannot launch a specific program.
// Phones with a share sheet: hand the PDF to the share sheet ("Open in...").
// Desktop: download the file; the browser's download bar opens it in the system PDF app.
async function openExternal(f, blob) {
  const file = new File([blob], f.name, { type: 'application/pdf' });
  if (isTouch() && navigator.canShare && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file], title: f.base }); return; }
    catch (e) { if (e.name === 'AbortError') return; }
  }
  const url = URL.createObjectURL(file);
  const a = document.createElement('a'); a.href = url; a.download = f.name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
  toast('Downloaded ' + f.name + '. Open it from the browser’s download list.', 6000);
}

let viewer = null;
async function getViewer() {
  if (!viewer) {
    const { Viewer } = await import('./viewer.js');
    viewer = new Viewer($('vScroll'), $('vPagesEl'), n => { $('vPage').value = n; });
  }
  return viewer;
}

let viewerOpen = false;
async function openInViewer(f, blob, push) {
  state.curPath = f.path;
  $('vTitle').textContent = f.base + (f.rev ? ' · rev ' + f.rev : '');
  $('viewer').hidden = false;
  $('vMsg').hidden = false; $('vMsg').textContent = 'Loading…';
  if (push && !viewerOpen) history.pushState({ view: 'pdf' }, '');
  viewerOpen = true;
  try {
    const v = await getViewer();
    const n = await v.load(blob);
    $('vMsg').hidden = true;
    $('vPages').textContent = n; $('vPage').max = n; $('vPage').value = 1;
  } catch (e) {
    $('vMsg').textContent = 'Could not display this PDF: ' + e.message;
  }
  updateNav();
}

function updateNav() {
  const i = state.navList.indexOf(state.curPath);
  $('vPrev').disabled = i <= 0; $('vNext').disabled = i < 0 || i >= state.navList.length - 1;
  $('vPrev').style.opacity = $('vPrev').disabled ? .35 : 1; $('vNext').style.opacity = $('vNext').disabled ? .35 : 1;
}

async function stepDoc(d) {
  const i = state.navList.indexOf(state.curPath), p = state.navList[i + d];
  if (!p) return;
  const f = state.files.find(x => x.path === p), blob = await getBlob(p);
  if (!f || !blob) return;
  addRecent(p);
  openInViewer(f, blob, false);
}

function closeViewer(fromPop) {
  if (!viewerOpen) return;
  viewerOpen = false;
  $('viewer').hidden = true;
  if (viewer) viewer.close();
  if (!fromPop) history.back();
}
window.addEventListener('popstate', () => closeViewer(true));

/* ------------------------------------------------------------------ settings dialog */
function renderSettingsInfo() {
  const c = state.cfg, m = state.model;
  const src = { folder: 'the settings file found in the drawing folder', loaded: 'a settings file loaded by hand', 'built-in': 'no settings file (empty starter)' }[state.cfgSource];
  $('cfgInfo').textContent = `Using ${src}` + (c.version ? ` (version ${c.version}` + (c.updated ? `, updated ${c.updated}` : '') + ')' : '') +
    `. ${c.categories.length} categories, ${m.placed} drawings placed, ${m.parents} parent drawings` + (m.hidden ? `, ${m.hidden} hidden` : '') + '.';
  const si = state.scanInfo;
  $('scanCheck').innerHTML = !si ? '' : si.found
    ? `✔ The last scan found ${esc(CONFIG_NAME)}${si.folder ? ` in “${esc(si.folder)}”` : ''}${si.modified ? ', saved ' + esc(fmtDate(si.modified)) : ''}.`
    : '⚠ ' + esc(si.hint);
  const msgs = [...(state.cfgError ? [state.cfgError] : []), ...state.cfgProblems, ...m.warnings];
  $('cfgProblems').innerHTML = msgs.length ? '<b>Needs attention:</b><br>' + msgs.slice(0, 25).map(esc).join('<br>') + (msgs.length > 25 ? `<br>…and ${msgs.length - 25} more` : '') : '';
  $('catTable').innerHTML = '<table><tr><th>Category</th><th>Subcategory</th><th>Drawings</th></tr>' +
    m.cats.map(k => `<tr><td>${esc(k.name)}</td><td></td><td>${k.count}</td></tr>` + k.subs.map(sb => `<tr><td></td><td>${esc(sb.name)}</td><td>${sb.count}</td></tr>`).join('')).join('') + '</table>';
  $('unmSum').textContent = `Not in any category (${m.uncategorized.length})`;
  $('unmList').innerHTML = m.uncategorized.length ? m.uncategorized.map(f => esc(f.name)).join('<br>') : 'None. Every drawing is in a category or under a parent drawing.';
  document.querySelectorAll('input[name=omode]').forEach(r => r.checked = r.value === effectiveMode());
  $('email').value = state.settings.email || '';
  $('email').placeholder = c.defaults.emailRecipient || 'name@company.com';
}

const effectiveMode = () => state.settings.openMode || state.cfg.defaults.openMode || 'browser';

async function updateStoreInfo() {
  let t = `${state.files.length} PDFs stored in this browser`;
  try { const e = await navigator.storage.estimate(); t += ` · using ${(e.usage / 1048576).toFixed(1)} MB of ${(e.quota / 1048576).toFixed(0)} MB allowed`; } catch {}
  $('storeInfo').textContent = t;
}

function setMode(m, persist = true) {
  if (persist) { state.settings.openMode = m; kvSet('settings', state.settings); }
  $('modeBrowser').classList.toggle('on', m === 'browser');
  $('modeApp').classList.toggle('on', m === 'app');
  document.querySelectorAll('input[name=omode]').forEach(r => r.checked = r.value === m);
}

/* ------------------------------------------------------------------ wiring */
function wire() {
  $('modeBrowser').onclick = () => setMode('browser');
  $('modeApp').onclick = () => setMode('app');
  $('folderBtn').onclick = refresh;
  $('settingsBtn').onclick = () => { renderSettingsInfo(); updateStoreInfo(); $('setDlg').showModal(); };
  $('menuBtn').onclick = () => document.body.classList.add('menu-open');
  $('sideClose').onclick = $('backdrop').onclick = () => document.body.classList.remove('menu-open');

  $('search').addEventListener('input', () => { renderList(); renderRecents(); });
  $('search').addEventListener('keydown', e => {
    if (e.key === 'Enter') { const p = state.navList[0]; if (p && $('search').value.trim()) { $('search').blur(); openPath(p); } }
    if (e.key === 'Escape') { $('search').value = ''; renderList(); renderRecents(); }
  });

  // file clicks anywhere (list, recents, tree)
  document.addEventListener('click', e => {
    const tg = e.target.closest('[data-toggle]');
    if (tg) {                                    // expand / collapse a parent drawing's children
      const kids = tg.closest('.node').querySelector(':scope > .kids');
      const show = kids.hidden; kids.hidden = !show; tg.setAttribute('aria-expanded', String(show));
      return;
    }
    const b = e.target.closest('[data-path]');
    if (!b || !b.dataset.path || b.closest('#viewer')) return;
    const box = b.closest('#tree') ? b.closest('.tl') : null;
    const siblings = box ? [...box.querySelectorAll(':scope > .node > .nrow > .tf')].map(x => x.dataset.path) : null;
    openPath(b.dataset.path, siblings && siblings.length > 1 ? siblings : undefined);
  });

  // library dialog
  $('pickHandle').onclick = pickWithHandle;
  $('pickDir').onchange = e => pickFromInput(e, true);
  $('pickFiles').onchange = e => pickFromInput(e, false);
  $('libOpen').onclick = openLibDlg;
  $('libClear').onclick = async () => {
    if (!confirm('Remove the stored copy of all drawings from this browser?')) return;
    await clearLibrary(); await kvDel('dirHandle'); await kvDel('lastScanned'); await kvDel('scanInfo'); state.scanInfo = null;
    state.handle = null; state.lastScanned = null; state.recents = []; await kvSet('recents', []);
    await loadLibrary(); renderAll(); updateStoreInfo();
  };

  // settings
  document.querySelectorAll('input[name=omode]').forEach(r => r.onchange = () => setMode(r.value));
  $('email').onchange = () => { state.settings.email = $('email').value.trim(); kvSet('settings', state.settings); };
  $('cfgFile').onchange = async e => {
    const f = e.target.files[0]; e.target.value = '';
    if (!f) return;
    const text = await f.text(), r = parseConfigText(text);
    if (!r.ok) { toast('That file was not loaded. ' + r.errors[0], 9000); return; }
    await kvSet('loadedConfig', { text, at: Date.now() });
    await loadConfig(); rebuildFiles(); renderAll();
    toast(state.cfgSource === 'folder' ? 'Loaded, but the settings file found in the drawing folder takes priority over it.' : 'Settings file loaded.', 6000);
  };
  $('cfgReset').onclick = async () => {
    await kvDel('loadedConfig'); await kvDel('folderConfig'); await kvDel('scanInfo'); state.scanInfo = null; state.cfgError = '';
    await loadConfig(); rebuildFiles(); renderAll(); toast('Stored settings cleared. They are read again from the folder at the next scan.');
  };
  $('cfgDl').onclick = () => {
    const url = URL.createObjectURL(new Blob([state.cfgText], { type: 'application/json' }));
    const a = document.createElement('a'); a.href = url; a.download = CONFIG_NAME; a.click();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  };

  // viewer
  $('vBack').onclick = () => closeViewer(false);
  $('vPrev').onclick = () => stepDoc(-1);
  $('vNext').onclick = () => stepDoc(1);
  $('vIn').onclick = () => viewer && viewer.zoomBy(1.25);
  $('vOut').onclick = () => viewer && viewer.zoomBy(0.8);
  $('vFit').onclick = () => viewer && viewer.fit();
  $('vPage').onchange = () => viewer && viewer.goTo(parseInt($('vPage').value, 10) || 1);
  document.addEventListener('keydown', e => {
    if (!viewerOpen || e.target.tagName === 'INPUT') return;
    if (e.key === 'Escape') closeViewer(false);
    else if (e.key === '+' || e.key === '=') viewer && viewer.zoomBy(1.25);
    else if (e.key === '-') viewer && viewer.zoomBy(0.8);
    else if (e.key === '0') viewer && viewer.fit();
    else if (e.key === 'ArrowRight' && e.altKey) stepDoc(1);
    else if (e.key === 'ArrowLeft' && e.altKey) stepDoc(-1);
  });
}

/* ------------------------------------------------------------------ start */
function showFatal(err, hint) {
  const banner = document.createElement('div');
  banner.className = 'fatal';
  const folderish = err && ['NotFoundError', 'NotAllowedError', 'SecurityError'].includes(err.name);
  banner.innerHTML = `<b>${folderish ? 'Folder not connected' : 'The viewer did not start properly'}</b><br>` +
    esc(hint || (folderish ? 'Choose Connect folder and allow access.' : 'An old copy of the page may be stored in this browser. Press Reload. If it keeps happening, clear this site’s stored data in the browser settings.')) +
    ` <button type="button" id="fatalReload">Reload</button>` +
    (err ? `<details><summary>Technical detail</summary>${esc(err.name ? err.name + ': ' : '')}${esc(err.message || String(err))}</details>` : '');
  document.body.prepend(banner);
  const r = banner.querySelector('#fatalReload'); if (r) r.onclick = () => location.reload();
}

async function init() {
  // Page and scripts from different releases? Reload once to pick up the new files; if that fails, say so plainly.
  const pageVersion = (document.querySelector('meta[name="viewer-version"]') || {}).content;
  if (pageVersion !== APP_VERSION) {
    let tried = false; try { tried = sessionStorage.getItem('viewerReloaded') === APP_VERSION; sessionStorage.setItem('viewerReloaded', APP_VERSION); } catch {}
    if (!tried) { location.reload(); return; }
    showFatal(null, `The page files are out of date (page ${pageVersion || 'unknown'}, scripts ${APP_VERSION}). Clear this site’s stored data in the browser settings, then Reload.`);
    return;
  }
  wire();
  if (missingIds.size) { showFatal(null, 'Part of the page did not load (' + [...missingIds].join(', ') + '). Clear this site’s stored data in the browser settings, then Reload.'); return; }
  state.settings = { ...state.settings, ...(await kvGet('settings') || {}) };
  state.recents = (await kvGet('recents')) || [];
  state.lastScanned = (await kvGet('lastScanned')) || null;
  state.handle = (await kvGet('dirHandle')) || null;
  state.scanInfo = (await kvGet('scanInfo')) || null;
  await loadConfig();
  await loadLibrary();
  setMode(effectiveMode(), false);
  renderAll();
  if (!state.files.length) openLibDlg();
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
}
init().catch(err => { console.error(err); showFatal(err); });
