import { CONFIG, defaultRoom } from './config.js?v=20261207s';
import { hashPassword, normalizeUser } from './chat.js?v=20261207s';
import { dmFolder, dmFile, pointerOf, parsePointer } from './dm.js?v=20261207s';

function bytesToBase64(bytes) {
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

function base64ToBytes(b64) {
  const clean = String(b64 || '').replace(/\s/g, '');
  const bin = atob(clean);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

export function utf8ToBase64(str) { return bytesToBase64(new TextEncoder().encode(str)); }
export function base64ToUtf8(b64) { return new TextDecoder().decode(base64ToBytes(b64)); }

export async function fileToBase64(file) {
  const buf = new Uint8Array(await file.arrayBuffer());
  return bytesToBase64(buf);
}

function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

/* ===== 读取缓存：ETag 条件请求 =====
 * 同一份文件第二次读取时带 If-None-Match，服务端内容没变会返回 304，
 * 直接复用内存里的上一份结果：省流量、省 API 配额，轮询也更快。
 * 服务端不暴露 ETag 时（浏览器 CORS 未放行该头）自动退化为普通请求。 */
const READ_CACHE_MAX = 60;             // 最多缓存 60 份
const READ_CACHE_MAX_CHARS = 200000;   // 单份超过约 200KB 的不留在内存
const readCache = new Map();

function tooLargeToCache(value) {
  if (!value) return false;
  if (typeof value === 'string') return value.length > READ_CACHE_MAX_CHARS;
  if (typeof value.text === 'string') return value.text.length > READ_CACHE_MAX_CHARS;
  return false;
}

function readCacheGet(key) {
  const hit = readCache.get(key);
  if (!hit) return null;
  // 命中后挪到队尾，队首即最久未使用
  readCache.delete(key);
  readCache.set(key, hit);
  return hit;
}

function readCacheSet(key, etag, value) {
  if (!etag || value === null || value === undefined) return;
  if (tooLargeToCache(value)) return;
  readCache.delete(key);
  readCache.set(key, { etag, value });
  while (readCache.size > READ_CACHE_MAX) {
    readCache.delete(readCache.keys().next().value);
  }
}

// 并发受限的 map：最多同时跑 limit 个任务，结果顺序与输入一致
async function mapLimit(items, limit, worker) {
  const list = Array.from(items || []);
  const out = new Array(list.length);
  let cursor = 0;
  const runner = async () => {
    while (cursor < list.length) {
      const index = cursor;
      cursor += 1;
      out[index] = await worker(list[index], index);
    }
  };
  const runners = Math.max(1, Math.min(limit || 1, list.length));
  await Promise.all(Array.from({ length: runners }, runner));
  return out;
}

const MIME_BY_EXT = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
  webp: 'image/webp', bmp: 'image/bmp', svg: 'image/svg+xml', avif: 'image/avif',
  ico: 'image/x-icon', heic: 'image/heic',
  mp4: 'video/mp4', webm: 'video/webm', ogg: 'video/ogg', mov: 'video/quicktime',
  m4v: 'video/x-m4v', mkv: 'video/x-matroska',
  mp3: 'audio/mpeg', wav: 'audio/wav', flac: 'audio/flac', aac: 'audio/aac',
  m4a: 'audio/mp4', opus: 'audio/opus',
  pdf: 'application/pdf', txt: 'text/plain;charset=utf-8', md: 'text/markdown;charset=utf-8',
  json: 'application/json', zip: 'application/zip', rar: 'application/vnd.rar',
  '7z': 'application/x-7z-compressed'
};

export function guessMime(path) {
  const ext = (String(path || '').toLowerCase().match(/\.([a-z0-9]+)$/) || [])[1] || '';
  return MIME_BY_EXT[ext] || 'application/octet-stream';
}

/**
 * 仓库访问基类：把「读/写/删除文件」抽象成一层，GitHub 与 Gitee 各自实现底层，
 * 上层账号、消息、附件、永久存放区的逻辑完全共用。
 */
/* ===== 网络超时：弱网下让请求尽快失败并重试，而不是一直挂着 ===== */
const READ_TIMEOUT = 20000;
const WRITE_TIMEOUT = 90000;

function isNetworkError(err) {
  if (!err) return false;
  const name = String(err.name || '');
  const msg = String(err.message || '');
  return name === 'AbortError' || name === 'TypeError'
    || /Failed to fetch|NetworkError|network error|Load failed|aborted/i.test(msg);
}

function fetchWithTimeout(url, opts = {}, ms = READ_TIMEOUT) {
  const ctrl = (typeof AbortController === 'function') ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => {
    try { ctrl.abort(); } catch {}
  }, ms) : null;
  const options = ctrl ? { ...opts, signal: ctrl.signal } : opts;
  return fetch(url, options).finally(() => { if (timer) clearTimeout(timer); });
}

export class RepoAPI {
  constructor(token, room, branch) {
    const target = room || defaultRoom();
    this.token = token;
    this.room = target;
    this.provider = target.provider || 'github';
    this.owner = target.owner;
    this.repo = target.repo;
    this.branch = branch || target.branch || 'main';
    // 消息目录：普通聊天室用 chat/messages，单独聊天室用 chat/dm/<两人标记>
    this.messagesDir = target.messagesDir || CONFIG.messagesDir;
    this._shaCache = new Map();   // path -> 最新 sha，省掉“先读再写”的一次往返
    this._dayCache = new Map();   // path -> 已解析的消息数组
    this._writeChain = Promise.resolve();
  }

  // ===== 由子类实现的底层能力 =====
  async getUser() { throw new Error('未实现'); }
  async getTokenScopes() { return []; }
  async getRepo() { throw new Error('未实现'); }
  async listDir() { return []; }
  async getFile() { return null; }
  async getRawText() { return null; }
  async getBlob() { throw new Error('未实现'); }
  async putFile() { throw new Error('未实现'); }
  async deleteFile() { throw new Error('未实现'); }

  // ===== 通用写入（带 sha 冲突重试）=====
  /**
   * @param {{isNew?: boolean}} opts isNew 表示路径一定是新的（如附件按消息 id 存放），
   *        这时可以先直接写，省掉一次 GET；写失败再回查 sha 重试。
   */
  async putFileSafe(path, base64Content, message, opts = {}) {
    let lastErr = null;
    let knownSha = opts.sha || this._shaCache.get(path);
    const isNew = !!opts.isNew;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      // 已知 sha（或确认是新文件）就直接写，省一次 GET
      let existing = null;
      // 新文件先直接写；已知文件第一次仍要取 sha（保证覆盖写不失败）
      if (!knownSha && (attempt > 0 || !isNew)) {
        try { existing = await this.getFile(path); } catch {}
      }
      try {
        const res = await this.putFile(path, base64Content, message,
          knownSha || (existing ? existing.sha : undefined));
        this._rememberSha(path, res);
        return res;
      } catch (err) {
        lastErr = err;
        const text = String((err && err.message) || '');
        const retryable = err.status === 409 || err.status === 422 || /sha/i.test(text)
          || (err.status === 400 && /已存在|exist/i.test(text));
        if (retryable) {
          knownSha = null;
          this._shaCache.delete(path);
          if (attempt < 3) { await sleep(300 * (attempt + 1)); continue; }
        }
        if (attempt < 2 && (isNetworkError(err) || (err.status >= 500))) {
          await sleep(400 * (attempt + 1));
          continue;
        }
        throw err;
      }
    }
    throw lastErr;
  }

  /** 记住写回后的 sha，下一次追加不用再 GET */
  _rememberSha(path, res) {
    const sha = res && res.content && res.content.sha;
    if (sha) this._shaCache.set(path, sha);
    else this._shaCache.delete(path);
  }

  async removeFile(path) {
    if (!path) return;
    try {
      const file = await this.getFile(path);
      if (file) await this.deleteFile(path, `remove: ${path.split('/').pop()}`, file.sha);
    } catch {}
  }

  // ===== 账号 =====
  async loadUsers() {
    const file = await this.getFile(CONFIG.usersFile);
    if (!file || !file.text) return [];
    try {
      const arr = JSON.parse(file.text);
      return Array.isArray(arr) ? arr.map(normalizeUser).filter(Boolean) : [];
    } catch { return []; }
  }

  async saveUsers(users) {
    const content = utf8ToBase64(JSON.stringify(users, null, 2));
    await this.putFileSafe(CONFIG.usersFile, content, `accounts: update (${users.length})`);
  }

  async updateUser(username, patch) {
    const users = await this.loadUsers();
    const rec = users.find((u) => u.username.toLowerCase() === String(username).toLowerCase());
    if (!rec) throw new Error('用户不存在');
    Object.assign(rec, patch || {});
    await this.saveUsers(users);
    return rec;
  }

  async register(username, password) {
    const users = await this.loadUsers();
    if (users.some((u) => u.username.toLowerCase() === username.toLowerCase())) {
      throw new Error('该用户名已被注册');
    }
    const passwordHash = await hashPassword(password, CONFIG.passwordSalt);
    users.push({ username, passwordHash, token: this.token, createdAt: new Date().toISOString() });
    await this.saveUsers(users);
    return { username };
  }

  async login(username, password) {
    const users = await this.loadUsers();
    const rec = users.find((u) => u.username.toLowerCase() === String(username).toLowerCase());
    if (!rec) throw new Error('用户不存在，请先注册');
    const hash = await hashPassword(password, CONFIG.passwordSalt);
    if (hash !== rec.passwordHash) throw new Error('用户名或密码不正确');
    if (this.token && rec.token !== this.token) {
      rec.token = this.token;
      try { await this.saveUsers(users); } catch {}
    }
    return rec;
  }

  // ===== 统一读取：ETag 条件请求 + 内存复用 =====
  // parse(res) 负责把响应体变成结果；结果连同 ETag 一起缓存，
  // 下次内容未变时服务端只回 304，不再重复下载。
  async fetchRead(url, accept, label, parse) {
    const cacheKey = `${this.provider}:${this.owner}/${this.repo}@${this.branch}|${url}|${accept || ''}`;
    const hit = readCacheGet(cacheKey);
    const headers = this.headers(accept ? { Accept: accept } : {});
    if (hit) headers['If-None-Match'] = hit.etag;
    let res;
    try {
      res = await fetchWithTimeout(url, { cache: 'no-store', headers }, READ_TIMEOUT);
    } catch (err) {
      if (hit) return hit.value;   // 网络抖动时用上次结果兜底
      throw err;
    }
    if (hit && res.status === 304) return hit.value;
    if (res.status === 404) {
      readCache.delete(cacheKey);
      return null;
    }
    if (!res.ok) {
      const err = new Error(`${label} (${res.status})`);
      err.status = res.status;
      throw err;
    }
    const value = await parse(res);
    readCacheSet(cacheKey, res.headers.get('ETag'), value);
    return value;
  }

  // ===== 消息 =====
  async loadRecentMessages(days) {
    const files = await this.listDir(this.messagesDir);
    const names = files
      .filter((f) => f.type === 'file' && f.name.endsWith('.json'))
      .map((f) => f.name)
      .sort();
    const recent = names.slice(-days);
    // 最近几天并发读取（最多 3 个），单天失败不影响整体
    const texts = await mapLimit(recent, 3, async (name) => {
      try { return await this.getRawText(`${this.messagesDir}/${name}`); } catch { return null; }
    });
    const all = [];
    for (const text of texts) {
      if (!text) continue;
      try {
        const arr = JSON.parse(text);
        if (Array.isArray(arr)) all.push(...arr);
      } catch {}
    }
    return all;
  }

  /**
   * 追加/更新一条消息（按 id 覆盖，方便“先发文字、后补附件”）。
   * 弱网优化：sha 缓存命中时只发一次 PUT，省掉“先 GET 再 PUT”的往返。
   */
  async appendMessage(day, msg) {
    const path = `${this.messagesDir}/${day}.json`;
    let lastErr = null;
    let file = null;

    for (let attempt = 0; attempt < 4; attempt += 1) {
      const cachedSha = this._shaCache.get(path);
      if (!file && !cachedSha) {
        try { file = await this.getFile(path); } catch {}
      }
      let arr = this._dayCache.get(path);
      if ((!arr || attempt > 0) && file && file.text) {
        arr = null;
        try {
          const parsed = JSON.parse(file.text);
          if (Array.isArray(parsed)) arr = parsed;
        } catch {}
      }
      if (!Array.isArray(arr)) arr = [];

      const next = arr.slice();
      const idx = next.findIndex((m) => m && m.id === msg.id);
      if (idx >= 0) next[idx] = { ...next[idx], ...msg };
      else next.push(msg);
      const content = utf8ToBase64(JSON.stringify(next, null, 2));

      try {
        const res = await this.putFile(path, content, `chat: ${day} · ${msg.author}`,
          file ? file.sha : cachedSha);
        this._dayCache.set(path, next);
        this._rememberSha(path, res);
        if (!this._shaCache.get(path) && res && res.content && res.content.sha) {
          this._shaCache.set(path, res.content.sha);
        }
        return;
      } catch (err) {
        lastErr = err;
        const text = String((err && err.message) || '');
        const retryable = err.status === 409 || err.status === 422 || /sha/i.test(text);
        if (retryable) {
          file = null;
          this._shaCache.delete(path);
          this._dayCache.delete(path);
          if (attempt < 3) { await sleep(250 * (attempt + 1)); continue; }
        }
        if (this._shaCache.get(path) && attempt < 2) {
          // 别人刚写过：清掉缓存重来一次
          this._shaCache.delete(path);
          this._dayCache.delete(path);
          file = null;
          await sleep(200);
          continue;
        }
        if (attempt < 2 && (isNetworkError(err) || (err.status >= 500))) {
          await sleep(500 * (attempt + 1));   // 弱网：快速重试，别让用户等
          continue;
        }
        throw err;
      }
    }
    throw lastErr;
  }

  /* ===== 单独聊天室（两人私聊）=====
   * dm/<发起人>/<接收人>.json  = 记录本体（from/to/messages）
   * dm/<接收人>/<发起人>.json  = 定位文件，内容就是上面那条路径
   */

  /** 列某人文件夹里的文件名（文件夹不存在返回空，不报错） */
  async listDmFolder(user) {
    try {
      const list = await this.listDir(dmFolder(user));
      return list.filter((x) => x && x.type === 'file').map((x) => x.name);
    } catch {
      return [];
    }
  }

  async readDmFile(user, peer) {
    try {
      const file = await this.getFile(dmFile(user, peer));
      if (!file) return null;
      return { sha: file.sha, text: file.text || '' };
    } catch (err) {
      if (err && err.status === 404) return null;   // 真的没有
      throw err;                                    // 网络/权限等问题，交给上层判断
    }
  }

  async writeDmFile(user, peer, text, sha) {
    const path = dmFile(user, peer);
    return this.putFileSafe(path, utf8ToBase64(text), `dm: ${user} -> ${peer}`, { isNew: !sha, sha });
  }

  /** 按任意文件名读（兼容别人改过名字的定位文件，比如叫 1） */
  async readDmRaw(user, name) {
    try {
      const file = await this.getFile(`${dmFolder(user)}/${name}`);
      if (!file) return null;
      return { sha: file.sha, text: file.text || '' };
    } catch {
      return null;
    }
  }

  async deleteDmFiles(user, peer) {
    try { await this.removeFile(dmFile(user, peer)); } catch {}
  }

  async removeDmRaw(user, name) {
    try { await this.removeFile(`${dmFolder(user)}/${name}`); } catch {}
  }

  /**
   * 删掉 user 文件夹里与 peer 相关的全部文件：
   * - 名字就叫 <peer>.json 的（记录本体）
   * - 内容是“定位”指向 peer/user 的（比如被改成 1 的那个）
   */
  async removeDmArtifacts(user, peer) {
    const names = await this.listDmFolder(user);
    const norm = (x) => String(x || '').toLowerCase();
    for (const name of names) {
      let related = norm(name) === `${norm(peer)}.json`;
      if (!related) {
        const raw = await this.readDmRaw(user, name);
        const ptr = raw && raw.text ? parsePointer(raw.text) : null;
        if (ptr) related = norm(ptr.owner) === norm(peer) && norm(ptr.peer) === norm(user);
      }
      if (related) await this.removeDmRaw(user, name);
    }
  }

  /** 读取一段私聊的记录（先看自己的，再看对方的） */
  async readDmRecord(meName, peerName) {
    const orNull = async (owner, peer) => {
      const f = await this.readDmFile(owner, peer);
      if (!f) return null;
      try {
        const data = JSON.parse(f.text || '{}');
        if (data && typeof data === 'object' && (data.from || data.to)) {
          if (!Array.isArray(data.messages)) data.messages = [];
          return { owner, peer, sha: f.sha, data };
        }
      } catch {}
      return null;
    };
    return (await orNull(meName, peerName)) || (await orNull(peerName, meName));
  }

  /** 我发起：写记录本 + 给对方写一条定位 */
  async createDm(meName, peerName) {
    const now = new Date().toISOString();
    const data = { from: meName, to: peerName, createdAt: now, messages: [] };
    await this.writeDmFile(meName, peerName, JSON.stringify(data, null, 2));
    const pointer = pointerOf(meName, peerName);
    await this.putFileSafe(dmFile(peerName, meName), utf8ToBase64(pointer), `dm locate: ${peerName} <- ${meName}`, { isNew: true })
      .catch(async () => {
        // 已经存在就覆盖成最新路径
        const exist = await this.readDmFile(peerName, meName);
        if (exist) await this.writeDmFile(peerName, meName, pointer, exist.sha);
      });
    return data;
  }

  /** 往记录里追加一条消息（按 id 去重/覆盖），带一次冲突重试 */
  async appendDmMessage(owner, peer, msg) {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const cur = await this.readDmFile(owner, peer);
      let data = null;
      if (cur) {
        try { data = JSON.parse(cur.text || '{}'); } catch { data = null; }
      }
      if (!data || typeof data !== 'object') {
        data = { from: owner, to: peer, createdAt: new Date().toISOString(), messages: [] };
      }
      if (!Array.isArray(data.messages)) data.messages = [];
      const i = data.messages.findIndex((m) => m && m.id === msg.id);
      if (i >= 0) data.messages[i] = msg; else data.messages.push(msg);
      if (data.messages.length > 2000) data.messages = data.messages.slice(-2000);
      try {
        await this.writeDmFile(owner, peer, JSON.stringify(data, null, 2), cur && cur.sha);
        return data;
      } catch (err) {
        if (err && (err.status === 409 || err.status === 422 || err.status === 404)) continue;
        throw err;
      }
    }
    throw new Error('写入私聊记录失败，请重试');
  }

  /** 退出：记录、两边定位文件、消息里的附件全部删掉 */
  async deleteDmAll(meName, peerName) {
    const stat = { messages: 0, media: 0, files: 0 };
    const rec = await this.readDmRecord(meName, peerName);
    if (rec && rec.data && Array.isArray(rec.data.messages)) {
      stat.messages = rec.data.messages.length;
      for (const m of rec.data.messages) {
        if (m && m.id) {
          try { stat.media += await this.deleteTree(`${CONFIG.mediaDir}/${m.id}`); } catch {}
        }
      }
    }
    await this.removeDmArtifacts(meName, peerName);
    await this.removeDmArtifacts(peerName, meName);
    stat.files = 2;
    return stat;
  }

  async uploadMedia(messageId, file, safeName) {
    const path = `${CONFIG.mediaDir}/${messageId}/${safeName}`;
    const b64 = await fileToBase64(file);
    await this.putFileSafe(path, b64, `media: ${safeName}`, { isNew: true });
    return { path };
  }

  async uploadAvatar(fileName, blob) {
    const path = `${CONFIG.avatarsDir}/${fileName}`;
    await this.putFileSafe(path, await fileToBase64(blob), `avatar: ${fileName}`);
    return path;
  }

  // ===== 永久存放：独立在 vault/ 下，不受聊天清理影响 =====
  async loadVault() {
    const file = await this.getFile(CONFIG.vaultFile);
    if (!file || !file.text) return { categories: [], items: [] };
    try {
      const parsed = JSON.parse(file.text);
      return {
        categories: Array.isArray(parsed && parsed.categories) ? parsed.categories : [],
        items: Array.isArray(parsed && parsed.items) ? parsed.items : []
      };
    } catch { return { categories: [], items: [] }; }
  }

  async saveVault(vault) {
    const payload = {
      categories: Array.isArray(vault && vault.categories) ? vault.categories : [],
      items: Array.isArray(vault && vault.items) ? vault.items : []
    };
    const content = utf8ToBase64(JSON.stringify(payload, null, 2));
    await this.putFileSafe(CONFIG.vaultFile, content, `vault: update (${payload.items.length})`);
  }

  async uploadVaultFile(id, file, safeName) {
    const path = `${CONFIG.vaultDir}/${id}/${safeName}`;
    await this.putFileSafe(path, await fileToBase64(file), `vault: ${safeName}`, { isNew: true });
    return path;
  }

  // Git 不能提交空目录：新建文件夹时写入一个名为 1 的空白文件占位
  async createVaultFolder(categoryId, folderId) {
    const path = `${CONFIG.vaultFoldersDir}/${categoryId}/${folderId}/1`;
    await this.putFileSafe(path, '', `vault: folder ${categoryId}/${folderId}`);
    return path;
  }

  // ===== 定时清空聊天（保留账号与 vault 永久文件）=====
  // cutoffIso 为空则清空全部；否则只删除该时间点之前的消息及其附件
  async purgeChats(cutoffIso) {
    const cutoff = cutoffIso ? new Date(cutoffIso) : null;
    const stat = { messages: 0, files: 0, media: 0 };
    const files = await this.listDir(CONFIG.messagesDir);
    const jsonFiles = files.filter((f) => f.type === 'file' && f.name.endsWith('.json'));
    const keptIds = new Set();
    const removedIds = new Set();

    for (const f of jsonFiles) {
      const path = `${CONFIG.messagesDir}/${f.name}`;
      if (!cutoff) {
        try { await this.deleteFile(path, `cleanup: reset ${f.name}`, f.sha); stat.files += 1; } catch {}
        continue;
      }
      let arr = [];
      try {
        const text = await this.getRawText(path);
        const parsed = JSON.parse(text || '[]');
        if (Array.isArray(parsed)) arr = parsed;
      } catch { continue; }
      const keep = [];
      for (const m of arr) {
        const t = m && m.time ? new Date(m.time) : null;
        const expired = !t || Number.isNaN(t.getTime()) || t < cutoff;
        if (expired) {
          stat.messages += 1;
          if (m && m.id) removedIds.add(m.id);
        } else {
          keep.push(m);
          if (m && m.id) keptIds.add(m.id);
        }
      }
      if (keep.length === arr.length) continue;
      if (!keep.length) {
        try { await this.deleteFile(path, `cleanup: reset ${f.name}`, f.sha); stat.files += 1; } catch {}
        continue;
      }
      try {
        await this.putFileSafe(path, utf8ToBase64(JSON.stringify(keep, null, 2)), `cleanup: trim ${f.name}`);
        stat.files += 1;
      } catch {}
    }

    if (!cutoff) {
      stat.media = await this.deleteTree(CONFIG.mediaDir);
    } else {
      for (const id of removedIds) {
        if (keptIds.has(id)) continue;
        stat.media += await this.deleteTree(`${CONFIG.mediaDir}/${id}`);
      }
    }
    return stat;
  }

  async deleteTree(path) {
    let count = 0;
    let items = [];
    try { items = await this.listDir(path); } catch { return 0; }
    for (const item of items) {
      if (item.type === 'dir') {
        count += await this.deleteTree(item.path || `${path}/${item.name}`);
      } else {
        try {
          await this.deleteFile(item.path || `${path}/${item.name}`, `cleanup: ${item.name}`, item.sha);
          count += 1;
        } catch {}
      }
    }
    return count;
  }
}

export class GitHubAPI extends RepoAPI {
  headers(extra) {
    return {
      Authorization: `Bearer ${this.token}`,
      'X-GitHub-Api-Version': '2022-11-28',
      ...extra
    };
  }

  contentsUrl(path) {
    const enc = String(path).split('/').map(encodeURIComponent).join('/');
    return `https://api.github.com/repos/${this.owner}/${this.repo}/contents/${enc}`;
  }

  async request(url, opts = {}) {
    const method = String((opts && opts.method) || 'GET').toUpperCase();
    const res = await fetchWithTimeout(url, {
      ...opts,
      cache: 'no-store',
      headers: this.headers({ Accept: 'application/vnd.github+json', ...(opts.headers || {}) })
    }, method === 'GET' ? READ_TIMEOUT : WRITE_TIMEOUT);
    if (!res.ok) {
      let message = `请求失败 (${res.status})`;
      try {
        const body = await res.json();
        if (body && body.message) message = body.message;
      } catch {}
      const err = new Error(message);
      err.status = res.status;
      throw err;
    }
    return res;
  }

  async getUser() {
    const res = await this.request('https://api.github.com/user');
    return res.json();
  }

  // 读取当前令牌的权限范围（classic token 的 x-oauth-scopes 头，浏览器可读）
  async getTokenScopes() {
    const res = await this.request('https://api.github.com/user');
    const raw = res.headers.get('x-oauth-scopes');
    if (raw === null) return [];
    return raw.split(',').map((s) => s.trim()).filter(Boolean);
  }

  async getRepo() {
    const res = await this.request(`https://api.github.com/repos/${this.owner}/${this.repo}`);
    return res.json();
  }

  async listDir(path) {
    const data = await this.fetchRead(
      `${this.contentsUrl(path)}?ref=${encodeURIComponent(this.branch)}`,
      'application/vnd.github+json',
      '读取目录失败',
      (res) => res.json()
    );
    return Array.isArray(data) ? data : [];
  }

  async getFile(path) {
    const file = await this.fetchRead(
      `${this.contentsUrl(path)}?ref=${encodeURIComponent(this.branch)}`,
      'application/vnd.github+json',
      '读取文件失败',
      async (res) => {
        const data = await res.json();
        if (!data || data.type !== 'file') return null;
        const text = data.content ? base64ToUtf8(data.content) : '';
        return { sha: data.sha, text, size: data.size };
      }
    );
    return file ? { ...file } : null;
  }

  async getRawText(path) {
    return this.fetchRead(
      `${this.contentsUrl(path)}?ref=${encodeURIComponent(this.branch)}`,
      'application/vnd.github.v3.raw',
      '读取文件失败',
      (res) => res.text()
    );
  }

  async getBlob(path) {
    const res = await fetchWithTimeout(`${this.contentsUrl(path)}?ref=${encodeURIComponent(this.branch)}`, {
      cache: 'no-store',
      headers: this.headers({ Accept: 'application/vnd.github.v3.raw' })
    }, READ_TIMEOUT);
    if (!res.ok) {
      const err = new Error(`读取附件失败 (${res.status})`);
      err.status = res.status;
      throw err;
    }
    return res.blob();
  }

  async putFile(path, base64Content, message, sha) {
    const body = { message, content: base64Content, branch: this.branch };
    if (sha) body.sha = sha;
    const res = await this.request(this.contentsUrl(path), {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    return res.json();
  }

  async deleteFile(path, message, sha) {
    await this.request(this.contentsUrl(path), {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message, sha, branch: this.branch })
    });
  }
}

export class GiteeAPI extends RepoAPI {
  constructor(token, room, branch) {
    super(token, room || defaultRoom(), branch);
    this.apiBase = 'https://gitee.com/api/v5';
  }

  headers(extra) {
    return {
      Authorization: `token ${this.token}`,
      ...extra
    };
  }

  contentsUrl(path) {
    const enc = String(path).split('/').map(encodeURIComponent).join('/');
    return `${this.apiBase}/repos/${this.owner}/${this.repo}/contents/${enc}`;
  }

  async request(url, opts = {}) {
    const method = String((opts && opts.method) || 'GET').toUpperCase();
    const res = await fetchWithTimeout(url, {
      ...opts,
      cache: 'no-store',
      headers: this.headers({ Accept: 'application/json', ...(opts.headers || {}) })
    }, method === 'GET' ? READ_TIMEOUT : WRITE_TIMEOUT);
    if (!res.ok) {
      let message = `请求失败 (${res.status})`;
      try {
        const body = await res.json();
        if (body && body.message) message = body.message;
        else if (body && Array.isArray(body.messages) && body.messages.length) message = body.messages.join('；');
      } catch {}
      const err = new Error(message);
      err.status = res.status;
      throw err;
    }
    return res;
  }

  async getUser() {
    const res = await this.request(`${this.apiBase}/user`);
    return res.json();
  }

  // Gitee 没有 scopes 头，用仓库权限判断是否管理员
  async getTokenScopes() {
    try {
      const repo = await this.getRepo();
      const perm = (repo && repo.permission) || {};
      if (perm.admin) return ['notifications'];
      return perm.push ? ['repo'] : [];
    } catch {
      return [];
    }
  }

  async getRepo() {
    const res = await this.request(`${this.apiBase}/repos/${this.owner}/${this.repo}`);
    return res.json();
  }

  async listDir(path) {
    const clean = String(path || '').replace(/^\/+/, '');
    const url = clean
      ? `${this.contentsUrl(clean)}?ref=${encodeURIComponent(this.branch)}`
      : `${this.apiBase}/repos/${this.owner}/${this.repo}/contents/?ref=${encodeURIComponent(this.branch)}`;
    const data = await this.fetchRead(url, 'application/json', '读取目录失败', (res) => res.json());
    if (!Array.isArray(data)) return [];
    return data.filter((x) => x && !Array.isArray(x));
  }

  // 只取 sha / 大小，不解析内容（大附件不必解码成字符串）
  async getFileMeta(path) {
    const res = await fetchWithTimeout(`${this.contentsUrl(path)}?ref=${encodeURIComponent(this.branch)}`, {
      cache: 'no-store',
      headers: this.headers({ Accept: 'application/json' })
    }, READ_TIMEOUT);
    if (res.status === 404) return null;
    if (!res.ok) {
      const err = new Error(`读取文件失败 (${res.status})`);
      err.status = res.status;
      throw err;
    }
    const data = await res.json();
    if (!data || Array.isArray(data) || data.type !== 'file') return null;
    return { sha: data.sha, size: data.size };
  }

  // 一次请求同时拿到 sha 与内容（原来先取元信息再取内容要发两次）
  async getFile(path) {
    const file = await this.fetchRead(
      `${this.contentsUrl(path)}?ref=${encodeURIComponent(this.branch)}`,
      'application/json',
      '读取文件失败',
      async (res) => {
        const data = await res.json();
        if (!data || Array.isArray(data) || data.type !== 'file') return null;
        const text = data.content ? base64ToUtf8(data.content) : '';
        return { sha: data.sha, text, size: data.size };
      }
    );
    return file ? { ...file } : null;
  }

  async getRawText(path) {
    const file = await this.getFile(path);
    return file ? file.text : null;
  }

  // Gitee 私有仓库的 raw 地址不能带令牌；contents 接口返回的 content 对二进制并不可靠，
  // 所以先取 sha，再用 git/blobs 接口拿完整 base64（无损）
  async getBlob(path) {
    const meta = await this.getFileMeta(path);
    if (!meta || !meta.sha) throw new Error('附件不存在');
    const res = await fetchWithTimeout(`${this.apiBase}/repos/${this.owner}/${this.repo}/git/blobs/${meta.sha}`, {
      cache: 'no-store',
      headers: this.headers({ Accept: 'application/json' })
    }, READ_TIMEOUT);
    if (!res.ok) {
      const err = new Error(`读取附件失败 (${res.status})`);
      err.status = res.status;
      throw err;
    }
    const data = await res.json();
    if (!data || !data.content) throw new Error('附件内容为空');
    return new Blob([base64ToBytes(data.content)], { type: guessMime(path) });
  }

  // Gitee：新建走 POST，更新必须带 sha 走 PUT
  async putFile(path, base64Content, message, sha) {
    const body = {
      access_token: this.token,
      content: base64Content,
      message,
      branch: this.branch
    };
    let method = 'POST';
    if (sha) { body.sha = sha; method = 'PUT'; }
    const res = await this.request(this.contentsUrl(path), {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    try { return await res.json(); } catch { return {}; }
  }

  async deleteFile(path, message, sha) {
    const body = { access_token: this.token, message, sha, branch: this.branch };
    await this.request(this.contentsUrl(path), {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
  }
}

export function createClient(room, token) {
  const target = room || defaultRoom();
  return (target.provider === 'gitee')
    ? new GiteeAPI(token, target)
    : new GitHubAPI(token, target);
}
