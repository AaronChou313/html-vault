#!/usr/bin/env node
'use strict';

/**
 * HTML Vault — 把本地文件夹变成 HTML 知识库的轻量 Web 服务。
 * 只依赖 Node.js 标准库。
 */

const http = require('node:http');
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');

const APP_ROOT = __dirname;
const PUBLIC_DIR = path.join(APP_ROOT, 'public');
const VENDOR_DIR = path.join(PUBLIC_DIR, 'vendor');
const DEMO_DIR = path.join(APP_ROOT, 'demo');
const DATA_DIR = path.join(APP_ROOT, 'data');
const STORE_FILE = path.join(DATA_DIR, 'vaults.json');
const PROGRESS_FILE = path.join(DATA_DIR, 'progress.json');

const PORT = Number(process.env.PORT || 7788);
const HOST = process.env.HOST || '0.0.0.0';

const HTML_EXT = new Set(['.html', '.htm']);
const PDF_EXT = new Set(['.pdf']);
const NOTE_EXT = new Set([...HTML_EXT, ...PDF_EXT]);
const SKIP_DIRS = new Set(['.git', '.hg', '.svn', 'node_modules', '__pycache__', '.Trash', '.idea', '.vscode']);
const MAX_NOTES = 20000;
const SCAN_TTL = 4000;
const BROWSE_TIMEOUT = 5000;

/* ------------------------------------------------------------------ */
/* 基础工具                                                            */
/* ------------------------------------------------------------------ */

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/** 给文件系统调用加超时，避免 macOS 权限确认窗口把请求无限期挂住。 */
function withTimeout(promise, ms, message) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new HttpError(504, message)), ms);
    timer.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

const collator = new Intl.Collator('zh-Hans-CN', { numeric: true, sensitivity: 'base' });

function sendJSON(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readBody(req, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new HttpError(413, '请求内容过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        resolve(value && typeof value === 'object' ? value : {});
      } catch {
        reject(new HttpError(400, '请求格式不是合法的 JSON'));
      }
    });
    req.on('error', reject);
  });
}

function checkOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return;
  try {
    const url = new URL(origin);
    if (url.host !== req.headers.host) throw new Error('origin mismatch');
  } catch {
    throw new HttpError(403, '跨站请求已被拒绝');
  }
}

function expandUserPath(input) {
  if (typeof input !== 'string' || !input.trim()) {
    throw new HttpError(400, '请输入文件夹路径');
  }
  let p = input.trim().replace(/^["']|["']$/g, '');
  if (p === '~') p = os.homedir();
  else if (p.startsWith('~/')) p = path.join(os.homedir(), p.slice(2));
  return path.resolve(p);
}

function noteKind(name) {
  const ext = path.extname(name).toLowerCase();
  if (HTML_EXT.has(ext)) return 'html';
  if (PDF_EXT.has(ext)) return 'pdf';
  return null;
}

/* ------------------------------------------------------------------ */
/* 知识库存储                                                          */
/* ------------------------------------------------------------------ */

/** @type {{id:string,name:string,path:string,addedAt:string}[]} */
let vaults = [];

/** 阅读进度：按知识库真实路径分组的笔记位置。 */
let progressStore = { version: 1, vaults: {} };

function loadStore() {
  try {
    const raw = JSON.parse(fs.readFileSync(STORE_FILE, 'utf8'));
    if (Array.isArray(raw && raw.vaults)) {
      vaults = raw.vaults.filter((v) => v && typeof v.id === 'string' && typeof v.path === 'string');
    }
  } catch (err) {
    if (err.code !== 'ENOENT') console.warn('[store] 无法读取配置文件:', err.message);
  }
}

function saveStore() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = `${STORE_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ version: 1, vaults }, null, 2));
  fs.renameSync(tmp, STORE_FILE);
}

function loadProgressStore() {
  try {
    const raw = JSON.parse(fs.readFileSync(PROGRESS_FILE, 'utf8'));
    if (raw && typeof raw === 'object' && raw.vaults && typeof raw.vaults === 'object') {
      progressStore = { version: 1, vaults: raw.vaults };
    }
  } catch (err) {
    if (err.code !== 'ENOENT') console.warn('[progress] 无法读取阅读进度:', err.message);
  }
}

function saveProgressStore() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = `${PROGRESS_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(progressStore));
  fs.renameSync(tmp, PROGRESS_FILE);
}

function clamp01(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.min(1, Math.max(0, n));
}

/* ------------------------------------------------------------------ */
/* 扫描 HTML 笔记                                                      */
/* ------------------------------------------------------------------ */

/** @type {Map<string, {files:any[],truncated:boolean,at:number,missing:boolean}>} */
const scanCache = new Map();

async function scanVault(vault, { force = false } = {}) {
  const cached = scanCache.get(vault.id);
  if (!force && cached && Date.now() - cached.at < SCAN_TTL) return cached;

  const result = { files: [], truncated: false, at: Date.now(), missing: false };
  try {
    const stat = await fsp.stat(vault.path);
    if (!stat.isDirectory()) throw new Error('not a directory');
  } catch {
    result.missing = true;
    scanCache.set(vault.id, result);
    return result;
  }

  const queue = [{ abs: vault.path, rel: '' }];
  while (queue.length && result.files.length < MAX_NOTES) {
    const { abs, rel } = queue.pop();
    let entries;
    try {
      entries = await fsp.readdir(abs, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const childAbs = path.join(abs, entry.name);
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) queue.push({ abs: childAbs, rel: childRel });
        continue;
      }
      if (!NOTE_EXT.has(path.extname(entry.name).toLowerCase())) continue;
      if (!entry.isFile() && !entry.isSymbolicLink()) continue;
      try {
        const stat = await fsp.stat(childAbs);
        if (!stat.isFile()) continue;
        result.files.push({
          path: childRel,
          name: entry.name,
          dir: rel,
          kind: noteKind(entry.name),
          size: stat.size,
          mtime: Math.round(stat.mtimeMs),
        });
      } catch {
        /* 忽略读取失败的文件 */
      }
      if (result.files.length >= MAX_NOTES) {
        result.truncated = true;
        break;
      }
    }
  }

  result.files.sort((a, b) => collator.compare(a.path, b.path));
  scanCache.set(vault.id, result);
  return result;
}

async function decorateVault(vault) {
  const scan = await scanVault(vault);
  return {
    id: vault.id,
    name: vault.name,
    path: vault.path,
    addedAt: vault.addedAt,
    exists: !scan.missing,
    noteCount: scan.files.length,
    truncated: scan.truncated,
  };
}

/** 校验相对路径确实位于知识库内，并返回规范化的相对路径与类型。 */
async function resolveVaultFile(vault, relPath) {
  if (typeof relPath !== 'string' || !relPath) throw new HttpError(400, '缺少文件路径');
  const segments = relPath.split('/');
  if (segments.some((s) => !s || s === '.' || s === '..' || s.includes('\\') || s.includes('\0'))) {
    throw new HttpError(400, '非法的文件路径');
  }
  let rootReal;
  let real;
  try {
    rootReal = await fsp.realpath(vault.path);
    real = await fsp.realpath(path.resolve(rootReal, ...segments));
  } catch {
    throw new HttpError(404, '文件不存在');
  }
  if (real !== rootReal && !real.startsWith(rootReal + path.sep)) {
    throw new HttpError(403, '禁止访问知识库之外的文件');
  }
  const stat = await fsp.stat(real);
  if (!stat.isFile()) throw new HttpError(404, '文件不存在');
  const ext = path.extname(real).toLowerCase();
  if (!NOTE_EXT.has(ext)) throw new HttpError(400, '只能记录 HTML / PDF 的阅读位置');
  return {
    rel: path.relative(rootReal, real).split(path.sep).join('/'),
    kind: PDF_EXT.has(ext) ? 'pdf' : 'html',
  };
}

/** 只返回当前仍存在的笔记对应的进度，并找出最近阅读的一篇。 */
function progressForVault(vault, files) {
  const stored = progressStore.vaults[vault.path];
  const progress = {};
  let lastPath = null;
  let lastAt = 0;
  if (!stored || !stored.entries) return { progress, lastPath };
  const present = new Set(files.map((file) => file.path));
  for (const [rel, entry] of Object.entries(stored.entries)) {
    if (!present.has(rel) || !entry || typeof entry !== 'object') continue;
    progress[rel] = entry;
    if (Number(entry.updatedAt) > lastAt) {
      lastAt = Number(entry.updatedAt);
      lastPath = rel;
    }
  }
  return { progress, lastPath };
}

async function addVault(inputPath, name) {
  const abs = expandUserPath(inputPath);
  let stat;
  try {
    stat = await fsp.stat(abs);
  } catch {
    throw new HttpError(400, `找不到这个文件夹：${abs}`);
  }
  if (!stat.isDirectory()) throw new HttpError(400, '请选择一个文件夹，而不是文件');

  const real = await fsp.realpath(abs);
  const existing = vaults.find((v) => v.path === real);
  if (existing) throw new HttpError(409, '这个文件夹已经添加过了');

  const vault = {
    id: crypto.randomBytes(4).toString('hex'),
    name: (typeof name === 'string' && name.trim()) || path.basename(real) || real,
    path: real,
    addedAt: new Date().toISOString(),
  };
  vaults.push(vault);
  saveStore();
  scanCache.delete(vault.id);
  return vault;
}

/* ------------------------------------------------------------------ */
/* 文件响应                                                            */
/* ------------------------------------------------------------------ */

const MIME = {
  '.html': 'text/html',
  '.htm': 'text/html',
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.json': 'application/json',
  '.map': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.bmp': 'image/bmp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.md': 'text/plain',
  '.xml': 'application/xml',
  '.wasm': 'application/wasm',
  '.zip': 'application/zip',
};

const TEXTUAL = new Set([
  'text/css',
  'text/javascript',
  'application/json',
  'application/xml',
  'image/svg+xml',
  'text/plain',
]);

async function detectHtmlCharset(filePath) {
  let handle;
  try {
    handle = await fsp.open(filePath, 'r');
    const buffer = Buffer.alloc(4096);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) return 'utf-8';
    const head = buffer.subarray(0, bytesRead).toString('latin1');
    const match = /<meta[^>]+charset\s*=\s*["']?\s*([a-z0-9_-]+)/i.exec(head);
    if (match) return match[1].toLowerCase();
    return 'utf-8';
  } catch {
    return 'utf-8';
  } finally {
    if (handle) await handle.close().catch(() => {});
  }
}

function parseRangeHeader(header, size) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(String(header).trim());
  if (!match) return null;
  let start = match[1] === '' ? null : Number(match[1]);
  let end = match[2] === '' ? null : Number(match[2]);
  if (start === null && end === null) return null;
  if (start === null) {
    start = Math.max(0, size - end);
    end = size - 1;
  } else if (end === null || end >= size) {
    end = size - 1;
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= size) {
    return { invalid: true };
  }
  return { start, end };
}

async function sendFile(req, res, filePath, { noStore = false, cacheControl = null } = {}) {
  let stat;
  try {
    stat = await fsp.stat(filePath);
  } catch {
    throw new HttpError(404, '文件不存在');
  }
  if (!stat.isFile()) throw new HttpError(404, '找不到这个文件');

  const ext = path.extname(filePath).toLowerCase();
  const isHtml = HTML_EXT.has(ext);
  let type = MIME[ext] || 'application/octet-stream';
  if (isHtml) {
    type = `text/html; charset=${await detectHtmlCharset(filePath)}`;
  } else if (TEXTUAL.has(type)) {
    type = `${type}; charset=utf-8`;
  }

  const headers = {
    'Content-Type': type,
    'Last-Modified': stat.mtime.toUTCString(),
    'Cache-Control': cacheControl || (noStore ? 'no-store' : 'no-cache'),
    'Accept-Ranges': 'bytes',
    'X-Content-Type-Options': 'nosniff',
  };

  // PDF 阅读器和大文件会使用 Range 请求，支持它可以让翻页 / 拖动进度更顺畅。
  const range = req.headers.range ? parseRangeHeader(req.headers.range, stat.size) : null;
  if (range && range.invalid) {
    res.writeHead(416, { ...headers, 'Content-Range': `bytes */${stat.size}`, 'Content-Length': 0 });
    res.end();
    return;
  }

  if (range) {
    const length = range.end - range.start + 1;
    res.writeHead(206, {
      ...headers,
      'Content-Range': `bytes ${range.start}-${range.end}/${stat.size}`,
      'Content-Length': length,
    });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    fs.createReadStream(filePath, { start: range.start, end: range.end })
      .on('error', () => res.destroy())
      .pipe(res);
    return;
  }

  res.writeHead(200, {
    ...headers,
    'Content-Length': stat.size,
  });
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  fs.createReadStream(filePath)
    .on('error', () => res.destroy())
    .pipe(res);
}

/** 提供 public/vendor 下的前端依赖（PDF.js 等）。 */
async function serveVendorFile(req, res, pathname) {
  if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, '不支持的请求方法');
  let rel;
  try {
    rel = decodeURIComponent(pathname.slice('/vendor/'.length));
  } catch {
    throw new HttpError(400, '路径编码有误');
  }
  if (!rel || rel.includes('\0')) throw new HttpError(404, '文件不存在');

  let rootReal;
  let targetReal;
  try {
    rootReal = await fsp.realpath(VENDOR_DIR);
    targetReal = await fsp.realpath(path.resolve(VENDOR_DIR, rel));
  } catch {
    throw new HttpError(404, '文件不存在');
  }
  if (targetReal !== rootReal && !targetReal.startsWith(rootReal + path.sep)) {
    throw new HttpError(404, '文件不存在');
  }
  await sendFile(req, res, targetReal, { cacheControl: 'public, max-age=3600' });
}

/** 把 /v/<id>/<相对路径> 映射到知识库内的真实文件，并防止越界访问。 */
async function serveVaultFile(req, res, pathname) {
  const rest = pathname.slice('/v/'.length);
  const slash = rest.indexOf('/');
  if (slash < 1) throw new HttpError(404, '缺少文件路径');

  let id;
  let segments;
  try {
    id = decodeURIComponent(rest.slice(0, slash));
    segments = rest
      .slice(slash + 1)
      .split('/')
      .map((segment) => decodeURIComponent(segment));
  } catch {
    throw new HttpError(400, '路径编码有误');
  }
  if (!segments.length || segments.some((s) => !s || s === '.' || s === '..' || s.includes('/') || s.includes('\0'))) {
    throw new HttpError(400, '非法的文件路径');
  }

  const vault = vaults.find((v) => v.id === id);
  if (!vault) throw new HttpError(404, '知识库不存在');

  let rootReal;
  let targetReal;
  try {
    rootReal = await fsp.realpath(vault.path);
    targetReal = await fsp.realpath(path.resolve(rootReal, ...segments));
  } catch {
    throw new HttpError(404, '文件不存在');
  }
  if (targetReal !== rootReal && !targetReal.startsWith(rootReal + path.sep)) {
    throw new HttpError(403, '禁止访问知识库之外的文件');
  }
  await sendFile(req, res, targetReal);
}

/* ------------------------------------------------------------------ */
/* API                                                                 */
/* ------------------------------------------------------------------ */

async function getAllVaultViews() {
  return Promise.all(vaults.map((vault) => decorateVault(vault)));
}

const BROWSE_LIMIT = 400;

/** 供远程添加知识库使用的目录浏览接口（只返回文件夹，不返回文件内容）。 */
async function browseDirectory(input) {
  const target = typeof input === 'string' && input.trim() ? expandUserPath(input) : os.homedir();
  let real;
  try {
    real = await fsp.realpath(target);
  } catch {
    throw new HttpError(404, `找不到这个路径：${target}`);
  }
  const stat = await fsp.stat(real);
  if (!stat.isDirectory()) throw new HttpError(400, '这个路径不是文件夹');

  let entries;
  try {
    entries = await fsp.readdir(real, { withFileTypes: true });
  } catch {
    throw new HttpError(403, '没有权限读取这个文件夹');
  }

  const registered = new Map(vaults.map((vault) => [vault.path, vault.id]));
  const dirs = [];
  let noteCount = 0;

  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const child = path.join(real, entry.name);
      dirs.push({ name: entry.name, path: child, added: registered.has(child) });
    } else if (NOTE_EXT.has(path.extname(entry.name).toLowerCase())) {
      noteCount += 1;
    }
  }
  dirs.sort((a, b) => collator.compare(a.name, b.name));

  return {
    path: real,
    name: path.basename(real) || real,
    parent: path.dirname(real) === real ? null : path.dirname(real),
    home: os.homedir(),
    noteCount,
    alreadyAdded: registered.get(real) || null,
    entries: dirs.slice(0, BROWSE_LIMIT),
    truncated: dirs.length > BROWSE_LIMIT,
  };
}

function revealInFileManager(target) {
  return new Promise((resolve, reject) => {
    if (process.platform === 'darwin') {
      execFile('open', ['-R', target], (err) => (err ? reject(new HttpError(500, '无法在 Finder 中显示')) : resolve()));
    } else if (process.platform === 'win32') {
      execFile('explorer', ['/select,', target], (err) => (err ? reject(new HttpError(500, '无法在资源管理器中显示')) : resolve()));
    } else {
      execFile('xdg-open', [path.dirname(target)], (err) => (err ? reject(new HttpError(500, '无法打开文件管理器')) : resolve()));
    }
  });
}

async function handleApi(req, res, url) {
  const method = req.method || 'GET';
  const segments = url.pathname.split('/').filter(Boolean); // ["api", ...]

  if (method === 'GET' && url.pathname === '/api/state') {
    const views = await getAllVaultViews();
    const demoReal = await fsp.realpath(DEMO_DIR).catch(() => null);
    return sendJSON(res, 200, {
      vaults: views,
      demoAvailable: Boolean(demoReal) && !vaults.some((v) => v.path === demoReal),
    });
  }

  if (method === 'POST' && url.pathname === '/api/vaults') {
    const body = await readBody(req);
    const vault = await addVault(body.path, body.name);
    return sendJSON(res, 201, { vault: await decorateVault(vault) });
  }

  if (method === 'POST' && url.pathname === '/api/demo') {
    const demoReal = await fsp.realpath(DEMO_DIR).catch(() => null);
    if (!demoReal) throw new HttpError(404, '示例知识库不存在');
    const existing = vaults.find((v) => v.path === demoReal);
    if (existing) return sendJSON(res, 200, { vault: await decorateVault(existing) });
    const vault = await addVault(demoReal, '示例知识库');
    return sendJSON(res, 201, { vault: await decorateVault(vault) });
  }

  if (method === 'GET' && url.pathname === '/api/browse') {
    const data = await withTimeout(
      browseDirectory(url.searchParams.get('path')),
      BROWSE_TIMEOUT,
      '读取超时：macOS 可能正在等待隐私权限确认。若笔记位于「桌面 / 文稿 / 下载」，请给 node 授予「完全磁盘访问权限」，或把笔记放到其他目录。',
    );
    return sendJSON(res, 200, data);
  }

  if (method === 'PUT' && url.pathname === '/api/progress') {
    const body = await readBody(req);
    const vault = vaults.find((v) => v.id === body.vaultId);
    if (!vault) throw new HttpError(404, '知识库不存在');
    const { rel, kind } = await resolveVaultFile(vault, body.path);

    const store = progressStore.vaults[vault.path] || (progressStore.vaults[vault.path] = { entries: {} });
    if (!store.entries || typeof store.entries !== 'object') store.entries = {};
    const now = Date.now();
    const previous = store.entries[rel] && typeof store.entries[rel] === 'object'
      ? store.entries[rel]
      : { kind, page: 1, offsetRatio: 0, scrollRatio: 0, updatedAt: now };

    if (body.visit) {
      previous.kind = kind;
      previous.updatedAt = now;
    } else if (kind === 'pdf') {
      const page = Math.floor(Number(body.page));
      previous.kind = 'pdf';
      previous.page = Number.isFinite(page) && page > 0 ? Math.min(page, 100000) : 1;
      previous.offsetRatio = clamp01(body.offsetRatio);
      previous.scrollRatio = 0;
      previous.updatedAt = now;
    } else {
      previous.kind = 'html';
      previous.scrollRatio = clamp01(body.scrollRatio);
      previous.page = 1;
      previous.offsetRatio = 0;
      previous.updatedAt = now;
    }

    store.entries[rel] = previous;
    saveProgressStore();
    return sendJSON(res, 200, { ok: true, entry: previous });
  }

  if (method === 'POST' && url.pathname === '/api/reveal') {
    const body = await readBody(req);
    const vault = vaults.find((v) => v.id === body.vaultId);
    if (!vault) throw new HttpError(404, '知识库不存在');
    let target = vault.path;
    if (body.path) {
      const segments = String(body.path).split('/');
      if (segments.some((s) => !s || s === '.' || s === '..' || s.includes('\0'))) {
        throw new HttpError(400, '非法的文件路径');
      }
      const rootReal = await fsp.realpath(vault.path);
      const real = await fsp.realpath(path.resolve(rootReal, ...segments)).catch(() => null);
      if (!real || (real !== rootReal && !real.startsWith(rootReal + path.sep))) {
        throw new HttpError(404, '文件不存在');
      }
      target = real;
    }
    await revealInFileManager(target);
    return sendJSON(res, 200, { ok: true });
  }

  if (segments[0] === 'api' && segments[1] === 'vaults' && segments[2]) {
    const id = decodeURIComponent(segments[2]);
    const vault = vaults.find((v) => v.id === id);
    if (!vault) throw new HttpError(404, '知识库不存在');

    if (method === 'GET' && segments[3] === 'files' && !segments[4]) {
      const force = url.searchParams.get('refresh') === '1';
      const scan = await scanVault(vault, { force });
      const { progress, lastPath } = progressForVault(vault, scan.files);
      return sendJSON(res, 200, {
        vault: { id: vault.id, name: vault.name, path: vault.path },
        files: scan.files,
        truncated: scan.truncated,
        scannedAt: scan.at,
        missing: scan.missing,
        progress,
        lastPath,
      });
    }

    if (method === 'PATCH' && !segments[3]) {
      const body = await readBody(req);
      const name = typeof body.name === 'string' ? body.name.trim() : '';
      if (!name) throw new HttpError(400, '名称不能为空');
      if (name.length > 80) throw new HttpError(400, '名称不能超过 80 个字符');
      vault.name = name;
      saveStore();
      return sendJSON(res, 200, { vault: await decorateVault(vault) });
    }

    if (method === 'DELETE' && !segments[3]) {
      vaults = vaults.filter((v) => v.id !== id);
      saveStore();
      scanCache.delete(id);
      return sendJSON(res, 200, { ok: true });
    }
  }

  throw new HttpError(404, '接口不存在');
}

/* ------------------------------------------------------------------ */
/* 静态页面                                                            */
/* ------------------------------------------------------------------ */

const PUBLIC_FILES = new Map([
  ['/', 'index.html'],
  ['/index.html', 'index.html'],
  ['/app.js', 'app.js'],
  ['/styles.css', 'styles.css'],
  ['/favicon.svg', 'favicon.svg'],
]);

/* ------------------------------------------------------------------ */
/* 服务器                                                              */
/* ------------------------------------------------------------------ */

const server = http.createServer(async (req, res) => {
  let url = null;
  try {
    url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);

    if (req.method !== 'GET' && req.method !== 'HEAD') checkOrigin(req);

    if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
    if (url.pathname.startsWith('/v/')) return await serveVaultFile(req, res, url.pathname);
    if (url.pathname.startsWith('/vendor/')) return await serveVendorFile(req, res, url.pathname);

    const file = PUBLIC_FILES.get(url.pathname);
    if (file && (req.method === 'GET' || req.method === 'HEAD')) {
      return await sendFile(req, res, path.join(PUBLIC_DIR, file), { noStore: true });
    }
    throw new HttpError(404, '页面不存在');
  } catch (err) {
    const status = err instanceof HttpError ? err.status : 500;
    if (status === 504) console.warn('[timeout]', err.message);
    else if (status >= 500) console.error('[error]', err);
    if (res.headersSent) {
      res.destroy();
      return;
    }
    if (url && url.pathname.startsWith('/api/')) {
      sendJSON(res, status, { error: err.message || '服务器内部错误' });
    } else {
      res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(err.message || '服务器内部错误');
    }
  }
});

loadStore();
loadProgressStore();

server.listen(PORT, HOST, () => {
  const urls = [`http://localhost:${PORT}`];
  if (HOST === '0.0.0.0' || HOST === '::') {
    for (const list of Object.values(os.networkInterfaces())) {
      for (const item of list || []) {
        if (item.family === 'IPv4' && !item.internal) urls.push(`http://${item.address}:${PORT}`);
      }
    }
  }
  console.log('');
  console.log('  HTML Vault · 本地 HTML 知识库');
  console.log('  ─────────────────────────────────');
  for (const u of urls) console.log(`  → ${u}`);
  console.log(`  数据文件：${STORE_FILE}`);
  console.log('');
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`\n  端口 ${PORT} 已被占用，可用 PORT=7799 npm start 换一个端口。\n`);
  } else {
    console.error(err);
  }
  process.exit(1);
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 800).unref();
  });
}
