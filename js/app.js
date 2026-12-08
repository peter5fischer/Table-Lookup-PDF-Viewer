// Drawing library viewer - main app logic.
import { kvGet, kvSet, kvDel, listMeta, getBlob, savePdf, deletePdfs, clearLibrary } from './db.js';
import { parseName, norm, classify, buildTree, matchesTokens, UNCAT } from './categories.js';
import { parseConfigText, CONFIG_NAME } from './config.js';
import { Lookup } from './lookup.js';

const APP_VERSION = '1.3';   // must equal <meta name="viewer-version"> in index.html

// If index.html and the scripts ever come from different releases, a missing element must not crash startup.
const missingIds = new Set();
const stub = new Proxy(function () {}, { get: (t, k) => (k === 'then' ? undefined : k === Symbol.toPrimitive ? () => '' : stub), set: () => true, apply: () => stub });
const $ = id => { const el = document.getElementById(id); if (!el) { missingIds.add(id); return stub; } return el; };
const state = {
  metas: [],            // stored PDF records straight from the database
  files: [],            // visible drawings: [{path,name,size,mtime,base,rev,tokens,key,category,sub}]
  ignored: 0,
  cfg: null, cfgSource: 'built-in', cfgText: '', cfgProblems: [], cfgError: '',
  lookup: null,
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
// Priority: file found in the PDF folder > file loaded by hand in Settings > the copy shipped with the app.
async function loadConfig() {
  for (const [source, key] of [['folder', 'folderConfig'], ['loaded', 'loadedConfig']]) {
    const rec = await kvGet(key);
    if (!rec) continue;
    const r = parseConfigText(rec.text);
    if (r.ok) return useConfig(r, source, rec.text);
  }
  let text = '{}';
  try { text = await (await fetch('minimeg.json', { cache: 'no-cache' })).text(); } catch {}
  let r = parseConfigText(text);
  if (!r.ok) r = parseConfigText('{}');
  useConfig(r, 'built-in', text);
}

function useConfig(r, source, text) {
  state.cfg = r.config; state.cfgProblems = r.problems; state.cfgSource = source; state.cfgText = text;
}

// Re-derive everything shown on screen from the stored PDFs + the active configuration.
function rebuildFiles() {
  const cfg = state.cfg;
  const all = state.metas.map(m => ({ ...m, ...parseName(m.name, cfg.revisionRe) }));
  state.files = all.filter(f => !cfg.ignore.some(ig => ig.exactKey ? f.key === ig.exactKey : matchesTokens(ig.tokens, f.tokens)));
  state.ignored = all.length - state.files.length;
  state.files.sort((a, b) => a.base.localeCompare(b.base, undefined, { numeric: true }));
  for (const f of state.files) {
    const ov = cfg.overrides.get(f.key);
    const r = ov ? null : classify(f.tokens, cfg.rules);
    f.category = ov ? ov.category : r ? r.category : UNCAT;
    f.sub = ov ? ov.sub : r ? r.sub : '';
  }
  state.lookup = new Lookup(state.files, cfg);
}

/* ------------------------------------------------------------------ library data */
async function loadLibrary() {
  state.metas = await listMeta();
  rebuildFiles();
}

// items: [{path, file}] -> full sync (adds changed, removes missing). cfgText: contents of minimeg.json if one was found.
async function ingest(items, cfgText = null) {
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
  let cfgMsg = '';
  if (cfgText !== null) {
    const r = parseConfigText(cfgText);
    if (r.ok) { await kvSet('folderConfig', { text: cfgText, at: Date.now() }); state.cfgError = ''; }
    else { state.cfgError = `The ${CONFIG_NAME} in the folder has a problem, so the previous settings are still in use. ${r.errors[0]}`; cfgMsg = ' ⚠ ' + CONFIG_NAME + ' has an error: see Settings.'; }
  }
  await loadConfig();
  await loadLibrary();
  state.recents = state.recents.filter(p => state.files.some(f => f.path === p));
  renderAll();
  toast(`Done: ${items.length} PDFs (${changed} new or updated, ${gone.length} removed)${cfgMsg}`, cfgMsg ? 9000 : 3500);
}

async function walk(dir, prefix, out) {
  for await (const [name, h] of dir.entries()) {
    if (h.kind === 'directory') await walk(h, prefix + name + '/', out);
    else if (/\.pdf$/i.test(name)) out.items.push({ path: prefix + name, file: await h.getFile() });
    else if (!prefix && name.toLowerCase() === CONFIG_NAME) out.cfgText = await (await h.getFile()).text();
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
    const out = { items: [], cfgText: null }; await walk(handle, '', out);
    await ingest(out.items, out.cfgText);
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
  const cfgFile = all.find(f => f.name.toLowerCase() === CONFIG_NAME && rel(f).toLowerCase() === CONFIG_NAME);
  if (!pdfs.length) { toast('No PDF files found in that selection.'); return; }
  $('libDlg').close();
  await ingest(pdfs.map(f => ({ path: rel(f), file: f })), cfgFile ? await cfgFile.text() : null);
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
    : state.cfgSource === 'loaded' ? ' · Using a settings file loaded by hand' : ' · Built-in settings';
  $('scanned').textContent = (state.lastScanned ? 'Last scanned ' + fmtDate(state.lastScanned) : '') + (state.files.length ? cfgBit : '') +
    (state.cfgError ? ' · ⚠ settings file error' : '');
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

function fileRow(f, withCat = true) {
  const b = document.createElement('button');
  b.type = 'button'; b.className = 'file'; b.dataset.path = f.path;
  b.innerHTML = `<span class="nm">${esc(f.base)}</span>${f.rev ? `<span class="badge">rev ${esc(f.rev)}</span>` : ''}` +
    (withCat ? `<span class="ct">${esc(f.category)}${f.sub ? ' › ' + esc(f.sub) : ''}</span>` : '');
  return b;
}

function renderTree() {
  const tree = buildTree(state.files, state.cfg);
  const root = $('tree'); root.replaceChildren();
  if (!tree.length) { root.innerHTML = '<div class="empty">Categories appear here once a library is loaded.</div>'; return; }
  const leaf = f => `<button type="button" class="tf" data-path="${esc(f.path)}"><span>${esc(f.base)}</span>${f.rev ? `<span class="badge">rev ${esc(f.rev)}</span>` : ''}</button>`;
  root.innerHTML = tree.map(c => `
    <details><summary>${esc(c.name)}<span class="n">${c.count}</span></summary>
      ${c.subs.map(s => `<details><summary>${esc(s.name)}<span class="n">${s.files.length}</span></summary>${s.files.map(leaf).join('')}</details>`).join('')}
      ${c.files.map(leaf).join('')}
    </details>`).join('');
}

function matchFiles(q) {
  const terms = q.split(/\s+/).map(norm).filter(Boolean);
  if (!terms.length) return null;
  const out = [];
  for (const f of state.files) {
    const hay = norm(f.base + ' ' + f.category + ' ' + f.sub);
    if (!terms.every(t => hay.includes(t))) continue;
    let rank = 3;                                                   // matched only through its category
    if (f.key === terms.join('')) rank = 0;                         // exactly this number
    else if (f.key.startsWith(terms[0])) rank = 1;                  // number starts with the text
    else if (terms.every(t => f.key.includes(t))) rank = 2;         // text is somewhere in the number
    out.push({ f, rank });
  }
  out.sort((a, b) => a.rank - b.rank || a.f.base.localeCompare(b.f.base, undefined, { numeric: true }));
  const list = out.map(x => x.f);
  // also offer drawings the settings file knows by another name (aliases, variant endings, normalize fixes)
  const extra = [...state.lookup.resolve(q).files];
  for (const a of state.cfg.aliases.values()) {
    if (terms.every(t => norm(a.alias).includes(t))) extra.push(...state.lookup.resolve(a.alias).files);
  }
  extra.forEach(f => { if (!list.includes(f)) list.push(f); });
  return list;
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
  const c = state.cfg;
  const src = { folder: 'the settings file found in the PDF folder', loaded: 'a settings file loaded by hand', 'built-in': 'the built-in sample settings' }[state.cfgSource];
  $('cfgInfo').textContent = `Using ${src}` + (c.version ? ` (version ${c.version}` + (c.updated ? `, updated ${c.updated}` : '') + ')' : '') +
    `. ${c.rules.length} category rules, ${c.aliases.size} aliases, ${c.overrides.size} exceptions, ${c.ignore.length} hide rules` +
    (state.ignored ? ` (${state.ignored} files hidden)` : '') + '.';
  const msgs = [...(state.cfgError ? [state.cfgError] : []), ...state.cfgProblems];
  $('cfgProblems').innerHTML = msgs.length ? '<b>Needs attention:</b><br>' + msgs.map(esc).join('<br>') : '';
  $('catTable').innerHTML = '<table><tr><th>Pattern</th><th>Category</th><th>Subcategory</th></tr>' +
    c.rules.map(r => `<tr><td>${esc(r.pattern)}</td><td>${esc(r.category)}</td><td>${esc(r.sub)}</td></tr>`).join('') + '</table>';
  const unm = state.files.filter(f => f.category === UNCAT);
  $('unmSum').textContent = `Unmatched files (${unm.length})`;
  $('unmList').innerHTML = unm.length ? unm.map(f => esc(f.name)).join('<br>') : 'None. Every file matched a category rule.';
  document.querySelectorAll('input[name=omode]').forEach(r => r.checked = r.value === effectiveMode());
  $('email').value = state.settings.email || '';
  $('email').placeholder = c.defaults.emailRecipient || 'name@company.com';
  renderTest();
}

const effectiveMode = () => state.settings.openMode || state.cfg.defaults.openMode || 'browser';

function renderTest() {
  const q = $('testIn').value.trim(), out = $('testOut');
  if (!q) { out.textContent = 'Type a part number from a BOM or QR code to see which drawing it opens.'; return; }
  const r = state.lookup.resolve(q), show = f => `${f.base}${f.rev ? ' rev ' + f.rev : ''}`;
  const label = { exact: 'Exact match', variant: 'Matched after dropping a variant ending', alias: 'Matched through an alias', ambiguous: 'Several possible drawings, no automatic link', none: 'No drawing found' }[r.status];
  out.innerHTML = `<b>${label}</b>` +
    (r.status === 'ambiguous' ? '<br>' + r.files.map(f => esc(show(f))).join('<br>')
      : r.best ? `<br>Opens: ${esc(show(r.best))}` + (r.older.length ? `<br>Older: ${r.older.map(f => esc(show(f))).join(', ')}` : '') : '') +
    (r.note ? `<br>${esc(r.note)}` : '');
}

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
    const b = e.target.closest('[data-path]');
    if (!b || !b.dataset.path || b.closest('#viewer')) return;
    const inTree = b.closest('#tree');
    const siblings = inTree ? [...b.closest('details').querySelectorAll('.tf')].map(x => x.dataset.path) : null;
    openPath(b.dataset.path, siblings && siblings.length > 1 ? siblings : undefined);
  });

  // library dialog
  $('pickHandle').onclick = pickWithHandle;
  $('pickDir').onchange = e => pickFromInput(e, true);
  $('pickFiles').onchange = e => pickFromInput(e, false);
  $('libOpen').onclick = openLibDlg;
  $('libClear').onclick = async () => {
    if (!confirm('Remove the stored copy of all drawings from this browser?')) return;
    await clearLibrary(); await kvDel('dirHandle'); await kvDel('lastScanned');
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
    toast(state.cfgSource === 'folder' ? 'Loaded, but the settings file in the PDF folder takes priority over it.' : 'Settings file loaded.', 6000);
  };
  $('cfgReset').onclick = async () => {
    await kvDel('loadedConfig'); await kvDel('folderConfig'); state.cfgError = '';
    await loadConfig(); rebuildFiles(); renderAll(); toast('Stored settings cleared. Using the built-in sample until the next scan.');
  };
  $('cfgDl').onclick = () => {
    const url = URL.createObjectURL(new Blob([state.cfgText], { type: 'application/json' }));
    const a = document.createElement('a'); a.href = url; a.download = CONFIG_NAME; a.click();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  };
  $('testIn').addEventListener('input', renderTest);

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
