'use strict';

/* ------------------------------------------------------------------ */
/* 元素与状态                                                          */
/* ------------------------------------------------------------------ */

const els = {
  app: document.getElementById('app'),
  sidebar: document.getElementById('sidebar'),
  addVaultBtn: document.getElementById('addVaultBtn'),
  vaultToggle: document.getElementById('vaultToggle'),
  vaultName: document.getElementById('vaultName'),
  vaultPath: document.getElementById('vaultPath'),
  vaultMenu: document.getElementById('vaultMenu'),
  searchInput: document.getElementById('searchInput'),
  listLabel: document.getElementById('listLabel'),
  listCount: document.getElementById('listCount'),
  noteList: document.getElementById('noteList'),
  scanInfo: document.getElementById('scanInfo'),
  sidebarRefreshBtn: document.getElementById('sidebarRefreshBtn'),
  crumbs: document.getElementById('crumbs'),
  revealBtn: document.getElementById('revealBtn'),
  openTabBtn: document.getElementById('openTabBtn'),
  viewer: document.getElementById('viewer'),
  noteFrame: document.getElementById('noteFrame'),
  pdfReader: document.getElementById('pdfReader'),
  pdfStage: document.getElementById('pdfStage'),
  pdfPages: document.getElementById('pdfPages'),
  pdfLoading: document.getElementById('pdfLoading'),
  pdfPrev: document.getElementById('pdfPrev'),
  pdfNext: document.getElementById('pdfNext'),
  pdfPageNum: document.getElementById('pdfPageNum'),
  pdfPageCount: document.getElementById('pdfPageCount'),
  pdfZoomOut: document.getElementById('pdfZoomOut'),
  pdfZoomIn: document.getElementById('pdfZoomIn'),
  pdfZoomLabel: document.getElementById('pdfZoomLabel'),
  pdfFit: document.getElementById('pdfFit'),
  pdfDownload: document.getElementById('pdfDownload'),
  empty: document.getElementById('emptyState'),
  toast: document.getElementById('toast'),
  scrim: document.getElementById('scrim'),
  menuBtn: document.getElementById('menuBtn'),
  folderModal: document.getElementById('folderModal'),
  folderForm: document.getElementById('folderForm'),
  folderPathInput: document.getElementById('folderPathInput'),
  folderUp: document.getElementById('folderUp'),
  browsePath: document.getElementById('browsePath'),
  dirCount: document.getElementById('dirCount'),
  dirList: document.getElementById('dirList'),
  folderNote: document.getElementById('folderNote'),
  folderAddBtn: document.getElementById('folderAddBtn'),
  folderError: document.getElementById('folderError'),
  quickJumps: document.getElementById('quickJumps'),
};

const state = {
  vaults: [],
  vaultId: null,
  files: [],
  activePath: null,
  openDirs: new Set(),
  query: '',
  truncated: false,
  scannedAt: null,
  demoAvailable: false,
  progress: {},
};

const collator = new Intl.Collator('zh-Hans-CN', { numeric: true, sensitivity: 'base' });
let loadSeq = 0;
let browseSeq = 0;
let toastTimer = null;
let frameTimer = null;
const folderState = { path: null, data: null, busy: false, returnFocus: null };
const pdfState = {
  doc: null,
  key: null,
  page: 1,
  pages: 0,
  zoom: 1,
  token: 0,
  version: 0,
  base: null,
  pageWidth: 0,
  pageEls: [],
  offsets: [],
  rendered: new Set(),
  queue: [],
  queued: new Set(),
  queueRunning: false,
  queueSession: 0,
  observer: null,
  scrollRaf: 0,
  loadingTask: null,
};
let pdfjsPromise = null;
let pdfResizeTimer = null;
const progressState = {
  timer: null,
  userActive: false,
  restoring: false,
  pendingHtmlRestore: null,
  htmlBoundPath: null,
};

/* ------------------------------------------------------------------ */
/* 小工具                                                              */
/* ------------------------------------------------------------------ */

const esc = (value) =>
  String(value ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));

const noteLabel = (name) => String(name).replace(/\.(html?|pdf)$/i, '');
const encodePath = (relPath) => relPath.split('/').map(encodeURIComponent).join('/');

const store = {
  get(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw == null ? fallback : JSON.parse(raw);
    } catch {
      return fallback;
    }
  },
  set(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch {
      /* 忽略隐私模式下的写入失败 */
    }
  },
};

async function api(url, { method = 'GET', body } = {}) {
  const res = await fetch(url, {
    method,
    cache: 'no-store',
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  let data = null;
  try {
    data = await res.json();
  } catch {
    /* 非 JSON 响应 */
  }
  if (!res.ok) {
    const err = new Error((data && data.error) || `请求失败（${res.status}）`);
    err.status = res.status;
    throw err;
  }
  return data;
}

function toast(message, kind = 'info', duration = 3200) {
  els.toast.textContent = message;
  els.toast.className = `toast show${kind === 'error' ? ' error' : ''}`;
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    els.toast.classList.remove('show');
  }, duration);
}

function activeVault() {
  return state.vaults.find((vault) => vault.id === state.vaultId) || null;
}

function activeFile() {
  return state.files.find((file) => file.path === state.activePath) || null;
}

function progressRecord(filePath) {
  return state.progress[filePath] || null;
}

function resetProgressTracking() {
  window.clearTimeout(progressState.timer);
  progressState.timer = null;
  progressState.userActive = false;
  progressState.restoring = false;
  progressState.pendingHtmlRestore = null;
  progressState.htmlBoundPath = null;
}

function markProgressActive() {
  if (activeFile()) progressState.userActive = true;
}

let progressQueue = Promise.resolve();

function sendProgress(payload, keepalive = false) {
  const send = () =>
    fetch('/api/progress', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      keepalive,
    }).catch(() => null);

  // 页面卸载时的 keepalive 请求直接发，其余请求串行，保证「切笔记前的保存」先于「打开新笔记」到达。
  if (keepalive) return send();
  progressQueue = progressQueue.then(send, send);
  return progressQueue;
}

function pdfPosition() {
  if (!pdfState.doc || !pdfState.pageEls.length) return null;
  const page = Math.min(Math.max(1, pdfState.page), pdfState.pages);
  const item = pdfState.pageEls[page - 1];
  if (!item) return null;
  const height = item.el.offsetHeight || 1;
  const offsetRatio = Math.max(0, Math.min(1, (els.pdfStage.scrollTop - item.el.offsetTop) / height));
  return { page, offsetRatio };
}

function computeCurrentProgress() {
  const file = activeFile();
  if (!file) return null;

  if (file.kind === 'pdf') {
    const position = pdfPosition();
    return position ? { kind: 'pdf', ...position } : null;
  }

  try {
    const frame = els.noteFrame;
    const win = frame.contentWindow;
    const doc = frame.contentDocument;
    if (!win || !doc) return null;
    const expected = new URL(frameUrl(state.vaultId, file.path), location.origin).href;
    if (!win.location.href.startsWith(expected)) return null;
    const root = doc.scrollingElement || doc.documentElement;
    if (!root) return null;
    const max = Math.max(0, root.scrollHeight - win.innerHeight);
    const top = win.scrollY || root.scrollTop || 0;
    return { kind: 'html', scrollRatio: max > 0 ? Math.max(0, Math.min(1, top / max)) : 0 };
  } catch {
    return null;
  }
}

function scheduleProgressSave() {
  if (!progressState.userActive || progressState.restoring) return;
  window.clearTimeout(progressState.timer);
  progressState.timer = window.setTimeout(() => {
    progressState.timer = null;
    flushProgress();
  }, 1000);
}

/** 立即保存当前笔记的进度。返回 fetch promise 或 null。 */
function flushProgress({ keepalive = false } = {}) {
  window.clearTimeout(progressState.timer);
  progressState.timer = null;
  if (!progressState.userActive) return null;
  const file = activeFile();
  if (!file) return null;
  const position = computeCurrentProgress();
  if (!position) return null;

  const updatedAt = Date.now();
  state.progress[file.path] = { ...(state.progress[file.path] || {}), ...position, updatedAt };
  return sendProgress({ vaultId: state.vaultId, path: file.path, ...position, updatedAt }, keepalive);
}

function markProgressVisit(file) {
  if (!file) return;
  sendProgress({ vaultId: state.vaultId, path: file.path, kind: file.kind, visit: true });
}

function applyHtmlScrollRatio(win, doc, ratio) {
  try {
    const root = doc.scrollingElement || doc.documentElement;
    if (!root) return;
    const max = Math.max(0, root.scrollHeight - win.innerHeight);
    if (max <= 0) return;
    const top = Math.round(max * Math.max(0, Math.min(1, Number(ratio) || 0)));
    const previous = root.style.scrollBehavior;
    root.style.scrollBehavior = 'auto';
    win.scrollTo(0, top);
    if (previous) root.style.scrollBehavior = previous;
    else root.style.removeProperty('scroll-behavior');
  } catch {
    /* 忽略无法访问的页面 */
  }
}

function bindHtmlProgress(win, doc) {
  try {
    const activate = () => {
      progressState.userActive = true;
    };
    for (const type of ['pointerdown', 'wheel', 'touchstart', 'keydown']) {
      doc.addEventListener(type, activate, { passive: true });
    }
    win.addEventListener(
      'scroll',
      () => {
        if (!progressState.userActive || progressState.restoring) return;
        scheduleProgressSave();
      },
      { passive: true },
    );
  } catch {
    /* 忽略 */
  }
}

function handleHtmlFrameLoad() {
  window.clearTimeout(frameTimer);
  els.viewer.classList.remove('is-loading');

  const file = activeFile();
  if (!file || file.kind !== 'html') return;

  let win;
  let doc;
  try {
    win = els.noteFrame.contentWindow;
    doc = els.noteFrame.contentDocument;
  } catch {
    return;
  }
  if (!win || !doc) return;

  const expected = new URL(frameUrl(state.vaultId, file.path), location.origin).href;
  if (!win.location.href.startsWith(expected)) return;

  if (progressState.htmlBoundPath !== file.path) {
    progressState.htmlBoundPath = file.path;
    bindHtmlProgress(win, doc);
  }

  const saved = progressState.pendingHtmlRestore;
  progressState.pendingHtmlRestore = null;
  if (!saved || saved.kind !== 'html' || !(Number(saved.scrollRatio) > 0)) return;

  progressState.restoring = true;
  requestAnimationFrame(() => {
    if (state.activePath !== file.path) {
      progressState.restoring = false;
      return;
    }
    applyHtmlScrollRatio(win, doc, saved.scrollRatio);
    progressState.restoring = false;
    window.setTimeout(() => {
      if (state.activePath !== file.path || progressState.userActive) return;
      applyHtmlScrollRatio(win, doc, saved.scrollRatio);
    }, 450);
  });
}

function formatUpdated(timestamp) {
  if (!timestamp) return '';
  const diff = Date.now() - timestamp;
  if (diff < 60_000) return '刚刚更新';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前更新`;
  return `${new Date(timestamp).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })} 更新`;
}

function setListLoading() {
  els.listLabel.textContent = '全部笔记';
  els.listCount.textContent = '';
  els.noteList.innerHTML = '<p class="list-empty">正在读取笔记…</p>';
  els.scanInfo.textContent = '正在扫描文件夹…';
}

/* ------------------------------------------------------------------ */
/* 路由                                                                */
/* ------------------------------------------------------------------ */

function parseHash() {
  const raw = location.hash.replace(/^#\/?/, '');
  if (!raw) return null;
  const parts = raw.split('/');
  if (parts[0] !== 'v' || !parts[1]) return null;
  try {
    const vaultId = decodeURIComponent(parts[1]);
    const path = parts.length > 2 ? parts.slice(2).map(decodeURIComponent).join('/') : null;
    return { vaultId, path: path || null };
  } catch {
    return null;
  }
}

function setRoute(vaultId, relPath, push) {
  const hash = relPath
    ? `#/v/${encodeURIComponent(vaultId)}/${encodePath(relPath)}`
    : `#/v/${encodeURIComponent(vaultId)}`;
  if (location.hash === hash) return;
  if (push) history.pushState({ vaultId, relPath }, '', hash);
  else history.replaceState({ vaultId, relPath }, '', hash);
}

function clearRoute() {
  history.replaceState(null, '', location.pathname + location.search);
}

/* ------------------------------------------------------------------ */
/* 顶栏 / 侧边栏外壳                                                   */
/* ------------------------------------------------------------------ */

function renderVaultSwitch() {
  const vault = activeVault();
  if (vault) {
    els.vaultName.textContent = vault.name;
    els.vaultPath.textContent = vault.exists === false ? '路径已失效' : vault.path;
    els.vaultName.title = vault.name;
    els.vaultPath.title = vault.path;
  } else {
    els.vaultName.textContent = '未添加知识库';
    els.vaultPath.textContent = '选择一个本地文件夹';
    els.vaultName.title = '';
    els.vaultPath.title = '';
  }
}

function renderVaultMenu() {
  const items = state.vaults
    .map((vault) => {
      const count = Number.isFinite(vault.noteCount) ? `<span class="count">${vault.noteCount}</span>` : '';
      return `
        <div class="vault-item${vault.id === state.vaultId ? ' active' : ''}">
          <button class="vault-pick" type="button" data-pick="${esc(vault.id)}">
            <strong>${esc(vault.name)}${count}</strong>
            <small title="${esc(vault.path)}">${esc(vault.path)}</small>
          </button>
          <span class="vault-tools">
            <button type="button" data-action="rename" data-id="${esc(vault.id)}" title="重命名" aria-label="重命名">
              <svg class="i"><use href="#i-pencil"/></svg>
            </button>
            <button type="button" data-action="remove" data-id="${esc(vault.id)}" title="移除" aria-label="移除">
              <svg class="i"><use href="#i-trash"/></svg>
            </button>
          </span>
        </div>`;
    })
    .join('');

  const heading = state.vaults.length
    ? '<div class="vault-menu-label">知识库</div>'
    : '<div class="vault-menu-label">还没有知识库</div>';

  els.vaultMenu.innerHTML = `
    ${heading}
    ${items}
    <div class="vault-menu-foot">
      <button class="menu-action" type="button" data-action="pick-folder">
        <svg class="i"><use href="#i-plus"/></svg>添加文件夹…
      </button>
      ${
        state.demoAvailable
          ? `<button class="menu-action muted" type="button" data-action="demo">
               <svg class="i"><use href="#i-spark"/></svg>试用示例知识库
             </button>`
          : ''
      }
    </div>`;
}

function openVaultMenu() {
  renderVaultMenu();
  els.vaultMenu.hidden = false;
  els.vaultToggle.setAttribute('aria-expanded', 'true');
}

function closeVaultMenu() {
  els.vaultMenu.hidden = true;
  els.vaultToggle.setAttribute('aria-expanded', 'false');
}

function isMobileLayout() {
  return window.matchMedia('(max-width: 860px)').matches;
}

function updateSidebarToggle() {
  const mobile = isMobileLayout();
  const collapsed = els.app.classList.contains('sidebar-collapsed');
  const open = els.app.classList.contains('sidebar-open');
  const label = mobile ? (open ? '关闭侧边栏' : '打开侧边栏') : collapsed ? '展开侧边栏' : '收起侧边栏';
  els.menuBtn.title = label;
  els.menuBtn.setAttribute('aria-label', label);
  els.menuBtn.setAttribute('aria-expanded', String(mobile ? open : !collapsed));
}

function openSidebar() {
  els.app.classList.add('sidebar-open');
  els.scrim.hidden = false;
  updateSidebarToggle();
}

function closeSidebar() {
  els.app.classList.remove('sidebar-open');
  els.scrim.hidden = true;
  updateSidebarToggle();
}

function setSidebarCollapsed(collapsed) {
  if (collapsed && document.activeElement instanceof HTMLElement && els.sidebar.contains(document.activeElement)) {
    document.activeElement.blur();
  }
  els.app.classList.toggle('sidebar-collapsed', collapsed);
  store.set('htmlvault:sidebarCollapsed', collapsed);
  updateSidebarToggle();
}

function toggleSidebar() {
  if (isMobileLayout()) {
    if (els.app.classList.contains('sidebar-open')) closeSidebar();
    else openSidebar();
    return;
  }
  closeVaultMenu();
  setSidebarCollapsed(!els.app.classList.contains('sidebar-collapsed'));
}

function renderActions() {
  const file = activeFile();
  const vault = activeVault();
  els.openTabBtn.disabled = !file || !vault;
  els.revealBtn.disabled = !vault || vault.exists === false;
  els.sidebarRefreshBtn.disabled = !vault;
}

function renderCrumbs() {
  const vault = activeVault();
  const file = activeFile();
  if (!vault) {
    els.crumbs.innerHTML = '<span class="crumb">HTML Vault</span>';
    return;
  }
  if (!file) {
    els.crumbs.innerHTML = `<span class="crumb">${esc(vault.name)}</span>`;
    return;
  }
  const segments = file.path.split('/');
  const dirs = segments.slice(0, -1);
  const crumbs = [`<span class="crumb">${esc(vault.name)}</span>`];
  for (const dir of dirs) {
    crumbs.push('<span class="crumb-sep">/</span>', `<span class="crumb">${esc(dir)}</span>`);
  }
  crumbs.push('<span class="crumb-sep">/</span>', `<span class="crumb crumb-file">${esc(noteLabel(file.name))}</span>`);
  if (file.kind === 'pdf') crumbs.push('<span class="crumb-kind">PDF</span>');
  els.crumbs.innerHTML = crumbs.join('');
}

function renderScanInfo() {
  const vault = activeVault();
  if (!vault) {
    els.scanInfo.textContent = '尚未添加知识库';
    return;
  }
  if (vault.exists === false) {
    els.scanInfo.textContent = '文件夹不存在';
    return;
  }
  if (state.query) {
    els.scanInfo.textContent = `${state.files.length} 篇笔记`;
    return;
  }
  const total = state.files.length + (state.truncated ? '+' : '');
  const when = formatUpdated(state.scannedAt);
  els.scanInfo.textContent = `${total} 篇笔记${when ? ` · ${when}` : ''}`;
}

/* ------------------------------------------------------------------ */
/* 笔记列表                                                            */
/* ------------------------------------------------------------------ */

function buildTree(files) {
  const root = { dirs: new Map(), files: [] };
  for (const file of files) {
    const segments = file.path.split('/');
    segments.pop();
    let node = root;
    for (const segment of segments) {
      let child = node.dirs.get(segment);
      if (!child) {
        child = { name: segment, dirs: new Map(), files: [] };
        node.dirs.set(segment, child);
      }
      node = child;
    }
    node.files.push(file);
  }
  return root;
}

function countNotes(node) {
  let total = node.files.length;
  for (const child of node.dirs.values()) total += countNotes(child);
  return total;
}

function renderTreeRows(node, depth, prefix) {
  let html = '';
  const dirs = [...node.dirs.values()].sort((a, b) => collator.compare(a.name, b.name));
  const files = node.files.slice().sort((a, b) => collator.compare(a.name, b.name));

  for (const dir of dirs) {
    const full = prefix ? `${prefix}/${dir.name}` : dir.name;
    const open = state.openDirs.has(full);
    html += `
      <button class="tree-row dir-row${open ? ' open' : ''}" type="button" data-dir="${esc(full)}" style="--depth:${depth}" title="${esc(full)}">
        <svg class="i chevron"><use href="#i-chevron"/></svg>
        <svg class="i"><use href="#i-folder"/></svg>
        <span class="label">${esc(dir.name)}</span>
        <span class="dir-count">${countNotes(dir)}</span>
      </button>`;
    if (open) html += renderTreeRows(dir, depth + 1, full);
  }

  for (const file of files) {
    html += `
      <button class="tree-row note-row" type="button" data-path="${esc(file.path)}" style="--depth:${depth}" title="${esc(file.path)}">
        <svg class="i"><use href="#i-file"/></svg>
        <span class="label">${esc(noteLabel(file.name))}</span>
        ${file.kind === 'pdf' ? '<span class="file-kind">PDF</span>' : ''}
      </button>`;
  }
  return html;
}

function highlight(text, query) {
  const safe = esc(text);
  if (!query) return safe;
  const needle = esc(query).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return safe.replace(new RegExp(needle, 'gi'), (match) => `<mark>${match}</mark>`);
}

function renderSearchResults() {
  const query = state.query;
  const needle = query.toLowerCase();
  const matches = state.files.filter((file) => file.path.toLowerCase().includes(needle));
  const score = (file) => {
    const name = noteLabel(file.name).toLowerCase();
    if (name.startsWith(needle)) return 0;
    if (name.includes(needle)) return 1;
    return 2;
  };
  matches.sort((a, b) => score(a) - score(b) || collator.compare(a.path, b.path));
  const shown = matches.slice(0, 300);

  els.listLabel.textContent = '搜索结果';
  els.listCount.textContent = String(matches.length);

  if (!matches.length) {
    els.noteList.innerHTML = `<p class="list-empty"><strong>没有找到笔记</strong>换个关键词试试，或按 Esc 清空。</p>`;
    return;
  }

  els.noteList.innerHTML =
    shown
      .map(
        (file) => `
        <button class="result-row${file.path === state.activePath ? ' active' : ''}" type="button" data-path="${esc(file.path)}" title="${esc(file.path)}">
          <span class="result-name">
            <svg class="i"><use href="#i-file"/></svg>${highlight(noteLabel(file.name), query)}
            ${file.kind === 'pdf' ? '<span class="file-kind">PDF</span>' : ''}
          </span>
          <span class="result-path">${esc(file.dir || '根目录')}</span>
        </button>`,
      )
      .join('') +
    (matches.length > shown.length ? '<p class="list-empty">仅显示前 300 条结果</p>' : '');
}

function markActive(scroll) {
  let activeEl = null;
  for (const row of els.noteList.querySelectorAll('[data-path]')) {
    const on = row.dataset.path === state.activePath;
    row.classList.toggle('active', on);
    if (on) activeEl = row;
  }
  if (scroll && activeEl) activeEl.scrollIntoView({ block: 'nearest' });
}

function renderList({ scrollActive = false } = {}) {
  if (!state.vaultId) {
    els.listLabel.textContent = '全部笔记';
    els.listCount.textContent = '';
    els.noteList.innerHTML = '<p class="list-empty"><strong>还没有笔记</strong>添加一个包含 HTML / PDF 文件的文件夹吧。</p>';
    return;
  }
  if (state.query) {
    renderSearchResults();
    renderScanInfo();
    return;
  }

  els.listLabel.textContent = '全部笔记';
  els.listCount.textContent = `${state.files.length}${state.truncated ? '+' : ''}`;

  if (!state.files.length) {
    els.noteList.innerHTML = '<p class="list-empty"><strong>没有可阅读的文件</strong>这个文件夹里暂时没有 .html 或 .pdf 文件。</p>';
    renderScanInfo();
    return;
  }

  const tree = buildTree(state.files);
  els.noteList.innerHTML = renderTreeRows(tree, 0, '');
  markActive(scrollActive);
  renderScanInfo();
}

function defaultOpenDirs(files) {
  const dirs = new Set();
  for (const file of files) {
    const index = file.path.indexOf('/');
    if (index > 0) dirs.add(file.path.slice(0, index));
  }
  return dirs;
}

function expandAncestors(relPath) {
  const segments = relPath.split('/');
  segments.pop();
  let changed = false;
  for (let i = 1; i <= segments.length; i += 1) {
    const dir = segments.slice(0, i).join('/');
    if (!state.openDirs.has(dir)) {
      state.openDirs.add(dir);
      changed = true;
    }
  }
  return changed;
}

/* ------------------------------------------------------------------ */
/* 空状态                                                              */
/* ------------------------------------------------------------------ */

const EMPTY_ART = `
  <svg class="empty-art" viewBox="0 0 128 108" fill="none" aria-hidden="true">
    <rect x="26" y="18" width="64" height="78" rx="7" fill="#e9e1d2" stroke="#d3c8b4" transform="rotate(-7 58 57)"/>
    <rect x="36" y="12" width="66" height="84" rx="8" fill="#fffdf8" stroke="#cfc4b0"/>
    <path d="M50 31h38M50 43h38M50 55h24" stroke="#dbd2c1" stroke-width="3.4" stroke-linecap="round"/>
    <rect x="50" y="68" width="22" height="20" rx="5" fill="#f2e2d7" stroke="#dab9a5"/>
    <path d="M78 20h13v17l-6.5-4.8L78 37z" fill="#c96b45"/>
  </svg>`;

function emptyMarkup(kind, extra = {}) {
  const vault = activeVault();
  if (kind === 'no-vault') {
    return `
      ${EMPTY_ART}
      <h2>添加你的第一个知识库</h2>
      <p>选择一个存放 HTML 或 PDF 笔记的本地文件夹。之后，这里会像笔记应用一样列出其中的所有页面，点击即可阅读。</p>
      <div class="empty-actions">
        <button class="btn btn-primary" type="button" data-action="pick-folder">
          <svg class="i"><use href="#i-plus"/></svg>选择文件夹
        </button>
        ${
          state.demoAvailable
            ? `<button class="btn" type="button" data-action="demo">
                 <svg class="i"><use href="#i-spark"/></svg>试用示例知识库
               </button>`
            : ''
        }
      </div>
      <p class="empty-hint">支持 HTML 与 PDF；可输入路径，也可以直接浏览文件夹</p>`;
  }

  if (kind === 'no-notes') {
    return `
      ${EMPTY_ART}
      <h2>这个文件夹里还没有可阅读的文件</h2>
      <p>${esc(vault ? vault.path : '')}<br>暂时没有找到 .html、.htm 或 .pdf 文件。把文件放进去后，点击刷新即可。</p>
      <div class="empty-actions">
        <button class="btn btn-primary" type="button" data-action="refresh">
          <svg class="i"><use href="#i-refresh"/></svg>刷新
        </button>
        <button class="btn" type="button" data-action="reveal-vault">
          <svg class="i"><use href="#i-finder"/></svg>打开文件夹
        </button>
      </div>
      <p class="empty-hint">子文件夹会被自动扫描</p>`;
  }

  if (kind === 'missing') {
    return `
      <svg class="empty-art" viewBox="0 0 128 108" fill="none" aria-hidden="true">
        <rect x="24" y="26" width="80" height="60" rx="10" fill="#fffdf8" stroke="#cfc4b0"/>
        <path d="M40 48h48M40 62h30" stroke="#dbd2c1" stroke-width="3.4" stroke-linecap="round"/>
        <circle cx="92" cy="30" r="14" fill="#f2dfd4" stroke="#d3a78f"/>
        <path d="M92 24v7M92 36.5v.5" stroke="#b9542f" stroke-width="2.4" stroke-linecap="round"/>
      </svg>
      <h2>找不到这个文件夹</h2>
      <p>${esc(vault ? vault.path : '')}<br>它可能被移动、重命名或删除了。可以重新选择文件夹，或把这个知识库从列表中移除。</p>
      <div class="empty-actions">
        <button class="btn btn-primary" type="button" data-action="pick-folder">
          <svg class="i"><use href="#i-folder"/></svg>重新选择
        </button>
        <button class="btn" type="button" data-action="remove-current">
          <svg class="i"><use href="#i-trash"/></svg>移除知识库
        </button>
      </div>`;
  }

  if (kind === 'error') {
    return `
      ${EMPTY_ART}
      <h2>加载失败</h2>
      <p>${esc(extra.message || '无法读取这个知识库。')}</p>
      <div class="empty-actions">
        <button class="btn btn-primary" type="button" data-action="refresh">
          <svg class="i"><use href="#i-refresh"/></svg>重试
        </button>
      </div>`;
  }

  return `
    ${EMPTY_ART}
    <h2>选一篇笔记开始阅读</h2>
    <p>左侧列出了知识库中的所有笔记，点击任意一篇即可在这里展示。</p>
    <p class="empty-hint">按 <kbd>/</kbd> 可以快速搜索</p>`;
}

function showEmpty(kind, extra = {}) {
  closePdf();
  els.viewer.classList.add('is-empty');
  els.noteFrame.hidden = true;
  els.empty.innerHTML = emptyMarkup(kind, extra);
  renderActions();
}

function hideEmpty() {
  els.viewer.classList.remove('is-empty');
}

/* ------------------------------------------------------------------ */
/* 打开笔记                                                            */
/* ------------------------------------------------------------------ */

function frameUrl(vaultId, relPath) {
  return `/v/${encodeURIComponent(vaultId)}/${encodePath(relPath)}`;
}

function loadFrame(file, force) {
  closePdf();
  progressState.pendingHtmlRestore = progressRecord(file.path);
  progressState.htmlBoundPath = null;
  progressState.userActive = false;
  progressState.restoring = false;
  const frame = els.noteFrame;
  const url = frameUrl(state.vaultId, file.path);
  hideEmpty();
  frame.hidden = false;
  els.viewer.classList.add('is-loading');
  window.clearTimeout(frameTimer);
  frameTimer = window.setTimeout(() => els.viewer.classList.remove('is-loading'), 15000);

  if (frame.dataset.url !== url) {
    frame.dataset.url = url;
    // 用 location.replace 载入，避免每次翻笔记都向浏览器历史里塞一条 iframe 记录，
    // 这样工具栏的「后退」只会在笔记之间切换。
    try {
      frame.contentWindow.location.replace(url);
    } catch {
      frame.src = url;
    }
  } else if (force) {
    try {
      frame.contentWindow.location.reload();
    } catch {
      frame.src = url;
    }
  }
}

function getPdfjs() {
  if (!pdfjsPromise) {
    pdfjsPromise = import('/vendor/pdfjs/pdf.min.mjs')
      .then((lib) => {
        lib.GlobalWorkerOptions.workerSrc = '/vendor/pdfjs/pdf.worker.min.mjs';
        return lib;
      })
      .catch((err) => {
        pdfjsPromise = null;
        throw err;
      });
  }
  return pdfjsPromise;
}

function closePdf() {
  pdfState.token += 1;
  pdfState.version += 1;
  pdfState.queueSession += 1;
  if (pdfState.observer) {
    pdfState.observer.disconnect();
    pdfState.observer = null;
  }
  if (pdfState.loadingTask) {
    try {
      pdfState.loadingTask.destroy();
    } catch {
      /* 忽略 */
    }
    pdfState.loadingTask = null;
  }
  if (pdfState.doc) {
    try {
      pdfState.doc.destroy();
    } catch {
      /* 忽略 */
    }
    pdfState.doc = null;
  }
  for (const item of pdfState.pageEls) {
    if (item.task) {
      try {
        item.task.cancel();
      } catch {
        /* 忽略 */
      }
      item.task = null;
    }
  }
  pdfState.key = null;
  pdfState.page = 1;
  pdfState.pages = 0;
  pdfState.zoom = 1;
  pdfState.base = null;
  pdfState.pageWidth = 0;
  pdfState.pageEls = [];
  pdfState.offsets = [];
  pdfState.rendered.clear();
  pdfState.queue.length = 0;
  pdfState.queued.clear();
  pdfState.queueRunning = false;
  pdfState.scrollRaf = 0;
  els.pdfPages.replaceChildren();
  els.pdfReader.hidden = true;
  els.pdfLoading.hidden = true;
  els.pdfStage.scrollTop = 0;
  window.clearTimeout(frameTimer);
  els.viewer.classList.remove('is-loading');
}

function showPdfError(err) {
  els.pdfLoading.hidden = false;
  const message = err && err.message ? String(err.message) : '未知错误';
  els.pdfLoading.textContent = `PDF 加载失败：${message}`;
  els.pdfPrev.disabled = true;
  els.pdfNext.disabled = true;
}

function buildPdfPages(count) {
  const frag = document.createDocumentFragment();
  pdfState.pageEls = [];
  for (let n = 1; n <= count; n += 1) {
    const el = document.createElement('div');
    el.className = 'pdf-page';
    el.dataset.page = String(n);
    const canvas = document.createElement('canvas');
    canvas.width = 0;
    canvas.height = 0;
    canvas.hidden = true;
    el.appendChild(canvas);
    frag.appendChild(el);
    pdfState.pageEls.push({ n, el, canvas, rendered: false, task: null, aspect: null });
  }
  els.pdfPages.replaceChildren(frag);
}

function recomputePdfOffsets() {
  pdfState.offsets = pdfState.pageEls.map((item) => item.el.offsetTop);
}

function layoutPdfPages() {
  if (!pdfState.base || !pdfState.pageEls.length) return;
  const stageWidth = Math.max(240, els.pdfStage.clientWidth - 40);
  pdfState.pageWidth = Math.round(stageWidth * pdfState.zoom);
  const fallbackAspect = pdfState.base.height / pdfState.base.width;
  for (const item of pdfState.pageEls) {
    item.el.style.width = `${pdfState.pageWidth}px`;
    item.el.style.height = `${Math.round(pdfState.pageWidth * (item.aspect || fallbackAspect))}px`;
  }
  recomputePdfOffsets();
}

function observePdfPages() {
  if (pdfState.observer) pdfState.observer.disconnect();
  if (typeof IntersectionObserver === 'undefined') return;
  pdfState.observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        enqueuePdfPage(Number(entry.target.dataset.page));
      }
    },
    { root: els.pdfStage, rootMargin: '900px 0px', threshold: 0 },
  );
  for (const item of pdfState.pageEls) pdfState.observer.observe(item.el);
}

function enqueuePdfPage(n) {
  if (!pdfState.doc || !Number.isFinite(n) || n < 1 || n > pdfState.pages) return;
  const item = pdfState.pageEls[n - 1];
  if (!item || item.rendered || pdfState.queued.has(n)) return;
  pdfState.queued.add(n);
  pdfState.queue.push(n);
  drainPdfQueue();
}

function isPdfPageInWindow(n) {
  if (Math.abs(n - pdfState.page) <= 2) return true;
  const item = pdfState.pageEls[n - 1];
  if (!item) return false;
  const top = pdfState.offsets[n - 1] || 0;
  const bottom = top + (item.el.offsetHeight || 0);
  const viewTop = els.pdfStage.scrollTop - 1000;
  const viewBottom = els.pdfStage.scrollTop + els.pdfStage.clientHeight + 1000;
  return bottom >= viewTop && top <= viewBottom;
}

async function drainPdfQueue() {
  if (pdfState.queueRunning || !pdfState.doc) return;
  const session = pdfState.queueSession;
  pdfState.queueRunning = true;
  try {
    while (pdfState.queue.length && session === pdfState.queueSession) {
      const n = pdfState.queue.shift();
      pdfState.queued.delete(n);
      if (!pdfState.doc || !isPdfPageInWindow(n)) continue;
      const item = pdfState.pageEls[n - 1];
      if (!item || item.rendered) continue;
      await renderPdfPageItem(item);
    }
  } finally {
    if (session === pdfState.queueSession) pdfState.queueRunning = false;
  }
}

async function renderPdfPageItem(item) {
  const doc = pdfState.doc;
  if (!doc || item.rendered) return;
  const token = pdfState.token;
  const version = pdfState.version;
  const width = pdfState.pageWidth;

  try {
    const page = await doc.getPage(item.n);
    if (token !== pdfState.token || version !== pdfState.version) return;

    const baseViewport = page.getViewport({ scale: 1 });
    const scale = width / baseViewport.width;
    const viewport = page.getViewport({ scale });
    const aspect = baseViewport.height / baseViewport.width;
    if (item.aspect === null || Math.abs(item.aspect - aspect) > 0.002) {
      item.aspect = aspect;
      item.el.style.height = `${Math.round(width * aspect)}px`;
      recomputePdfOffsets();
    }

    const canvas = item.canvas;
    let outputScale = Math.min(window.devicePixelRatio || 1, 2);
    const maxPixels = 8_000_000;
    if (viewport.width * viewport.height * outputScale * outputScale > maxPixels) {
      outputScale = Math.sqrt(maxPixels / (viewport.width * viewport.height));
    }
    canvas.width = Math.max(1, Math.round(viewport.width * outputScale));
    canvas.height = Math.max(1, Math.round(viewport.height * outputScale));
    canvas.style.width = '100%';
    canvas.style.height = '100%';

    const ctx = canvas.getContext('2d', { alpha: false });
    const task = page.render({
      canvasContext: ctx,
      viewport,
      transform: outputScale !== 1 ? [outputScale, 0, 0, outputScale, 0, 0] : undefined,
    });
    item.task = task;
    await task.promise;
    if (token !== pdfState.token || version !== pdfState.version) return;

    item.task = null;
    item.rendered = true;
    item.el.classList.add('is-rendered');
    item.el.classList.remove('pdf-page-error');
    canvas.hidden = false;
    pdfState.rendered.add(item.n);
    trimPdfCache();
  } catch (err) {
    if (token !== pdfState.token || version !== pdfState.version) return;
    if (err && (err.name === 'RenderingCancelledException' || err.name === 'AbortException')) return;
    item.task = null;
    item.el.classList.add('pdf-page-error');
  }
}

function releasePdfPage(n) {
  const item = pdfState.pageEls[n - 1];
  if (!item || !item.rendered) return;
  if (item.task) {
    try {
      item.task.cancel();
    } catch {
      /* 忽略 */
    }
    item.task = null;
  }
  item.rendered = false;
  item.el.classList.remove('is-rendered');
  item.canvas.width = 0;
  item.canvas.height = 0;
  item.canvas.hidden = true;
  pdfState.rendered.delete(n);
}

function trimPdfCache() {
  const maxCached = 4;
  if (pdfState.rendered.size <= maxCached) return;
  const current = pdfState.page;
  const far = [...pdfState.rendered].sort((a, b) => Math.abs(b - current) - Math.abs(a - current));
  for (const n of far) {
    if (pdfState.rendered.size <= maxCached) break;
    if (Math.abs(n - current) <= 1) continue;
    releasePdfPage(n);
  }
}

function updatePdfCurrentPage() {
  if (!pdfState.doc || !pdfState.offsets.length) return;
  const marker = els.pdfStage.scrollTop + Math.min(140, els.pdfStage.clientHeight * 0.25);
  const offsets = pdfState.offsets;
  let lo = 0;
  let hi = offsets.length - 1;
  let page = 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (offsets[mid] <= marker) {
      page = mid + 1;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  page = Math.min(Math.max(1, page), pdfState.pages);
  if (page === pdfState.page) return;

  pdfState.page = page;
  els.pdfPageNum.value = String(page);
  els.pdfPrev.disabled = page <= 1;
  els.pdfNext.disabled = page >= pdfState.pages;
  for (const item of pdfState.pageEls) {
    if (item.task && Math.abs(item.n - page) > 3) {
      try {
        item.task.cancel();
      } catch {
        /* 忽略 */
      }
      item.task = null;
    }
  }
  enqueuePdfPage(page);
  enqueuePdfPage(page + 1);
  trimPdfCache();
}

function onPdfScroll() {
  if (!pdfState.doc || pdfState.scrollRaf) return;
  pdfState.scrollRaf = requestAnimationFrame(() => {
    pdfState.scrollRaf = 0;
    updatePdfCurrentPage();
    if (progressState.userActive && !progressState.restoring) scheduleProgressSave();
  });
}

function scrollToPdfPage(n) {
  if (!pdfState.doc || !pdfState.pageEls.length) return;
  const target = Math.min(Math.max(1, Math.round(Number(n)) || 1), pdfState.pages);
  const item = pdfState.pageEls[target - 1];
  if (!item) return;

  pdfState.page = target;
  els.pdfPageNum.value = String(target);
  els.pdfPrev.disabled = target <= 1;
  els.pdfNext.disabled = target >= pdfState.pages;
  els.pdfStage.scrollTop = Math.max(0, item.el.offsetTop - 10);
  enqueuePdfPage(target);
  enqueuePdfPage(target + 1);
}

function restorePdfPosition(page, offsetRatio) {
  if (!pdfState.doc || !pdfState.pageEls.length) return;
  const target = Math.min(Math.max(1, Math.round(Number(page)) || 1), pdfState.pages);
  const item = pdfState.pageEls[target - 1];
  if (!item) return;
  pdfState.page = target;
  els.pdfPageNum.value = String(target);
  els.pdfPrev.disabled = target <= 1;
  els.pdfNext.disabled = target >= pdfState.pages;
  const ratio = Math.max(0, Math.min(1, Number(offsetRatio) || 0));
  const top = item.el.offsetTop + ratio * item.el.offsetHeight;
  // 页码跳转时留出一点上边距；有页内进度时则精确还原，避免反复刷新产生漂移。
  els.pdfStage.scrollTop = Math.max(0, ratio > 0 ? top : top - 10);
  enqueuePdfPage(target);
  enqueuePdfPage(target + 1);
}

function goPdfPage(num) {
  if (!pdfState.doc) return;
  scrollToPdfPage(num);
}

function relayoutPdf() {
  if (!pdfState.doc || !pdfState.pageEls.length) return;
  const current = Math.min(pdfState.page, pdfState.pages);
  const item = pdfState.pageEls[current - 1];
  const stageTop = els.pdfStage.scrollTop;
  const ratio = item && item.el.offsetHeight ? Math.max(0, Math.min(1, (stageTop - item.el.offsetTop) / item.el.offsetHeight)) : 0;

  pdfState.version += 1;
  pdfState.queueSession += 1;
  pdfState.queueRunning = false;
  for (const entry of pdfState.pageEls) {
    if (entry.task) {
      try {
        entry.task.cancel();
      } catch {
        /* 忽略 */
      }
      entry.task = null;
    }
    if (entry.rendered) {
      entry.rendered = false;
      entry.el.classList.remove('is-rendered');
      entry.canvas.width = 0;
      entry.canvas.height = 0;
      entry.canvas.hidden = true;
      pdfState.rendered.delete(entry.n);
    }
  }
  pdfState.queue.length = 0;
  pdfState.queued.clear();

  layoutPdfPages();
  if (item) els.pdfStage.scrollTop = Math.max(0, item.el.offsetTop + ratio * item.el.offsetHeight);
  els.pdfZoomLabel.textContent = `${Math.round(pdfState.zoom * 100)}%`;
  enqueuePdfPage(current);
  enqueuePdfPage(current + 1);
}

function setPdfZoom(zoom) {
  if (!pdfState.doc) return;
  const next = Math.max(0.6, Math.min(2.5, Math.round(zoom * 100) / 100));
  if (Math.abs(next - pdfState.zoom) < 0.001) return;
  pdfState.zoom = next;
  relayoutPdf();
}

async function loadPdf(file, force) {
  hideEmpty();
  els.noteFrame.hidden = true;

  const key = `${state.vaultId}:${file.path}`;
  const sameFile = Boolean(pdfState.doc) && pdfState.key === key;
  if (sameFile && !force) {
    els.pdfReader.hidden = false;
    return;
  }

  const saved = progressRecord(file.path);
  const live = sameFile ? pdfPosition() : null;
  const resumePage = sameFile && live
    ? live.page
    : saved && saved.kind === 'pdf'
      ? Number(saved.page) || 1
      : 1;
  const resumeOffset = sameFile && live
    ? live.offsetRatio
    : saved && saved.kind === 'pdf'
      ? Number(saved.offsetRatio) || 0
      : 0;
  const resumeZoom = sameFile ? pdfState.zoom : 1;

  progressState.userActive = false;
  progressState.restoring = true;
  closePdf();
  els.pdfReader.hidden = false;
  els.pdfLoading.hidden = false;
  els.pdfLoading.textContent = '正在加载 PDF…';
  els.pdfPageCount.textContent = '–';
  els.pdfPageNum.value = '1';
  els.pdfZoomLabel.textContent = '100%';
  els.pdfPrev.disabled = true;
  els.pdfNext.disabled = true;

  const url = frameUrl(state.vaultId, file.path);
  els.pdfDownload.href = url;
  els.pdfDownload.setAttribute('download', file.name);

  const token = (pdfState.token += 1);
  pdfState.key = key;

  try {
    const pdfjs = await getPdfjs();
    if (token !== pdfState.token) return;

    const task = pdfjs.getDocument({
      url: `${url}?v=${force ? Date.now() : file.mtime || Date.now()}`,
      cMapUrl: '/vendor/pdfjs/cmaps/',
      cMapPacked: true,
      standardFontDataUrl: '/vendor/pdfjs/standard_fonts/',
    });
    pdfState.loadingTask = task;
    task.onProgress = (progress) => {
      if (token !== pdfState.token) return;
      if (progress && progress.total > 0) {
        const pct = Math.min(100, Math.round((progress.loaded / progress.total) * 100));
        els.pdfLoading.textContent = `正在加载 PDF… ${pct}%`;
      }
    };

    const doc = await task.promise;
    if (token !== pdfState.token) {
      try {
        doc.destroy();
      } catch {
        /* 忽略 */
      }
      return;
    }
    if (!doc.numPages) throw new Error('这个 PDF 没有页面');
    pdfState.loadingTask = null;
    pdfState.doc = doc;
    pdfState.pages = doc.numPages;
    pdfState.zoom = resumeZoom;

    const firstPage = await doc.getPage(1);
    if (token !== pdfState.token) return;
    const base = firstPage.getViewport({ scale: 1 });
    pdfState.base = { width: base.width, height: base.height };

    buildPdfPages(doc.numPages);
    layoutPdfPages();
    observePdfPages();
    els.pdfPageCount.textContent = String(doc.numPages);
    els.pdfZoomLabel.textContent = `${Math.round(resumeZoom * 100)}%`;
    els.pdfStage.scrollTop = 0;
    restorePdfPosition(Math.min(Math.max(1, resumePage), doc.numPages), resumeOffset);
    els.pdfLoading.hidden = true;
    progressState.restoring = false;
  } catch (err) {
    if (token !== pdfState.token) return;
    if (err && (err.name === 'AbortException' || err.name === 'RenderingCancelledException')) return;
    showPdfError(err);
  }
}

function openFile(relPath, { push = false, force = false } = {}) {
  const file = state.files.find((item) => item.path === relPath);
  if (!file) return;
  const vault = activeVault();
  if (!vault) return;

  if (state.activePath !== relPath) {
    flushProgress();
    resetProgressTracking();
  }
  state.activePath = relPath;
  store.set(`htmlvault:last:${state.vaultId}`, relPath);
  expandAncestors(relPath);
  setRoute(state.vaultId, relPath, push);
  renderCrumbs();
  renderActions();
  markProgressVisit(file);
  if (file.kind === 'pdf') loadPdf(file, force);
  else loadFrame(file, force);
  if (state.query) {
    renderList();
  } else {
    const rendered = [...els.noteList.querySelectorAll('[data-path]')].some((row) => row.dataset.path === relPath);
    if (rendered) markActive(true);
    else renderList({ scrollActive: true });
  }

  document.title = `${noteLabel(file.name)} · ${vault.name}`;
  closeSidebar();
}

/* ------------------------------------------------------------------ */
/* 知识库操作                                                          */
/* ------------------------------------------------------------------ */

async function selectVault(vaultId, relPath = null, { push = false } = {}) {
  const vault = state.vaults.find((item) => item.id === vaultId);
  if (!vault) return;
  flushProgress();
  resetProgressTracking();
  const seq = (loadSeq += 1);

  state.vaultId = vaultId;
  state.activePath = null;
  state.files = [];
  state.query = '';
  state.truncated = false;
  state.scannedAt = null;
  state.openDirs.clear();
  els.searchInput.value = '';
  store.set('htmlvault:vault', vaultId);
  closeVaultMenu();
  closeSidebar();

  renderVaultSwitch();
  renderVaultMenu();
  renderCrumbs();
  renderActions();
  setListLoading();
  els.viewer.classList.add('is-loading');
  document.title = `${vault.name} · HTML Vault`;

  try {
    const data = await api(`/api/vaults/${encodeURIComponent(vaultId)}/files`);
    if (seq !== loadSeq) return;

    state.files = Array.isArray(data.files) ? data.files : [];
    state.truncated = Boolean(data.truncated);
    state.scannedAt = data.scannedAt || Date.now();
    state.progress = data.progress && typeof data.progress === 'object' ? data.progress : {};
    state.openDirs = defaultOpenDirs(state.files);
    vault.noteCount = state.files.length;
    vault.exists = !data.missing;

    renderVaultSwitch();
    renderVaultMenu();

    if (data.missing) {
      setRoute(vaultId, null, false);
      renderList();
      showEmpty('missing');
      els.listCount.textContent = '';
      els.scanInfo.textContent = '文件夹不存在';
      return;
    }

    if (!state.files.length) {
      setRoute(vaultId, null, false);
      renderList();
      showEmpty('no-notes');
      return;
    }

    renderList();
    const serverLast = typeof data.lastPath === 'string' ? data.lastPath : null;
    const localLast = store.get(`htmlvault:last:${vaultId}`, null);
    const target = [relPath, serverLast, localLast].find(
      (candidate) => candidate && state.files.some((file) => file.path === candidate),
    ) || state.files[0].path;
    openFile(target, { push, force: false });
  } catch (err) {
    if (seq !== loadSeq) return;
    state.files = [];
    renderList();
    showEmpty('error', { message: err.message });
    els.listCount.textContent = '';
    els.scanInfo.textContent = '读取失败';
    toast(err.message, 'error');
  }
}

function prettyPath(target, home) {
  if (home && target === home) return '~';
  if (home && target.startsWith(home + '/')) return `~${target.slice(home.length)}`;
  return target;
}

function openFolderModal() {
  folderState.returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  closeVaultMenu();
  closeSidebar();
  els.folderModal.hidden = false;
  els.folderError.hidden = true;
  els.folderAddBtn.disabled = true;
  const last = store.get('htmlvault:browsePath', null);
  loadBrowse(last || '~', { fallbackToHome: true });
  requestAnimationFrame(() => {
    els.folderPathInput.focus();
    els.folderPathInput.select();
  });
}

function closeFolderModal() {
  if (els.folderModal.hidden) return;
  els.folderModal.hidden = true;
  els.folderError.hidden = true;
  els.folderAddBtn.disabled = false;
  const focus = folderState.returnFocus;
  folderState.returnFocus = null;
  if (focus && document.contains(focus)) focus.focus();
}

async function loadBrowse(inputPath, { fallbackToHome = false } = {}) {
  const seq = (browseSeq += 1);
  folderState.busy = true;
  els.folderAddBtn.disabled = true;
  els.folderError.hidden = true;
  els.dirList.innerHTML = '<p class="dir-empty">正在读取文件夹…</p>';

  try {
    const data = await api(`/api/browse?path=${encodeURIComponent(inputPath)}`);
    if (seq !== browseSeq) return;

    folderState.path = data.path;
    folderState.data = data;
    els.folderPathInput.value = data.path;
    els.browsePath.textContent = prettyPath(data.path, data.home);
    els.browsePath.title = data.path;
    els.folderUp.disabled = !data.parent;
    els.dirCount.textContent = `${data.entries.length}${data.truncated ? '+' : ''} 个子文件夹`;
    els.dirList.innerHTML = data.entries.length
      ? data.entries
          .map(
            (entry) => `
            <button class="dir-item" type="button" data-browse="${esc(entry.path)}" title="${esc(entry.path)}">
              <svg class="i"><use href="#i-folder"/></svg>
              <span class="dir-name">${esc(entry.name)}</span>
              ${entry.added ? '<span class="added-dot" title="已在知识库列表中"></span>' : ''}
              <svg class="i chev"><use href="#i-chevron"/></svg>
            </button>`,
          )
          .join('')
      : '<p class="dir-empty">这里没有子文件夹</p>';

    const notes = data.noteCount
      ? `此文件夹有 ${data.noteCount} 个可阅读文件（HTML / PDF）`
      : '此文件夹没有直接的 HTML / PDF 文件';
    const suffix = data.alreadyAdded ? '，且已在知识库列表中' : '';
    els.folderNote.textContent = `${notes}${suffix}；添加后子文件夹也会一并索引。`;
    els.folderAddBtn.textContent = data.alreadyAdded ? '已在列表中' : '添加此文件夹';
    els.folderAddBtn.disabled = Boolean(data.alreadyAdded);
    store.set('htmlvault:browsePath', data.path);
  } catch (err) {
    if (seq !== browseSeq) return;
    if (fallbackToHome) {
      loadBrowse('~', { fallbackToHome: false });
      return;
    }
    els.folderError.textContent = err.message;
    els.folderError.hidden = false;
    els.dirList.innerHTML = '<p class="dir-empty">无法读取这个文件夹</p>';
    els.folderAddBtn.disabled = true;
  } finally {
    if (seq === browseSeq) folderState.busy = false;
  }
}

async function confirmFolderAdd() {
  if (!folderState.path || folderState.busy) return;
  const target = folderState.path;
  els.folderAddBtn.disabled = true;
  els.folderError.hidden = true;
  try {
    const data = await api('/api/vaults', { method: 'POST', body: { path: target } });
    const vault = data && data.vault;
    if (!vault) throw new Error('添加失败，请稍后重试');
    closeFolderModal();
    if (!state.vaults.some((item) => item.id === vault.id)) state.vaults.push(vault);
    renderVaultSwitch();
    renderVaultMenu();
    await selectVault(vault.id);
    toast(`已添加「${vault.name}」`);
  } catch (err) {
    els.folderError.textContent = err.message;
    els.folderError.hidden = false;
    els.folderAddBtn.disabled = false;
    if (err.status === 409) await loadBrowse(target);
  }
}

async function addDemo() {
  try {
    const data = await api('/api/demo', { method: 'POST', body: {} });
    const vault = data && data.vault;
    if (!vault) return;
    if (!state.vaults.some((item) => item.id === vault.id)) state.vaults.push(vault);
    state.demoAvailable = false;
    renderVaultMenu();
    await selectVault(vault.id);
    toast('示例知识库已添加，随便逛逛吧');
  } catch (err) {
    toast(err.message, 'error');
  }
}

async function renameVault(vault) {
  const name = window.prompt('重命名知识库', vault.name);
  if (!name || !name.trim() || name.trim() === vault.name) return;
  try {
    const data = await api(`/api/vaults/${encodeURIComponent(vault.id)}`, { method: 'PATCH', body: { name: name.trim() } });
    if (data && data.vault) Object.assign(vault, data.vault);
    renderVaultSwitch();
    renderVaultMenu();
    renderCrumbs();
    toast('已重命名');
  } catch (err) {
    toast(err.message, 'error');
  }
}

async function removeVault(vault) {
  const confirmed = window.confirm(`从列表中移除「${vault.name}」？\n\n只会移除这个知识库条目，不会删除磁盘上的文件。`);
  if (!confirmed) return;
  flushProgress();
  resetProgressTracking();
  try {
    await api(`/api/vaults/${encodeURIComponent(vault.id)}`, { method: 'DELETE' });
    state.vaults = state.vaults.filter((item) => item.id !== vault.id);
    if (state.vaultId === vault.id) {
      state.vaultId = null;
      state.files = [];
      state.activePath = null;
      els.noteFrame.dataset.url = '';
      els.noteFrame.src = 'about:blank';
      els.noteFrame.hidden = true;
      closePdf();
      clearRoute();
      if (state.vaults.length) await selectVault(state.vaults[0].id);
      else resetToNoVault();
    }
    renderVaultSwitch();
    renderVaultMenu();
    toast('已从列表中移除');
  } catch (err) {
    toast(err.message, 'error');
  }
}

function resetToNoVault() {
  resetProgressTracking();
  state.progress = {};
  window.clearTimeout(frameTimer);
  els.viewer.classList.remove('is-loading');
  els.searchInput.value = '';
  state.query = '';
  state.files = [];
  state.activePath = null;
  renderVaultSwitch();
  renderVaultMenu();
  renderCrumbs();
  renderList();
  showEmpty('no-vault');
  els.scanInfo.textContent = '尚未添加知识库';
  document.title = 'HTML Vault · 本地知识库';
  els.listCount.textContent = '';
}

async function refreshFiles({ quiet = false } = {}) {
  const vault = activeVault();
  if (!vault) return;
  els.viewer.classList.add('is-loading');
  try {
    await flushProgress();
    const data = await api(`/api/vaults/${encodeURIComponent(vault.id)}/files?refresh=1`);
    state.files = Array.isArray(data.files) ? data.files : [];
    state.truncated = Boolean(data.truncated);
    state.scannedAt = data.scannedAt || Date.now();
    state.progress = data.progress && typeof data.progress === 'object' ? data.progress : state.progress;
    vault.noteCount = state.files.length;
    vault.exists = !data.missing;
    renderVaultSwitch();
    renderVaultMenu();

    if (data.missing) {
      state.activePath = null;
      setRoute(vault.id, null, false);
      renderList();
      showEmpty('missing');
      els.scanInfo.textContent = '文件夹不存在';
      return;
    }
    if (!state.files.length) {
      state.activePath = null;
      setRoute(vault.id, null, false);
      renderList();
      showEmpty('no-notes');
      return;
    }
    const stillThere = state.activePath && state.files.some((file) => file.path === state.activePath);
    const target = stillThere ? state.activePath : state.files[0].path;
    renderList();
    openFile(target, { force: true });
    if (!quiet) toast('已刷新');
  } catch (err) {
    els.viewer.classList.remove('is-loading');
    toast(err.message, 'error');
  }
}

async function revealCurrent() {
  const vault = activeVault();
  if (!vault) return;
  try {
    await api('/api/reveal', { method: 'POST', body: { vaultId: vault.id, path: state.activePath || null } });
    toast('已在 Finder 中定位');
  } catch (err) {
    toast(err.message, 'error');
  }
}

/* ------------------------------------------------------------------ */
/* 事件绑定                                                            */
/* ------------------------------------------------------------------ */

function bindEvents() {
  els.addVaultBtn.addEventListener('click', openFolderModal);
  els.sidebarRefreshBtn.addEventListener('click', () => refreshFiles());

  els.vaultToggle.addEventListener('click', () => {
    if (els.vaultMenu.hidden) openVaultMenu();
    else closeVaultMenu();
  });

  els.vaultMenu.addEventListener('click', async (event) => {
    const actionEl = event.target.closest('[data-action]');
    if (actionEl) {
      const action = actionEl.dataset.action;
      if (action === 'pick-folder') {
        closeVaultMenu();
        openFolderModal();
      } else if (action === 'demo') {
        closeVaultMenu();
        await addDemo();
      } else if (action === 'rename') {
        const vault = state.vaults.find((item) => item.id === actionEl.dataset.id);
        if (vault) await renameVault(vault);
      } else if (action === 'remove') {
        const vault = state.vaults.find((item) => item.id === actionEl.dataset.id);
        if (vault) {
          closeVaultMenu();
          await removeVault(vault);
        }
      }
      return;
    }
    const pick = event.target.closest('[data-pick]');
    if (pick) await selectVault(pick.dataset.pick);
  });

  document.addEventListener('click', (event) => {
    if (els.vaultMenu.hidden) return;
    if (els.vaultMenu.contains(event.target) || els.vaultToggle.contains(event.target)) return;
    closeVaultMenu();
  });

  els.noteList.addEventListener('click', (event) => {
    const note = event.target.closest('[data-path]');
    if (note) {
      openFile(note.dataset.path, { push: true });
      return;
    }
    const dir = event.target.closest('[data-dir]');
    if (dir) {
      const key = dir.dataset.dir;
      if (state.openDirs.has(key)) state.openDirs.delete(key);
      else state.openDirs.add(key);
      const scrollTop = els.noteList.scrollTop;
      renderList();
      els.noteList.scrollTop = scrollTop;
    }
  });

  els.empty.addEventListener('click', async (event) => {
    const actionEl = event.target.closest('[data-action]');
    if (!actionEl) return;
    const action = actionEl.dataset.action;
    if (action === 'pick-folder') openFolderModal();
    else if (action === 'demo') await addDemo();
    else if (action === 'refresh') await refreshFiles();
    else if (action === 'reveal-vault') await revealCurrent();
    else if (action === 'remove-current') {
      const vault = activeVault();
      if (vault) await removeVault(vault);
    }
  });

  els.searchInput.addEventListener('input', () => {
    state.query = els.searchInput.value.trim();
    renderList();
  });

  els.folderModal.addEventListener('click', (event) => {
    if (event.target.closest('[data-close-modal]')) closeFolderModal();
  });

  els.folderForm.addEventListener('submit', (event) => {
    event.preventDefault();
    const value = els.folderPathInput.value.trim();
    if (value) loadBrowse(value);
  });

  els.folderUp.addEventListener('click', () => {
    const parent = folderState.data && folderState.data.parent;
    if (parent) loadBrowse(parent);
  });

  els.dirList.addEventListener('click', (event) => {
    const item = event.target.closest('[data-browse]');
    if (item) loadBrowse(item.dataset.browse);
  });

  els.quickJumps.addEventListener('click', (event) => {
    const chip = event.target.closest('[data-jump]');
    if (chip) loadBrowse(chip.dataset.jump);
  });

  els.folderAddBtn.addEventListener('click', confirmFolderAdd);

  els.openTabBtn.addEventListener('click', () => {
    const file = activeFile();
    if (!file) return;
    window.open(frameUrl(state.vaultId, file.path), '_blank', 'noopener');
  });

  els.revealBtn.addEventListener('click', revealCurrent);

  els.noteFrame.addEventListener('load', handleHtmlFrameLoad);

  els.pdfPrev.addEventListener('click', () => goPdfPage(pdfState.page - 1));
  els.pdfNext.addEventListener('click', () => goPdfPage(pdfState.page + 1));
  els.pdfPageNum.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      els.pdfPageNum.blur();
    }
  });
  els.pdfPageNum.addEventListener('change', () => goPdfPage(Number(els.pdfPageNum.value)));
  els.pdfZoomIn.addEventListener('click', () => setPdfZoom(pdfState.zoom + 0.15));
  els.pdfZoomOut.addEventListener('click', () => setPdfZoom(pdfState.zoom - 0.15));
  els.pdfFit.addEventListener('click', () => setPdfZoom(1));
  els.pdfStage.addEventListener('scroll', onPdfScroll, { passive: true });

  for (const type of ['pointerdown', 'wheel', 'touchstart']) {
    els.pdfReader.addEventListener(type, markProgressActive, { passive: true });
  }

  window.addEventListener('pagehide', () => flushProgress({ keepalive: true }));
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushProgress({ keepalive: true });
  });

  if (typeof ResizeObserver !== 'undefined') {
    const pdfResizeObserver = new ResizeObserver(() => {
      if (els.pdfReader.hidden || !pdfState.doc) return;
      window.clearTimeout(pdfResizeTimer);
      pdfResizeTimer = window.setTimeout(relayoutPdf, 180);
    });
    pdfResizeObserver.observe(els.pdfStage);
  }

  els.menuBtn.addEventListener('click', toggleSidebar);
  els.scrim.addEventListener('click', closeSidebar);

  window.addEventListener('popstate', () => {
    const route = parseHash();
    if (!route) return;
    if (route.vaultId !== state.vaultId) {
      if (state.vaults.some((vault) => vault.id === route.vaultId)) selectVault(route.vaultId, route.path, { push: false });
      return;
    }
    if (route.path && route.path !== state.activePath && state.files.some((file) => file.path === route.path)) {
      openFile(route.path, { push: false });
    }
  });

  document.addEventListener('keydown', (event) => {
    const target = event.target;
    const typing = target instanceof HTMLElement && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable);

    if (event.key === '/' && !typing && els.folderModal.hidden) {
      event.preventDefault();
      els.searchInput.focus();
      els.searchInput.select();
      return;
    }

    if (event.key === 'Escape') {
      if (!els.folderModal.hidden) {
        closeFolderModal();
        return;
      }
      if (typing) {
        els.searchInput.value = '';
        state.query = '';
        renderList();
        els.searchInput.blur();
      } else if (!els.vaultMenu.hidden) {
        closeVaultMenu();
      } else if (els.app.classList.contains('sidebar-open')) {
        closeSidebar();
      }
    }

    if (event.key === 'ArrowDown' && target === els.searchInput) {
      const first = els.noteList.querySelector('[data-path]');
      if (first) {
        event.preventDefault();
        first.focus();
      }
    }

    if (!els.pdfReader.hidden && els.folderModal.hidden && !typing) {
      if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
        event.preventDefault();
        markProgressActive();
        goPdfPage(pdfState.page + (event.key === 'ArrowRight' ? 1 : -1));
      }
    }
  });

  window.addEventListener('resize', () => {
    if (window.innerWidth > 860) closeSidebar();
    updateSidebarToggle();
  });
}

/* ------------------------------------------------------------------ */
/* 启动                                                                */
/* ------------------------------------------------------------------ */

async function init() {
  if (store.get('htmlvault:sidebarCollapsed', false)) {
    els.app.classList.add('sidebar-collapsed');
  }
  bindEvents();
  updateSidebarToggle();
  try {
    const data = await api('/api/state');
    state.vaults = Array.isArray(data.vaults) ? data.vaults : [];
    state.demoAvailable = Boolean(data.demoAvailable);
  } catch (err) {
    state.vaults = [];
    toast(err.message, 'error', 6000);
  }

  renderVaultSwitch();
  renderVaultMenu();

  const route = parseHash();
  const savedId = store.get('htmlvault:vault', null);
  let vault = route ? state.vaults.find((item) => item.id === route.vaultId) : null;
  if (!vault) vault = state.vaults.find((item) => item.id === savedId) || state.vaults[0] || null;

  if (vault) {
    const targetPath = route && route.vaultId === vault.id ? route.path : null;
    await selectVault(vault.id, targetPath, { push: false });
  } else {
    clearRoute();
    resetToNoVault();
  }
}

init();
