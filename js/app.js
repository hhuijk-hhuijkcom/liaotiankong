import { CONFIG, findRoom, defaultRoom, roomMaxFileSize, roomPlatform } from './config.js?v=20261207t';
import { createClient, fileToBase64 } from './api.js?v=20261207t';
import { Session } from './store.js?v=20261207t';
import { loadSettings, saveSettings, DEFAULT_SETTINGS } from './settings.js?v=20261207t';
import { parsePointer } from './dm.js?v=20261207t';
import {
  formatBytes, safeFileName, dayKey, makeId, kindOf, mergeMessages,
  groupByDay, formatTime, formatDayLabel, escapeHtml,
  categoryOf, VAULT_CATEGORIES
} from './chat.js?v=20261207t';
import {
  putMedia, getMedia, hasMedia, deleteMedia, clearMedia,
  mediaStats, listKeys, requestPersistence
} from './media-store.js?v=20261207t';


const $ = (s) => document.querySelector(s);

const room = findRoom(Session.getActiveRoom()) || defaultRoom();
Session.setActiveRoom(room.id);

/* ===== 单独聊天室（两人私聊）=====
 * 地址形如 ?room=xx&dm=1&peer=<对方用户名>
 * 记录在 chat/dm/<发起人>/<接收人>.json，对方文件夹里放一个定位文件指过去。 */
const urlParams = (() => {
  try { return new URL(location.href).searchParams; } catch { return new URLSearchParams(''); }
})();
const dmPeer = (urlParams.get('peer') || '').trim();
const isDm = !!urlParams.get('dm') && !!dmPeer;
const dmFlag = urlParams.get('dm') || '';
/** 记录归谁：进入后按实际存在的文件判定，先假设自己是发起人 */
let dmRecordOwner = '';              // 记录文件在谁名下（发起人）

/** 私聊写入目标：记录在谁的语气下写 */
function dmWriteTarget() {
  const owner = dmRecordOwner || me.username;
  const peer = String(owner).toLowerCase() === String(me.username).toLowerCase() ? dmPeer : me.username;
  return { owner, peer };
}

function apiTarget() { return room; }

function cacheScope() {
  return isDm ? `dm:${dmPeer}` : room.id;
}

let api = null;
let me = null;
let usersMap = new Map();
let usersLoaded = false;
let authMode = 'login';
let pendingFiles = [];
let pollTimer = null;
let lastSerialized = null;
let seenIds = null;
let seenScope = '';
let serverMessages = [];
let pendingMessages = [];
const mediaCache = new Map();          // 内存里的 blob URL（本次会话）
const localUrls = new Map();           // path -> 本机 blob URL（自己上传 / 已缓存）
const queuedPaths = new Set();         // 正在下载的 path，避免重复请求
let stickToBottom = true;              // 是否吸附在消息列表底部
let mediaResizeObserver = null;        // 图片/视频撑高时保持贴底
let toastTimer = null;
let settings = loadSettings();
let replyTarget = null;
// 管理员判定：令牌包含 notifications 权限（仅用于文件管理写操作，不写入前端代码）
let isAdmin = false;

async function detectRole() {
  if (!api) { isAdmin = false; return; }
  try {
    const scopes = await api.getTokenScopes();
    isAdmin = scopes.includes('notifications');
  } catch {
    isAdmin = false;
  }
}

function applyTheme(t) {
  document.documentElement.setAttribute('data-theme', t);
  const icon = document.getElementById('themeIcon');
  const label = document.getElementById('themeLabel');
  const btn = document.getElementById('themeBtn');
  if (icon) icon.textContent = t === 'dark' ? '🌙' : '☀️';
  if (label) label.textContent = t === 'dark' ? '深色' : '浅色';
  if (btn) btn.title = t === 'dark' ? '切换到浅色模式' : '切换到深色模式';
}
function initTheme() {
  const t = Session.getTheme() || (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
  applyTheme(t);
}

function showToast(msg, type = 'info') {
  const el = $('#toast');
  el.textContent = msg;
  el.className = 'toast' + (type === 'info' ? '' : ' ' + type);
  el.classList.remove('is-hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('is-hidden'), 2800);
}

function showAuthError(msg) { $('#authError').textContent = msg || ''; }

function setAuthLoading(on) {
  const b = $('#submitBtn');
  b.disabled = on;
  b.textContent = on ? '请稍候…' : (authMode === 'login' ? '进入聊天室' : '注册并登录');
}

function switchTab(mode) {
  authMode = mode;
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('is-active', t.dataset.tab === mode));
  $('#confirmField').style.display = mode === 'register' ? 'block' : 'none';
  $('#password').setAttribute('autocomplete', mode === 'register' ? 'new-password' : 'current-password');
  $('#submitBtn').textContent = mode === 'login' ? '进入聊天室' : '注册并登录';
  showAuthError('');
}

async function onAuthSubmit(e) {
  e.preventDefault();
  showAuthError('');
  const username = $('#username').value.trim();
  const password = $('#password').value;
  const token = $('#token').value.trim();
  if (!username || !password || !token) { showAuthError('请填写用户名、密码和密钥'); return; }
  if (authMode === 'register' && password !== $('#password2').value) { showAuthError('两次输入的密码不一致'); return; }
  setAuthLoading(true);
  try {
    const client = createClient(apiTarget(), token);
    await client.getUser();
    if (authMode === 'register') {
      await client.register(username, password);
      showToast('注册成功', 'success');
    }
    const rec = await client.login(username, password);
    api = client;
    me = { username: rec.username };
    saveRoaming({ username: rec.username, passwordHash: rec.passwordHash, token });
    await detectRole();
    const remember = $('#remember') ? $('#remember').checked : true;
    Session.set(room.id, token, me.username, remember);
    enterApp();
  } catch (err) {
    showAuthError(err.message || '出错了，请重试');
  } finally {
    setAuthLoading(false);
  }
}

async function resumeSession() {
  const token = Session.getToken(room.id);
  const username = Session.getUsername(room.id);
  if (!token || !username) return false;
  try {
    const client = createClient(apiTarget(), token);
    await client.getUser();
    const users = await client.loadUsers();
    const rec = users.find((u) => u.username.toLowerCase() === username.toLowerCase());
    if (!rec) {
      Session.clear(room.id);
      return false;
    }
    api = client;
    me = { username: rec.username };
    saveRoaming({ username: rec.username, passwordHash: rec.passwordHash, token });
    await detectRole();
    usersMap = new Map(users.map((u) => [u.username.toLowerCase(), u]));
    usersLoaded = true;
    enterApp();
    return true;
  } catch (err) {
    if (err && (err.status === 401 || err.status === 403)) {
      Session.clear(room.id);
      showToast('登录已失效，请重新登录', 'error');
    }
    return false;
  }
}

/* ===== 账号漫游：在一个聊天室登录后，切换到另一个聊天室时自动注册同名账号 ===== */
const ROAMING_KEY = 'openchat_roaming';

function saveRoaming(rec) {
  if (!rec || !rec.username || !rec.passwordHash || !rec.token) return;
  try {
    localStorage.setItem(ROAMING_KEY, JSON.stringify({
      username: rec.username,
      passwordHash: rec.passwordHash,
      token: rec.token,
      at: new Date().toISOString()
    }));
  } catch {}
}

function loadRoaming() {
  try {
    const raw = localStorage.getItem(ROAMING_KEY);
    if (!raw) return null;
    const o = JSON.parse(raw);
    if (!o || !o.username || !o.passwordHash || !o.token) return null;
    return o;
  } catch { return null; }
}

function clearRoaming() {
  try { localStorage.removeItem(ROAMING_KEY); } catch {}
}

async function tryAutoEnroll() {
  const roam = loadRoaming();
  if (!roam) return false;
  if (Session.getToken(room.id)) return false;
  try {
    const client = createClient(apiTarget(), roam.token);
    await client.getUser();
    const users = await client.loadUsers();
    const exist = users.find((u) => u.username.toLowerCase() === roam.username.toLowerCase());
    if (exist) {
      if (exist.passwordHash !== roam.passwordHash) {
        showToast('当前聊天室已有同名账号，请手动登录', 'info');
        return false;
      }
    } else {
      users.push({
        username: roam.username,
        passwordHash: roam.passwordHash,
        token: roam.token,
        createdAt: new Date().toISOString()
      });
      await client.saveUsers(users);
    }
    api = client;
    me = { username: exist ? exist.username : roam.username };
    await detectRole();
    usersMap = new Map(users.map((u) => [u.username.toLowerCase(), u]));
    usersLoaded = true;
    Session.set(room.id, roam.token, me.username, true);
    enterApp();
    showToast(exist ? `已自动登录${room.name}` : `已用原账号自动注册并登录${room.name}`, 'success');
    return true;
  } catch {
    return false;
  }
}

async function enterApp() {
  $('#authScreen').classList.add('is-hidden');
  $('#app').classList.remove('is-hidden');
  $('#currentUser').textContent = '@' + me.username;
  if (!usersLoaded) await loadUsersMap();
  paintTopAvatar();
  bindDm();
  bindMembers();
  bindMention();
  fillDmPeer();
  if (!isDm) checkDmInvites();
  await maybeAutoPurge();
  loadMessages(true);
  startPolling();
}

function logout() {
  stopPolling();
  closeVault();
  clearRoaming();
  isAdmin = false;
  Session.clear(room.id);
  api = null;
  me = null;
  usersMap = new Map();
  usersLoaded = false;
  lastSerialized = null;
  serverMessages = [];
  pendingMessages.forEach(cleanupMsgUrls);
  pendingMessages = [];
  mediaCache.forEach((url) => { try { URL.revokeObjectURL(url); } catch {} });
  mediaCache.clear();
  $('#app').classList.add('is-hidden');
  $('#authScreen').classList.remove('is-hidden');
  switchTab('login');
}

async function loadUsersMap() {
  if (!api) return;
  try {
    const users = await api.loadUsers();
    usersMap = new Map(users.map((u) => [u.username.toLowerCase(), u]));
    usersLoaded = true;
  } catch {
    usersLoaded = false;
  }
}

function setConn(state) {
  const el = $('#connStatus');
  el.className = 'conn-status' + (state === 'online' ? '' : ' ' + state);
  el.title = state === 'online' ? '已连接' : state === 'offline' ? '连接失败' : '同步中';
}

/* ===== 定时清空聊天：autoPurgeHour=每天几点整点，autoPurgeMinutes=每 N 分钟一次 ===== */
const PURGE_KEY = 'openchat_purge_at::';
let purgeRunning = false;

function purgeBoundary() {
  const now = new Date();
  const minutes = room.autoPurgeMinutes;
  if (minutes) {
    // 按本地时间从 0 点起取整：60 分钟即每小时整点，30 分钟即每半点
    const step = Math.max(1, minutes) * 60000;
    const midnight = new Date(now);
    midnight.setHours(0, 0, 0, 0);
    const steps = Math.floor((now.getTime() - midnight.getTime()) / step);
    return new Date(midnight.getTime() + steps * step);
  }
  const hour = room.autoPurgeHour;
  const b = new Date(now);
  b.setHours(hour, 0, 0, 0);
  if (now < b) b.setDate(b.getDate() - 1);
  return b;
}

// 只清理「上一次 3 点之前」的消息，账号与永久存放区不受影响；
// 多个浏览器同时触发也安全（已清理的记录不会重复处理）
async function maybeAutoPurge() {
  if (isDm) return;                      // 单独聊天室不参与每日清理
  const enabled = room.autoPurgeMinutes != null || room.autoPurgeHour != null;
  if (!enabled || !api || !me || purgeRunning) return;
  const boundary = purgeBoundary();
  const key = PURGE_KEY + room.id;
  let done = '';
  try { done = localStorage.getItem(key) || ''; } catch {}
  if (done === boundary.toISOString()) return;
  purgeRunning = true;
  try {
    const stat = await api.purgeChats(boundary.toISOString());
    try { localStorage.setItem(key, boundary.toISOString()); } catch {}
    if (stat.messages || stat.files || stat.media) {
      await loadMessages(false);
    }
  } catch (err) {
    console.warn('[autoPurge]', err);
  } finally {
    purgeRunning = false;
  }
}

const MSG_CACHE_PREFIX = 'openchat_msgs::';

function saveMsgCache(msgs) {
  try {
    const slim = msgs.slice(-400).map((m) => ({
      id: m.id, author: m.author, text: m.text, time: m.time, reply: m.reply || null,
      attachments: (m.attachments || []).map((a) => ({
        name: a.name, path: a.path, size: a.size, mime: a.mime, kind: a.kind
      }))
    }));
    localStorage.setItem(MSG_CACHE_PREFIX + cacheScope(), JSON.stringify({ t: Date.now(), msgs: slim }));
  } catch {}
}

function readMsgCache() {
  try {
    const raw = localStorage.getItem(MSG_CACHE_PREFIX + cacheScope());
    if (!raw) return [];
    const data = JSON.parse(raw);
    return Array.isArray(data && data.msgs) ? data.msgs : [];
  } catch { return []; }
}

function notifyMentions(msgs) {
  const meName = me && me.username;
  if (!meName || !Array.isArray(msgs)) return;
  const scope = cacheScope();
  if (seenScope !== scope) { seenScope = scope; seenIds = new Set(msgs.map((m) => m && m.id)); return; }
  if (!seenIds) { seenIds = new Set(msgs.map((m) => m && m.id)); return; }
  const re = new RegExp(`@${String(meName).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`, 'i');
  const hits = [];
  for (const m of msgs) {
    if (!m || !m.id || seenIds.has(m.id)) continue;
    seenIds.add(m.id);
    if (m.author === meName) continue;
    if (re.test(String(m.text || ''))) hits.push(m);
  }
  if (!hits.length) return;
  const who = hits[hits.length - 1].author || '对方';
  showToast(hits.length > 1 ? `${who} 等 ${hits.length} 条消息 @了你` : `${who} 在 @你`, 'info');
}

async function loadMessages(scrollBottom) {
  if (!api || !me) return;
  try {
    setConn('loading');
    const msgs = isDm ? await loadDmMessages() : await api.loadRecentMessages(settings.recentDays);
    const merged = mergeMessages(msgs);
    const serialized = JSON.stringify(merged);
    const changed = serialized !== lastSerialized;
    lastSerialized = serialized;
    serverMessages = merged;
    notifyMentions(merged);
    saveMsgCache(merged);
    const serverIds = new Set(merged.map((m) => m.id));
    let pruned = false;
    pendingMessages = pendingMessages.filter((p) => {
      if (serverIds.has(p.id)) { cleanupMsgUrls(p); pruned = true; return false; }
      return true;
    });
    if (changed || pruned || scrollBottom) renderAll(scrollBottom);
    setConn('online');
  } catch (err) {
    setConn('offline');
    if (!serverMessages.length) {
      const cached = readMsgCache();
      if (cached.length) {
        serverMessages = cached;
        renderAll(true);
        showToast('网络不可用，先显示本机缓存的历史记录', 'info');
        return;
      }
    }
    if (scrollBottom) showToast('加载失败：' + err.message, 'error');
  }
}

/** 私聊：记录文件里的 messages 就是全部内容 */
async function loadDmMessages() {
  const rec = await safeRecord(me.username, dmPeer);
  if (!rec) return [];
  dmRecordOwner = rec.owner;
  return (rec.data.messages || []).filter(Boolean);
}

function renderAll(scrollBottom) {
  const combined = mergeMessages([...serverMessages, ...pendingMessages]);
  renderMessages(combined, scrollBottom);
}

function cleanupMsgUrls(m) {
  for (const a of (m.attachments || [])) {
    if (!a) continue;
    const kept = a.path && localUrls.get(a.path);
    // 自己上传 / 已缓存的文件继续用本机 blob，不要回收
    if (!kept && a._localUrl && String(a._localUrl).startsWith('blob:')) {
      try { URL.revokeObjectURL(a._localUrl); } catch {}
    }
    a._localUrl = null;
  }
}

function colorFor(name) {
  let h = 0;
  const s = String(name || '?');
  for (let i = 0; i < s.length; i += 1) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  const colors = ['#6366f1', '#0ea5e9', '#10b981', '#f59e0b', '#ef4444', '#8b5cf6', '#ec4899', '#14b8a6'];
  return colors[h % colors.length];
}

function initial(name) { return (String(name || '?').trim().charAt(0) || '?').toUpperCase(); }

function avatarPathOf(username) {
  const rec = usersMap.get(String(username || '').toLowerCase());
  return rec && rec.avatar ? rec.avatar : '';
}

async function paintAvatar(el, username) {
  if (!el) return;
  el.classList.remove('has-photo');
  el.innerHTML = '';
  el.style.background = colorFor(username);
  el.textContent = initial(username);
  const path = avatarPathOf(username);
  if (!path) return;
  try {
    const url = await loadMedia(path);
    const img = document.createElement('img');
    img.src = url;
    img.alt = '';
    img.decoding = 'async';
    el.appendChild(img);
    el.classList.add('has-photo');
  } catch {}
}

function paintTopAvatar() {
  paintAvatar($('#topAvatar'), me ? me.username : '');
}

function avatarHtml(username) {
  const name = String(username || '');
  const path = avatarPathOf(name);
  if (path) {
    return `<div class="avatar" data-user="${escapeHtml(name)}" title="${escapeHtml(name)}" style="background:${colorFor(name)}" data-avatar-path="${escapeHtml(path)}">${escapeHtml(initial(name))}</div>`;
  }
  return `<div class="avatar" data-user="${escapeHtml(name)}" title="${escapeHtml(name)}" style="background:${colorFor(name)}">${escapeHtml(initial(name))}</div>`;
}

function renderMessage(m) {
  const isMe = me && m.author === me.username;
  const atts = Array.isArray(m.attachments) ? m.attachments : [];
  let attHtml = '';
  if (atts.length) {
    const mediaAtts = atts.filter((a) => a.kind === 'image' || a.kind === 'video');
    const fileAtts = atts.filter((a) => a.kind === 'file');
    if (mediaAtts.length) {
      let inner = '';
      for (const a of mediaAtts) {
        const local = a._localUrl || (a.path ? localUrls.get(a.path) : '');
        if (local) {
          if (a.kind === 'video') {
            inner += `<div class="attach-media is-cached" data-local-src="${escapeHtml(local)}" data-media-kind="video">`
              + `<video src="${escapeHtml(local)}" controls playsinline webkit-playsinline preload="metadata"></video>`
              + `<span class="media-badge">本机</span></div>`;
          } else {
            inner += `<div class="attach-media" data-local-src="${escapeHtml(local)}" data-media-kind="image"><img src="${escapeHtml(local)}" alt="图片" loading="lazy"></div>`;
          }
        } else if (a.path) {
          if (a.kind === 'video') {
            inner += `<div class="attach-media video-pending" data-media-path="${escapeHtml(a.path)}" data-media-kind="video" data-media-name="${escapeHtml(a.name || '视频')}" data-media-size="${a.size || 0}">`
              + `<div class="video-card">`
              + `<div class="vc-icon">🎬</div>`
              + `<div class="vc-meta"><div class="vc-name">${escapeHtml(a.name || '视频')}</div>`
              + `<div class="vc-sub">${formatBytes(a.size)} · 未缓存</div></div>`
              + `<div class="vc-actions">`
              + `<button type="button" class="vc-btn primary" data-video-cache="1">缓存到本机</button>`
              + `<button type="button" class="vc-btn" data-video-play="1">在线播放</button>`
              + `</div></div></div>`;
          } else {
            inner += `<div class="attach-media" data-media-path="${escapeHtml(a.path)}" data-media-kind="image"><div class="media-loading"><span class="spinner"></span>加载中</div></div>`;
          }
        }
      }
      attHtml += `<div class="attachments grid">${inner}</div>`;
    }
    if (fileAtts.length) {
      let files = '';
      for (const a of fileAtts) {
        if (a.path) {
          files += `<button type="button" class="attach-file" data-download-path="${escapeHtml(a.path)}" data-download-name="${escapeHtml(a.name)}"><span class="file-icon">📄</span><span class="file-meta"><span class="file-name">${escapeHtml(a.name)}</span><span class="file-size">${formatBytes(a.size)}</span></span></button>`;
        } else {
          files += `<div class="attach-file"><span class="file-icon">📄</span><span class="file-meta"><span class="file-name">${escapeHtml(a.name)}</span><span class="file-size">上传中… ${formatBytes(a.size)}</span></span></div>`;
        }
      }
      attHtml += `<div class="attachments">${files}</div>`;
    }
  }
  let quoteHtml = '';
  if (m.reply && (m.reply.author || m.reply.text)) {
    quoteHtml = `<div class="quote" data-quote-id="${escapeHtml(m.reply.id || '')}"><span class="quote-author">${escapeHtml(m.reply.author || '')}</span><span class="quote-text">${escapeHtml(m.reply.text || '')}</span></div>`;
  }
  const hasBubble = !!(m.text || quoteHtml);
  const textHtml = hasBubble ? `<div class="bubble">${quoteHtml}${m.text ? `<span class="bubble-text">${textWithMentions(m.text, me && me.username)}</span>` : ''}</div>` : '';
  let statusHtml = '';
  if (m._pending) {
    const prog = m._uploadProgress ? `上传附件 ${m._uploadProgress}` : '发送中…';
    statusHtml = `<div class="msg-status pending"><span class="spinner tiny"></span>${escapeHtml(prog)}</div>`;
  } else if (m._waiting) {
    statusHtml = `<div class="msg-status pending waiting"><span class="spinner tiny"></span>网络不稳定，自动重试中… <button type="button" class="retry-btn" data-retry-id="${escapeHtml(m.id)}">立即重试</button></div>`;
  } else if (m._failed) {
    statusHtml = `<div class="msg-status failed">发送失败 <button type="button" class="retry-btn" data-retry-id="${escapeHtml(m.id)}">重试</button></div>`;
  }
  const replyBtn = m._pending ? '' : `<button type="button" class="reply-action" data-reply-id="${escapeHtml(m.id)}" title="引用回复">引用</button>`;
  const mentionedMe = !isMe && me && new RegExp(`@${String(me.username).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`, 'i').test(String(m.text || ''));
  return `<div class="msg ${isMe ? 'me' : ''}${m._failed ? ' msg-failed' : ''}${mentionedMe ? ' mention-me' : ''}" data-id="${escapeHtml(m.id)}">
    ${avatarHtml(m.author)}
    <div class="msg-body">
      <div class="msg-meta"><span class="msg-author" data-user="${escapeHtml(m.author || '')}">${isMe ? '我' : escapeHtml(m.author || '未知')}</span><span>${formatTime(m.time)}</span>${replyBtn}</div>
      ${textHtml}
      ${attHtml}
      ${statusHtml}
    </div>
  </div>`;
}

/** 把 @某人 高亮出来；提到自己的那一条再单独标记 */
function textWithMentions(text, selfName) {
  const esc = escapeHtml(text || '');
  const self = String(selfName || '').toLowerCase();
  return esc.replace(/(^|[\s\u00a0])@([^\s@<>]{1,32})/g, (all, pre, name) => {
    const isMe = self && name.toLowerCase() === self;
    return `${pre}<span class="mention${isMe ? ' mention-me' : ''}">@${name}</span>`;
  });
}

function isNearBottom(box, threshold = 80) {
  return box.scrollHeight - box.scrollTop - box.clientHeight <= threshold;
}

/** 贴底时，图片/视频异步加载把内容撑高也要继续贴住（否则会“弹到上面”） */
function watchMediaGrowth(box) {
  if (!window.ResizeObserver) return;
  if (mediaResizeObserver) { mediaResizeObserver.disconnect(); mediaResizeObserver = null; }
  const inner = box.querySelector('.messages-inner');
  if (!inner) return;
  mediaResizeObserver = new ResizeObserver(() => {
    if (stickToBottom) box.scrollTop = box.scrollHeight;
  });
  mediaResizeObserver.observe(inner);
}

/** 立刻贴底，并在随后几帧再补几次（图片、视频、键盘弹起都会改变高度） */
function pinBottom(box, extra = true) {
  if (!box) return;
  stickToBottom = true;
  box.scrollTop = box.scrollHeight;
  requestAnimationFrame(() => { if (stickToBottom) box.scrollTop = box.scrollHeight; });
  if (extra) {
    [80, 200, 420, 800].forEach((t) => setTimeout(() => {
      if (stickToBottom && box.isConnected) box.scrollTop = box.scrollHeight;
    }, t));
  }
}

function renderMessages(msgs, scrollBottom) {
  const box = $('#messages');
  const prevTop = box.scrollTop;
  const nearBottom = isNearBottom(box, 160);
  const keepPinned = scrollBottom || nearBottom || stickToBottom;

  if (!msgs.length) {
    box.innerHTML = '<div class="messages-inner"><div class="empty-state">还没有消息，发送第一条吧 👋</div></div>';
    return;
  }
  const groups = groupByDay(msgs);
  let html = '<div class="messages-inner">';
  for (const g of groups) {
    html += `<div class="day-sep"><span>${escapeHtml(formatDayLabel(g.day))}</span></div>`;
    for (const m of g.messages) html += renderMessage(m);
  }
  html += '</div>';
  box.innerHTML = html;
  hydrateAvatars(box);
  hydrateMedia(box);
  watchMediaGrowth(box);
  // 同步定位，不用平滑滚动：避免“发送中”状态消失后列表被动画推回，产生回弹
  if (keepPinned) {
    pinBottom(box, false);
  } else {
    box.scrollTop = prevTop;
  }
}

let activeDownloads = 0;
const downloadQueue = [];
// 图片/视频固定 3 线程加载，不开放修改
const DOWNLOAD_THREADS = 3;

function pumpDownloads() {
  const max = DOWNLOAD_THREADS;
  while (activeDownloads < max && downloadQueue.length) {
    const job = downloadQueue.shift();
    activeDownloads += 1;
    Promise.resolve().then(job.task).then(job.resolve, job.reject).finally(() => {
      activeDownloads -= 1;
      pumpDownloads();
    });
  }
}

function scheduleDownload(task) {
  return new Promise((resolve, reject) => {
    downloadQueue.push({ task, resolve, reject });
    pumpDownloads();
  });
}

function mediaKeyOf(path) {
  return `${room.id}::${path}`;
}

/** 把 blob 留在本机：既进 IndexedDB（持久），也进 localUrls（本次会话直出） */
async function keepLocal(path, blob) {
  if (!path || !blob) return '';
  const key = mediaKeyOf(path);
  let url = localUrls.get(path);
  if (!url) {
    url = URL.createObjectURL(blob);
    localUrls.set(path, url);
  }
  putMedia(key, blob, { room: room.id, path, type: blob.type }).catch(() => {});
  return url;
}

/** 取附件 URL：本机缓存 -> 内存 -> 服务器 */
async function loadMedia(path, opts = {}) {
  const persist = opts.persist !== false;
  if (localUrls.has(path)) return localUrls.get(path);

  if (settings.cacheEnabled) {
    const blob = await getMedia(mediaKeyOf(path));
    if (blob) return keepLocal(path, blob);
  }
  if (mediaCache.has(path)) return mediaCache.get(path);

  const url = await scheduleDownload(async () => {
    const blob = await api.getBlob(path);
    if (persist && settings.cacheEnabled) {
      await putMedia(mediaKeyOf(path), blob, { room: room.id, path, type: blob.type }).catch(() => {});
    }
    return URL.createObjectURL(blob);
  });

  if (localUrls.has(path)) return localUrls.get(path);
  const old = mediaCache.get(path);
  if (old && old !== url) { try { URL.revokeObjectURL(old); } catch {} }
  mediaCache.set(path, url);
  // 内存里最多留 80 个，避免长列表把内存吃满
  if (mediaCache.size > 80) {
    const firstKey = mediaCache.keys().next().value;
    if (firstKey && !localUrls.has(firstKey)) {
      try { URL.revokeObjectURL(mediaCache.get(firstKey)); } catch {}
      mediaCache.delete(firstKey);
    }
  }
  return url;
}

function hydrateAvatars(box) {
  box.querySelectorAll('[data-avatar-path]:not([data-hydrated])').forEach((el) => {
    el.setAttribute('data-hydrated', '1');
    const path = el.getAttribute('data-avatar-path');
    loadMedia(path, { persist: false }).then((url) => {
      const img = document.createElement('img');
      img.src = url;
      img.alt = '';
      img.decoding = 'async';
      img.addEventListener('load', () => el.classList.add('has-photo'));
      el.appendChild(img);
    }).catch(() => {});
  });
}

function mountVideo(el, url, cached) {
  el.innerHTML = `<video src="${escapeHtml(url)}" controls playsinline webkit-playsinline preload="metadata"></video>`
    + (cached ? '<span class="media-badge">本机</span>' : '');
  el.classList.toggle('is-cached', !!cached);
  el.removeAttribute('data-media-path');
}

/** 视频：先问用户，缓存还是只在线看 */
function bindVideoCard(el) {
  const path = el.getAttribute('data-media-path');
  const size = parseInt(el.getAttribute('data-media-size') || '0', 10);
  const name = el.getAttribute('data-media-name') || '视频';
  const cacheBtn = el.querySelector('[data-video-cache]');
  const playBtn = el.querySelector('[data-video-play]');
  if (!path) return;

  const run = async (cache) => {
    if (el.getAttribute('data-busy')) return;
    el.setAttribute('data-busy', '1');
    const card = el.querySelector('.video-card');
    if (card) card.classList.add('is-loading');
    try {
      const blob = await scheduleDownload(async () => api.getBlob(path));
      if (cache) {
        await putMedia(mediaKeyOf(path), blob, { room: room.id, path, type: blob.type });
        const url = await keepLocal(path, blob);
        mountVideo(el, url, true);
        showToast(`「${name}」已缓存到本机，之后不用再下载`, 'success');
        refreshCacheStats();
      } else {
        const url = URL.createObjectURL(blob);
        if (!localUrls.has(path)) mediaCache.set(path, url);
        mountVideo(el, url, false);
      }
    } catch (err) {
      if (card) card.classList.remove('is-loading');
      el.removeAttribute('data-busy');
      showToast('视频加载失败：' + (err && err.message ? err.message : '网络错误'), 'error');
      return;
    }
    el.removeAttribute('data-busy');
  };

  if (cacheBtn) cacheBtn.addEventListener('click', (e) => { e.stopPropagation(); run(true); });
  if (playBtn) playBtn.addEventListener('click', (e) => { e.stopPropagation(); run(false); });

  if (settings.videoAutoCache && size <= 60 * 1024 * 1024) run(true);
}

function hydrateMedia(box) {
  box.querySelectorAll('[data-media-path]:not([data-hydrated])').forEach((el) => {
    el.setAttribute('data-hydrated', '1');
    const path = el.getAttribute('data-media-path');
    const kind = el.getAttribute('data-media-kind');
    if (kind === 'video') { bindVideoCard(el); return; }

    const load = async () => {
      try {
        const url = await loadMedia(path);
        el.innerHTML = '';
        const img = document.createElement('img');
        img.src = url; img.alt = '图片'; img.loading = 'lazy';
        el.appendChild(img);
        el.addEventListener('click', () => openLightbox(url, kind));
      } catch {
        el.innerHTML = '<div class="media-loading">加载失败</div>';
      }
    };
    if (settings.autoLoadMedia) {
      load();
    } else {
      el.innerHTML = '<button type="button" class="media-load-btn">点击加载图片</button>';
      const btn = el.querySelector('.media-load-btn');
      if (btn) btn.addEventListener('click', (e) => {
        e.stopPropagation();
        el.innerHTML = '<div class="media-loading"><span class="spinner"></span>加载中</div>';
        load();
      });
    }
  });
  box.querySelectorAll('[data-local-src]:not([data-hydrated])').forEach((el) => {
    el.setAttribute('data-hydrated', '1');
    const src = el.getAttribute('data-local-src');
    const kind = el.getAttribute('data-media-kind') || 'image';
    if (kind === 'video') return;      // 视频用自己的控件，别抢点击
    el.addEventListener('click', () => openLightbox(src, 'image'));
  });
  box.querySelectorAll('[data-download-path]:not([data-hydrated])').forEach((el) => {
    el.setAttribute('data-hydrated', '1');
    el.addEventListener('click', async () => {
      const path = el.getAttribute('data-download-path');
      const name = el.getAttribute('data-download-name') || 'file';
      try {
        const url = await loadMedia(path);
        const a = document.createElement('a');
        a.href = url; a.download = name;
        document.body.appendChild(a); a.click(); a.remove();
      } catch (err) {
        showToast('下载失败：' + err.message, 'error');
      }
    });
  });
}

/* ===== 图片预览：双指缩放 / 双击放大 / 拖动查看 ===== */
function makeZoomable(img) {
  const MIN = 1, MAX = 5;
  let scale = 1, x = 0, y = 0;
  const pointers = new Map();
  let pinchStartDist = 0, pinchStartScale = 1;
  let panStart = null, lastTapAt = 0, moved = false;

  const apply = () => {
    img.style.transform = `translate3d(${x}px, ${y}px, 0) scale(${scale})`;
    img.style.cursor = scale > 1 ? 'grab' : 'zoom-in';
  };

  const clampScale = (v) => Math.min(MAX, Math.max(MIN, v));

  const clampPan = () => {
    const maxX = Math.max(0, (window.innerWidth * (scale - 1)) / 2);
    const maxY = Math.max(0, (window.innerHeight * (scale - 1)) / 2);
    x = Math.min(maxX, Math.max(-maxX, x));
    y = Math.min(maxY, Math.max(-maxY, y));
  };

  const reset = () => { scale = 1; x = 0; y = 0; apply(); };

  const points = () => [...pointers.values()];
  const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y) || 1;
  const middle = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });

  img.addEventListener('pointerdown', (e) => {
    try { img.setPointerCapture(e.pointerId); } catch {}
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    moved = false;
    if (pointers.size === 1) {
      const p = points()[0];
      panStart = { x: p.x, y: p.y, tx: x, ty: y };
    } else if (pointers.size === 2) {
      const [a, b] = points();
      pinchStartDist = distance(a, b);
      pinchStartScale = scale;
      const m = middle(a, b);
      panStart = { x: m.x, y: m.y, tx: x, ty: y };
    }
  });

  img.addEventListener('pointermove', (e) => {
    if (!pointers.has(e.pointerId)) return;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (!panStart) return;

    if (pointers.size >= 2) {
      const [a, b] = points();
      const m = middle(a, b);
      scale = clampScale((pinchStartScale * distance(a, b)) / pinchStartDist);
      x = panStart.tx + (m.x - panStart.x);
      y = panStart.ty + (m.y - panStart.y);
      clampPan();
      apply();
      moved = true;
    } else if (scale > 1) {
      const p = points()[0];
      x = panStart.tx + (p.x - panStart.x);
      y = panStart.ty + (p.y - panStart.y);
      clampPan();
      apply();
      if (Math.abs(p.x - panStart.x) > 6 || Math.abs(p.y - panStart.y) > 6) moved = true;
    }
  });

  const endPointer = (e) => {
    const wasSingle = pointers.size === 1;
    pointers.delete(e.pointerId);
    if (pointers.size === 0) {
      panStart = null;
      if (wasSingle && !moved) {
        const now = Date.now();
        if (now - lastTapAt < 300) {
          if (scale > 1) reset();
          else { scale = 2.6; clampPan(); apply(); }
          lastTapAt = 0;
        } else {
          lastTapAt = now;
        }
      }
    } else if (pointers.size === 1) {
      const p = points()[0];
      panStart = { x: p.x, y: p.y, tx: x, ty: y };
    }
  };
  img.addEventListener('pointerup', endPointer);
  img.addEventListener('pointercancel', endPointer);

  img.addEventListener('dblclick', (e) => {
    e.preventDefault();
    if (scale > 1) reset(); else { scale = 2.6; clampPan(); apply(); }
  });

  img.addEventListener('wheel', (e) => {
    e.preventDefault();
    const next = clampScale(scale * (e.deltaY < 0 ? 1.15 : 0.87));
    if (next === 1) { reset(); return; }
    scale = next; clampPan(); apply();
  }, { passive: false });

  reset();
  return { reset };
}

let lightboxZoom = null;

function openLightbox(url, kind) {
  const lb = $('#lightbox');
  const c = $('.lightbox-content');
  c.innerHTML = '';
  lightboxZoom = null;
  if (kind === 'video') {
    const v = document.createElement('video');
    v.src = url; v.controls = true; v.autoplay = true; v.playsInline = true;
    c.appendChild(v);
  } else {
    const img = document.createElement('img');
    img.src = url;
    img.alt = '图片';
    img.draggable = false;
    c.appendChild(img);
    lightboxZoom = makeZoomable(img);
  }
  lb.classList.remove('is-hidden');
}

function closeLightbox() {
  const lb = $('#lightbox');
  lb.classList.add('is-hidden');
  $('.lightbox-content').innerHTML = '';
  lightboxZoom = null;
}

function autoGrow() {
  const ta = $('#textInput');
  ta.style.height = 'auto';
  ta.style.height = Math.min(ta.scrollHeight, 160) + 'px';
}

/**
 * 上传前压缩图片：长边限制 + JPEG 重编码，透明区域铺白底。
 * 失败或没变小就返回 null，用原图。
 */
async function compressImageFile(file, maxEdge = 1920, quality = 0.82) {
  const type = String(file.type || '');
  if (!type.startsWith('image/')) return null;
  if (/svg|gif/i.test(type)) return null;                    // 矢量图和动图不压
  if (typeof createImageBitmap !== 'function') return null;
  let bmp = null;
  try {
    bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
  } catch {
    try { bmp = await createImageBitmap(file); } catch { return null; }
  }
  if (!bmp || !bmp.width || !bmp.height) return null;

  const scale = Math.min(1, maxEdge / Math.max(bmp.width, bmp.height));
  if (scale === 1 && file.size <= 300 * 1024) {                 // 又小又没超尺寸，不折腾
    if (bmp.close) bmp.close();
    return null;
  }
  const w = Math.max(1, Math.round(bmp.width * scale));
  const h = Math.max(1, Math.round(bmp.height * scale));
  const canvas = document.createElement('canvas');
  canvas.width = w; canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, w, h);
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bmp, 0, 0, w, h);
  if (bmp.close) bmp.close();

  const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', quality));
  if (!blob) return null;
  if (blob.size >= file.size * 0.95) return null;                // 没明显变小就保留原图
  const base = (file.name || 'image').replace(/\.[^.]+$/, '') || 'image';
  return new File([blob], `${base}.jpg`, { type: 'image/jpeg', lastModified: Date.now() });
}

async function addFiles(files) {
  for (const raw of files) {
    let f = raw;
    const kind = kindOf(raw.type, raw.name);
    if (kind === 'image' && settings.imageCompress) {
      try {
        const small = await compressImageFile(raw, settings.imageMaxEdge);
        if (small) {
          f = small;
          showToast(`「${raw.name}」已压缩 ${formatBytes(raw.size)} → ${formatBytes(small.size)}`, 'success');
        }
      } catch { /* 压缩失败就用原图 */ }
    }
    if (f.size > roomMaxFileSize(room)) {
      showToast(`「${f.name}」超过 ${formatBytes(roomMaxFileSize(room))} 限制`, 'error');
      continue;
    }
    const url = kind === 'image' || kind === 'video' ? URL.createObjectURL(f) : null;
    pendingFiles.push({ file: f, url, kind });
    if (kind === 'video') {
      showToast('视频发送成功后本机直接可看，对方可自行决定是否缓存', 'info');
    }
  }
  renderPreviews();
}

function renderPreviews() {
  const box = $('#attachmentPreview');
  box.innerHTML = '';
  pendingFiles.forEach((pf, idx) => {
    const chip = document.createElement('div');
    chip.className = 'preview-chip';
    if (pf.url && pf.kind === 'image') {
      const img = document.createElement('img'); img.src = pf.url; chip.appendChild(img);
    } else if (pf.url && pf.kind === 'video') {
      const v = document.createElement('video'); v.src = pf.url; chip.appendChild(v);
    } else {
      const s = document.createElement('span'); s.textContent = '📄'; chip.appendChild(s);
    }
    const name = document.createElement('span');
    name.className = 'pc-name';
    name.textContent = pf.file.name;
    chip.appendChild(name);
    const rm = document.createElement('button');
    rm.type = 'button'; rm.textContent = '×';
    rm.addEventListener('click', () => {
      if (pf.url) URL.revokeObjectURL(pf.url);
      pendingFiles.splice(idx, 1);
      renderPreviews();
    });
    chip.appendChild(rm);
    box.appendChild(chip);
  });
}

function summaryOf(m) {
  if (!m) return '';
  if (m.text && m.text.trim()) return m.text.trim().slice(0, 120);
  const atts = Array.isArray(m.attachments) ? m.attachments : [];
  if (atts.length) {
    const a = atts[0];
    if (a.kind === 'image') return '[图片]';
    if (a.kind === 'video') return '[视频]';
    return '[文件] ' + (a.name || '');
  }
  return '';
}

function findMessageById(id) {
  return mergeMessages([...serverMessages, ...pendingMessages]).find((m) => m.id === id);
}

function setReplyTarget(m) {
  if (!m) return;
  replyTarget = { id: m.id, author: m.author, text: summaryOf(m) };
  const au = $('#replyAuthor'); const tx = $('#replyText'); const bar = $('#replyBar');
  if (au) au.textContent = m.author || '';
  if (tx) tx.textContent = replyTarget.text;
  if (bar) bar.classList.remove('is-hidden');
  const ta = $('#textInput'); if (ta) ta.focus();
}

function clearReplyTarget() {
  replyTarget = null;
  const bar = $('#replyBar'); if (bar) bar.classList.add('is-hidden');
}

function flashMessage(id) {
  const safeId = (window.CSS && CSS.escape) ? CSS.escape(id) : id;
  const el = document.querySelector(`.msg[data-id="${safeId}"]`);
  if (!el) return;
  el.scrollIntoView({ behavior: 'smooth', block: 'center' });
  el.classList.add('flash');
  setTimeout(() => el.classList.remove('flash'), 1000);
}

function sendMessage() {
  if (!api || !me) return;
  if (isDm && dmClosed) { showToast('单独聊天室已被对方关闭', 'error'); return; }
  const ta = $('#textInput');
  const text = ta.value.trim();
  if (!text && pendingFiles.length === 0) return;
  toggleEmojiPanel(false);
  const replySnapshot = replyTarget ? { id: replyTarget.id, author: replyTarget.author, text: replyTarget.text } : null;
  const id = makeId();
  const now = new Date();
  const atts = pendingFiles.map((pf) => ({
    name: pf.file.name,
    path: null,
    size: pf.file.size,
    mime: pf.file.type || '',
    kind: pf.kind,
    _file: pf.file,
    _localUrl: pf.url || null
  }));
  const localMsg = {
    id,
    author: me.username,
    text,
    time: now.toISOString(),
    attachments: atts,
    reply: replySnapshot,
    _pending: true,
    _failed: false
  };
  stickToBottom = true;
  pendingFiles = [];
  renderPreviews();
  ta.value = '';
  clearReplyTarget();
  autoGrow();
  pendingMessages.push(localMsg);
  renderAll(true);
  // 先落盘到待发队列，App 被杀掉也能重启后自动续发
  upsertOutbox(localMsg);
  stashOutboxBlobs(localMsg).catch(() => {});
  processMessage(localMsg);
}

/* ===== 发送队列：弱网下的自动重发 + 分步上传 ===== */
const OPTIMISTIC_CLEAR_MS = 3000;   // 3 秒后收起「发送中」，避免弱网一直转圈
// 按当前会话隔离，私聊的待发消息不会串到公共聊天室（反之亦然）
const OUTBOX_KEY = `openchat_outbox::${cacheScope()}`;
const outboxBlobKey = (id, i) => `outbox::${cacheScope()}::${id}::${i}`;
const processingIds = new Set();
let retryTimer = null;
let retryDelay = 3000;
let flushing = false;

function serializableMsg(m, atts) {
  return {
    id: m.id,
    author: m.author,
    text: m.text,
    time: m.time,
    attachments: (atts || m.attachments || []).map((a) => ({
      name: a.name, path: a.path || null, size: a.size, mime: a.mime, kind: a.kind
    })),
    reply: m.reply || null
  };
}

/* --- 待发送队列持久化：关掉 App 也不会丢，有网自动发 --- */
function readOutbox() {
  try {
    const raw = localStorage.getItem(OUTBOX_KEY);
    const arr = raw ? JSON.parse(raw) : [];
    return Array.isArray(arr) ? arr : [];
  } catch { return []; }
}

function writeOutbox(list) {
  try { localStorage.setItem(OUTBOX_KEY, JSON.stringify(list.slice(-50))); } catch {}
}

function upsertOutbox(msg) {
  const list = readOutbox();
  const entry = {
    id: msg.id, author: msg.author, text: msg.text, time: msg.time, reply: msg.reply || null,
    atts: (msg.attachments || []).map((a, i) => ({
      i, name: a.name, size: a.size, mime: a.mime, kind: a.kind, path: a.path || null
    }))
  };
  const idx = list.findIndex((e) => e && e.id === msg.id);
  if (idx >= 0) list[idx] = entry; else list.push(entry);
  writeOutbox(list);
}

function dropOutbox(id) {
  writeOutbox(readOutbox().filter((e) => e && e.id !== id));
  for (let i = 0; i < 10; i += 1) deleteMedia(outboxBlobKey(id, i)).catch(() => {});
}

async function stashOutboxBlobs(msg) {
  const atts = msg.attachments || [];
  for (let i = 0; i < atts.length; i += 1) {
    const a = atts[i];
    if (a && a._file) {
      try { await putMedia(outboxBlobKey(msg.id, i), a._file, { room: room.id }); } catch {}
    }
  }
}

/* --- 并发上传附件（2 路），边传边显示进度 --- */
async function uploadAttachments(localMsg, list) {
  if (!list.length) return;
  const queue = list.slice();
  let done = 0;
  localMsg._uploadProgress = `0/${list.length}`;
  const worker = async () => {
    while (queue.length) {
      const a = queue.shift();
      if (!a || !a._file) { done += 1; continue; }
      const safe = safeFileName(a.name);
      await api.uploadMedia(localMsg.id, a._file, safe);
      a.path = `${CONFIG.mediaDir}/${localMsg.id}/${safe}`;
      a._localUrl = await keepLocal(a.path, a._file);
      done += 1;
      localMsg._uploadProgress = `${done}/${list.length}`;
      upsertOutbox(localMsg);            // 已传完的记下来，重试不必再传
      renderAll(false);
    }
  };
  await Promise.all([worker(), worker()]);
  localMsg._uploadProgress = '';
}

function mergeSentMessage(localMsg) {
  const seq = serializableMsg(localMsg);
  const idx = serverMessages.findIndex((m) => m && m.id === localMsg.id);
  if (idx >= 0) serverMessages[idx] = seq; else serverMessages.push(seq);
  saveMsgCache(serverMessages);
  const p = pendingMessages.findIndex((m) => m.id === localMsg.id);
  if (p >= 0) pendingMessages.splice(p, 1);
  dropOutbox(localMsg.id);
}

async function processMessage(localMsg) {
  if (!api || !me || processingIds.has(localMsg.id)) return;
  processingIds.add(localMsg.id);
  const day = dayKey(new Date(localMsg.time));
  const atts = localMsg.attachments || [];
  const needUpload = atts.filter((a) => a._file && !a.path);
  localMsg._pending = true;
  localMsg._waiting = false;
  localMsg._failed = false;

  // 弱网“秒发”观感：3 秒后就不再显示「发送中」，后台继续传，失败了再提示重试
  if (localMsg._softTimer) clearTimeout(localMsg._softTimer);
  localMsg._softTimer = setTimeout(() => {
    if (!localMsg._pending) return;
    localMsg._pending = false;
    localMsg._uploadProgress = '';
    localMsg._optimistic = true;
    renderAll(false);
  }, OPTIMISTIC_CLEAR_MS);
  try {
    const push = async (m) => {
      if (isDm) {
        if (!dmRecordOwner) {
          const rec = await safeRecord(me.username, dmPeer);
          if (rec) dmRecordOwner = rec.owner;
        }
        const t = dmWriteTarget();
        await api.appendDmMessage(t.owner, t.peer, m);
      } else {
        await api.appendMessage(day, m);
      }
    };
    if (!atts.length) {
      // 纯文字：一次 PUT 就走（sha 命中时连读都省了）
      await push(serializableMsg(localMsg, []));
    } else {
      // 有附件：文字先发出去，别让大文件把消息卡在后面
      if (localMsg.text && localMsg.text.trim()) {
        try { await push(serializableMsg(localMsg, atts.filter((a) => a.path))); } catch {}
      }
      if (needUpload.length) {
        renderAll(false);
        await uploadAttachments(localMsg, needUpload);
      }
      await push(serializableMsg(localMsg, atts.filter((a) => a.path)));
    }
    if (localMsg._softTimer) { clearTimeout(localMsg._softTimer); localMsg._softTimer = null; }
    localMsg._uploadProgress = '';
    localMsg._pending = false;
    localMsg._optimistic = false;
    retryDelay = 3000;
    mergeSentMessage(localMsg);
    lastSerialized = null;
    renderAll(true);
    scheduleFlush(0);
  } catch (err) {
    if (localMsg._softTimer) { clearTimeout(localMsg._softTimer); localMsg._softTimer = null; }
    localMsg._uploadProgress = '';
    localMsg._pending = false;
    localMsg._optimistic = false;
    localMsg._waiting = true;
    localMsg._failed = false;
    localMsg._error = (err && err.message) || '网络异常';
    upsertOutbox(localMsg);
    renderAll(false);
    scheduleFlush(retryDelay);
    retryDelay = Math.min(30000, Math.round(retryDelay * 1.8));
  } finally {
    processingIds.delete(localMsg.id);
  }
}

/** 网络恢复/定时器触发时，按顺序把队列里没发出去的发掉 */
async function flushOutbox() {
  if (flushing || !api || !me) return;
  flushing = true;
  try {
    const list = readOutbox();
    for (const e of list) {
      if (!navigator.onLine) break;
      const existing = pendingMessages.find((m) => m.id === e.id);
      if (existing && existing._pending) continue;
      if (existing) {
        existing._failed = false;
        existing._waiting = false;
        await processMessage(existing);
      }
    }
  } finally {
    flushing = false;
  }
}

function scheduleFlush(delay) {
  if (!readOutbox().length) return;
  if (retryTimer) clearTimeout(retryTimer);
  retryTimer = setTimeout(() => {
    retryTimer = null;
    flushOutbox();
  }, Math.max(300, delay || 0));
}

/** 冷启动：把上次没发出去的消息恢复出来，继续排队自动发 */
async function restoreOutbox() {
  const list = readOutbox();
  if (!list.length) return;
  for (const e of list) {
    if (pendingMessages.some((m) => m.id === e.id)) continue;
    const atts = [];
    for (let i = 0; i < (e.atts || []).length; i += 1) {
      const a = e.atts[i] || {};
      let file = null;
      if (!a.path) {
        try {
          const blob = await getMedia(outboxBlobKey(e.id, i));
          if (blob) file = new File([blob], a.name || 'file', { type: a.mime || blob.type || '' });
        } catch {}
      }
      atts.push({
        name: a.name, path: a.path, size: a.size, mime: a.mime, kind: a.kind,
        _file: file, _localUrl: a.path ? (localUrls.get(a.path) || null) : null
      });
    }
    pendingMessages.push({
      id: e.id, author: e.author, text: e.text, time: e.time, reply: e.reply || null,
      attachments: atts, _pending: false, _failed: false, _waiting: true
    });
  }
  renderAll(true);
  if (navigator.onLine) scheduleFlush(500);
}

function retryMessage(id) {
  const m = pendingMessages.find((x) => x.id === id);
  if (!m || m._pending) return;
  retryDelay = 3000;
  processMessage(m);
}

/** 网络一恢复就立刻补发 */
function bindSendRecovery() {
  window.addEventListener('online', () => {
    retryDelay = 3000;
    scheduleFlush(300);
    loadMessages(false);
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && readOutbox().length) scheduleFlush(600);
  });
}

let pollBusy = false;
let pollSlowUntil = 0;
let pollSkip = 0;

function startPolling() {
  stopPolling();
  pollTimer = setInterval(() => {
    if (document.visibilityState !== 'visible') return;
    const now = Date.now();
    // 弱网三件事：请求不叠加、慢请求后自动降速、发消息时先让路
    if (pollBusy) return;
    if (now < pollSlowUntil) return;
    if (processingIds.size > 0) {
      // 正在发消息：给它让带宽，拉取降到每 3 个周期一次
      pollSkip += 1;
      if (pollSkip % 3 !== 0) return;
    }
    pollBusy = true;
    const startedAt = now;
    (async () => {
      try {
        if (isDm) await checkDmAlive();
        if (dmClosed) return;
        await maybeAutoPurge();
        await loadMessages(false);
        if (!isDm) await checkDmInvites();
      } finally {
        pollBusy = false;
        // 一次拉取超过 4 秒，说明网很慢：暂停 3 个周期再试，避免把上行带宽占满
        if (Date.now() - startedAt > 4000) {
          pollSlowUntil = Date.now() + Math.max(6, settings.pollInterval || 5) * 3000;
        }
      }
    })();
  }, Math.max(2, settings.pollInterval || 5) * 1000);
}

function stopPolling() {
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
}

function bindAuth() {
  document.querySelectorAll('.tab').forEach((t) => t.addEventListener('click', () => switchTab(t.dataset.tab)));
  const bindToggle = (btnSel, inputSel) => {
    const b = $(btnSel);
    const i = $(inputSel);
    b.addEventListener('click', () => {
      i.type = i.type === 'password' ? 'text' : 'password';
      b.textContent = i.type === 'password' ? '显示' : '隐藏';
    });
  };
  bindToggle('#togglePassword', '#password');
  bindToggle('#toggleToken', '#token');
  $('#authForm').addEventListener('submit', onAuthSubmit);
}

const EMOJIS = ['😀','😁','😂','🤣','😊','😍','😘','😎','🤔','😅','😭','😡','👍','👎','👏','🙏','💪','🙌','👌','✌️','🎉','🔥','💯','❤️','💔','😴','🤝','😇','🥳','😜','🤗','😏','😬','🤯','😱','😳','🥺','😋','😛','🤪','😷','🤒','🤕','👀','🐶','🐱','🌹','🍀','☕','🍺','🎁','⚡','✨','🌟','🌈','☀️','🌙','💬','✅','❌','⚠️','🚀','💡','📌','📎','🎵','⭐','🍜','🍉','🍎','🍰','💻','📱','🎮','⚽','🏀','🥇','😺','🙈','🙉','🙊'];

function insertAtCursor(ta, text) {
  if (!ta) return;
  const start = ta.selectionStart || 0;
  const end = ta.selectionEnd || 0;
  const val = ta.value || '';
  ta.value = val.slice(0, start) + text + val.slice(end);
  const pos = start + text.length;
  ta.selectionStart = ta.selectionEnd = pos;
  ta.focus();
  autoGrow();
}

function buildEmojiPanel() {
  const panel = $('#emojiPanel');
  if (!panel || panel.dataset.built) return;
  panel.dataset.built = '1';
  for (const emo of EMOJIS) {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = emo;
    b.addEventListener('click', () => insertAtCursor($('#textInput'), emo));
    panel.appendChild(b);
  }
}

function toggleEmojiPanel(force) {
  const panel = $('#emojiPanel');
  if (!panel) return;
  const show = force === undefined ? panel.classList.contains('is-hidden') : !!force;
  panel.classList.toggle('is-hidden', !show);
}

function bindEmoji() {
  buildEmojiPanel();
  const btn = $('#emojiBtn');
  if (btn) btn.addEventListener('click', (e) => { e.stopPropagation(); toggleEmojiPanel(); });
  const panel = $('#emojiPanel');
  if (panel) panel.addEventListener('click', (e) => e.stopPropagation());
  document.addEventListener('click', () => toggleEmojiPanel(false));
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') toggleEmojiPanel(false); });
}

function bindDnd() {
  const hasFiles = (e) => {
    const dt = e.dataTransfer;
    if (!dt) return false;
    if (dt.types) { for (let i = 0; i < dt.types.length; i += 1) if (dt.types[i] === 'Files') return true; return false; }
    return !!(dt.files && dt.files.length);
  };
  const overlay = $('#dropOverlay');
  const appVisible = () => { const a = $('#app'); return a && !a.classList.contains('is-hidden'); };
  const vaultVisible = () => { const v = $('#vaultPage'); return v && !v.classList.contains('is-hidden'); };
  let depth = 0;
  const hide = () => { depth = 0; if (overlay) overlay.classList.add('is-hidden'); };
  document.addEventListener('dragenter', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    if (!appVisible() || vaultVisible()) return;
    depth += 1;
    if (overlay) overlay.classList.remove('is-hidden');
  });
  document.addEventListener('dragover', (e) => { if (hasFiles(e)) e.preventDefault(); });
  document.addEventListener('dragleave', () => {
    if (depth <= 0) return;
    depth -= 1;
    if (depth === 0) hide();
  });
  document.addEventListener('drop', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    const files = Array.from((e.dataTransfer && e.dataTransfer.files) || []);
    hide();
    if (!appVisible() || vaultVisible() || !files.length) return;
    addFiles(files);
    showToast(`已添加 ${files.length} 个文件`, 'info');
  });
}

function bindComposer() {
  const ta = $('#textInput');
  ta.addEventListener('input', autoGrow);
  ta.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      $('#composer').requestSubmit();
    }
  });
  $('#composer').addEventListener('submit', (e) => {
    e.preventDefault();
    sendMessage();
  });
  $('#attachBtn').addEventListener('click', () => $('#fileInput').click());
  $('#fileInput').addEventListener('change', (e) => {
    addFiles(Array.from(e.target.files || []));
    e.target.value = '';
  });
}

function renderSettingsForm() {
  const set = (id, val) => { const el = $(id); if (el) el.value = val; };
  set('#setPoll', settings.pollInterval);
  set('#setDays', settings.recentDays);
  const am = $('#setAutoMedia'); if (am) am.checked = !!settings.autoLoadMedia;
  const ce = $('#setCache'); if (ce) ce.checked = !!settings.cacheEnabled;
  const vc = $('#setVideoCache'); if (vc) vc.checked = !!settings.videoAutoCache;
  const ic = $('#setImgCompress'); if (ic) ic.checked = settings.imageCompress !== false;
  const ie = $('#setImgEdge'); if (ie) ie.value = settings.imageMaxEdge || 1920;
  refreshCacheStats();
}

/** 刷新“本机缓存 N 个文件 / X MB” */
async function refreshCacheStats() {
  const cnt = $('#cacheCount');
  const sizeEl = $('#cacheSize');
  if (!cnt && !sizeEl) return;
  const stats = await mediaStats();
  if (cnt) cnt.textContent = String(stats.count);
  if (sizeEl) sizeEl.textContent = formatBytes(stats.bytes);
}

function openSettings() { renderSettingsForm(); const m = $('#settingsModal'); if (m) m.classList.remove('is-hidden'); }
function closeSettings() { const m = $('#settingsModal'); if (m) m.classList.add('is-hidden'); }

async function clearMediaCache() {
  for (const url of mediaCache.values()) { try { URL.revokeObjectURL(url); } catch {} }
  mediaCache.clear();
  for (const url of localUrls.values()) { try { URL.revokeObjectURL(url); } catch {} }
  localUrls.clear();
  try { await clearMedia(); } catch {}
  await refreshCacheStats();
  if (api && me) { lastSerialized = null; renderAll(false); }
  showToast('已清空本机缓存', 'success');
}

function applySettings(next) {
  settings = saveSettings(next);
  startPolling();
  lastSerialized = null;
  if (api && me) loadMessages(true); else renderAll(false);
}

function bindSettings() {
  try {
    const v = document.querySelector('script[type="module"][src*="app.js"]');
    const mm = v && v.getAttribute('src').match(/v=(\d+[a-z]?)/);
    const el = document.getElementById('appVersion');
    if (el) el.textContent = mm ? mm[1] : '未知';
  } catch {}
  const openBtn = $('#settingsBtn'); if (openBtn) openBtn.addEventListener('click', openSettings);
  const closeBtn = $('#settingsClose'); if (closeBtn) closeBtn.addEventListener('click', closeSettings);
  const modal = $('#settingsModal');
  if (modal) modal.addEventListener('click', (e) => { if (e.target.id === 'settingsModal') closeSettings(); });
  const saveBtn = $('#settingsSave');
  if (saveBtn) saveBtn.addEventListener('click', () => {
    applySettings({
      pollInterval: $('#setPoll').value,
      recentDays: $('#setDays').value,
      autoLoadMedia: $('#setAutoMedia').checked,
      cacheEnabled: $('#setCache').checked,
      videoAutoCache: $('#setVideoCache') ? $('#setVideoCache').checked : settings.videoAutoCache,
      imageCompress: $('#setImgCompress') ? $('#setImgCompress').checked : settings.imageCompress,
      imageMaxEdge: $('#setImgEdge') ? $('#setImgEdge').value : settings.imageMaxEdge
    });
    closeSettings();
    showToast('设置已保存', 'success');
  });
  const resetBtn = $('#settingsReset');
  if (resetBtn) resetBtn.addEventListener('click', () => {
    $('#setPoll').value = DEFAULT_SETTINGS.pollInterval;
    $('#setDays').value = DEFAULT_SETTINGS.recentDays;
    $('#setAutoMedia').checked = DEFAULT_SETTINGS.autoLoadMedia;
    $('#setCache').checked = DEFAULT_SETTINGS.cacheEnabled;
    if ($('#setVideoCache')) $('#setVideoCache').checked = DEFAULT_SETTINGS.videoAutoCache;
    if ($('#setImgCompress')) $('#setImgCompress').checked = DEFAULT_SETTINGS.imageCompress;
    if ($('#setImgEdge')) $('#setImgEdge').value = DEFAULT_SETTINGS.imageMaxEdge;
    showToast('已恢复默认值（点“保存设置”生效）', 'info');
  });
  const clearBtn = $('#clearCacheBtn');
  if (clearBtn) clearBtn.addEventListener('click', clearMediaCache);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeSettings(); });
}

/* ===== 个人资料 / 头像 ===== */
function openProfile() {
  if (!me) return;
  const nameEl = $('#profileName');
  if (nameEl) nameEl.textContent = '@' + me.username;
  const roomEl = $('#profileRoom');
  if (roomEl) roomEl.textContent = `${room.name} · ${roomPlatform(room)}`;
  paintAvatar($('#profileAvatar'), me.username);
  const rm = $('#avatarRemoveBtn');
  if (rm) rm.disabled = !avatarPathOf(me.username);
  const m = $('#profileModal');
  if (m) m.classList.remove('is-hidden');
}

function closeProfile() {
  const m = $('#profileModal');
  if (m) m.classList.add('is-hidden');
}

async function makeAvatarBlob(file) {
  const size = CONFIG.avatarSize || 256;
  try {
    if (typeof createImageBitmap !== 'function') throw new Error('unsupported');
    const bitmap = await createImageBitmap(file);
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d');
    const scale = Math.max(size / bitmap.width, size / bitmap.height);
    const w = Math.max(1, Math.round(bitmap.width * scale));
    const h = Math.max(1, Math.round(bitmap.height * scale));
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, size, size);
    if ('imageSmoothingQuality' in ctx) ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(bitmap, Math.round((size - w) / 2), Math.round((size - h) / 2), w, h);
    if (typeof bitmap.close === 'function') bitmap.close();
    const blob = await new Promise((resolve) => { canvas.toBlob((b) => resolve(b), 'image/jpeg', 0.9); });
    if (blob) return { blob, ext: 'jpg' };
  } catch {}
  const mime = String(file.type || '').toLowerCase();
  const ext = mime === 'image/png' ? 'png' : mime === 'image/gif' ? 'gif' : mime === 'image/webp' ? 'webp' : 'jpg';
  return { blob: file, ext };
}

async function changeAvatar(file) {
  if (!me || !api) return;
  if (!file || !String(file.type || '').startsWith('image/')) {
    showToast('请选择图片文件', 'error');
    return;
  }
  if (file.size > CONFIG.maxAvatarSize) {
    showToast(`图片不能超过 ${formatBytes(CONFIG.maxAvatarSize)}`, 'error');
    return;
  }
  const btn = $('#avatarPickBtn');
  if (btn) { btn.disabled = true; btn.textContent = '上传中…'; }
  try {
    const { blob, ext } = await makeAvatarBlob(file);
    const oldPath = avatarPathOf(me.username);
    const path = await api.uploadAvatar(`${safeFileName(me.username)}.${ext}`, blob);
    await api.updateUser(me.username, { avatar: path });
    if (oldPath && oldPath !== path) await api.removeFile(oldPath);
    usersLoaded = false;
    await loadUsersMap();
    paintAvatar($('#profileAvatar'), me.username);
    paintTopAvatar();
    lastSerialized = null;
    renderAll(false);
    const rm = $('#avatarRemoveBtn');
    if (rm) rm.disabled = false;
    showToast('头像已更新', 'success');
  } catch (err) {
    showToast('头像上传失败：' + (err.message || '未知错误'), 'error');
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '更换头像'; }
  }
}

async function removeAvatar() {
  if (!me || !api) return;
  const oldPath = avatarPathOf(me.username);
  if (!oldPath) { showToast('当前还没有头像', 'info'); return; }
  try {
    await api.updateUser(me.username, { avatar: '' });
    await api.removeFile(oldPath);
    usersLoaded = false;
    await loadUsersMap();
    paintAvatar($('#profileAvatar'), me.username);
    paintTopAvatar();
    lastSerialized = null;
    renderAll(false);
    const rm = $('#avatarRemoveBtn');
    if (rm) rm.disabled = true;
    showToast('已移除头像', 'success');
  } catch (err) {
    showToast('移除失败：' + (err.message || '未知错误'), 'error');
  }
}

function bindProfile() {
  const open = $('#profileBtn');
  if (open) open.addEventListener('click', openProfile);
  const close = $('#profileClose');
  if (close) close.addEventListener('click', closeProfile);
  const modal = $('#profileModal');
  if (modal) modal.addEventListener('click', (e) => { if (e.target.id === 'profileModal') closeProfile(); });
  const pick = $('#avatarPickBtn');
  const input = $('#avatarInput');
  if (pick && input) pick.addEventListener('click', () => input.click());
  if (input) input.addEventListener('change', (e) => {
    const file = (e.target.files && e.target.files[0]) || null;
    e.target.value = '';
    if (file) changeAvatar(file);
  });
  const rm = $('#avatarRemoveBtn');
  if (rm) rm.addEventListener('click', removeAvatar);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeProfile(); });
}

/* ===== 永久存放（文件库，独立存放在仓库 vault/ 下） ===== */
let vault = { categories: [], items: [] };
let vaultView = 'grid';
let vaultFilter = 'all';
let vaultFolder = '';

function vaultViewKey() { return 'openchat_vault_view::' + room.id; }
function loadVaultView() {
  try { return localStorage.getItem(vaultViewKey()) === 'list' ? 'list' : 'grid'; } catch { return 'grid'; }
}
function saveVaultView(v) { try { localStorage.setItem(vaultViewKey(), v); } catch {} }

function vaultFilterKey() { return 'openchat_vault_filter::' + room.id; }
function loadVaultFilter() {
  try { return localStorage.getItem(vaultFilterKey()) || 'all'; } catch { return 'all'; }
}
function saveVaultFilter(v) { try { localStorage.setItem(vaultFilterKey(), v); } catch {} }

function defaultVaultCategories() {
  return Object.entries(VAULT_CATEGORIES).map(([id, meta]) => ({ id, name: meta.label, icon: meta.icon, folders: [] }));
}

function normalizeVaultCategories(raw) {
  const src = Array.isArray(raw) && raw.length ? raw : defaultVaultCategories();
  const seen = new Set();
  const out = [];
  for (const c of src) {
    if (!c || typeof c !== 'object') continue;
    const id = String(c.id || '').trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const folderSeen = new Set();
    const folders = [];
    for (const f of (Array.isArray(c.folders) ? c.folders : [])) {
      if (!f || typeof f !== 'object') continue;
      const fid = String(f.id || '').trim();
      if (!fid || folderSeen.has(fid)) continue;
      folderSeen.add(fid);
      folders.push({ id: fid, name: String(f.name || '未命名'), createdAt: f.createdAt || '' });
    }
    const fallback = VAULT_CATEGORIES[id] || { label: '未命名', icon: '🏷️' };
    out.push({
      id,
      name: String(c.name || fallback.label),
      icon: String(c.icon || fallback.icon),
      folders
    });
  }
  return out.length ? out : defaultVaultCategories();
}

function ensureVault() {
  if (!Array.isArray(vault.items)) vault.items = [];
  vault.categories = normalizeVaultCategories(vault.categories);
}

function vaultCategoryOf(it) {
  ensureVault();
  const saved = it && it.category;
  if (saved && vault.categories.some((c) => c.id === saved)) return saved;
  const guess = categoryOf(it && it.mime, it && it.name);
  if (vault.categories.some((c) => c.id === guess)) return guess;
  return vault.categories[0] ? vault.categories[0].id : 'other';
}

function vaultCatById(id) {
  ensureVault();
  return vault.categories.find((c) => c.id === id) || null;
}

function vaultFolderOf(it) {
  const cat = vaultCatById(vaultCategoryOf(it));
  const fid = it && it.folder ? String(it.folder) : '';
  if (!cat || !fid) return '';
  return cat.folders.some((f) => f.id === fid) ? fid : '';
}

function vaultFolderName(it) {
  const fid = vaultFolderOf(it);
  if (!fid) return '';
  const cat = vaultCatById(vaultCategoryOf(it));
  const f = cat && cat.folders.find((x) => x.id === fid);
  return f ? f.name : '';
}

function vaultFiltersHtml(items) {
  ensureVault();
  const counts = {};
  for (const it of items) {
    const cat = vaultCategoryOf(it);
    counts[cat] = (counts[cat] || 0) + 1;
  }
  const allActive = vaultFilter === 'all' ? ' is-active' : '';
  let html = `<button type="button" class="vault-chip${allActive}" data-vault-filter="all"><span class="chip-icon">📚</span><span>全部</span><span class="chip-count">${items.length}</span></button>`;
  for (const c of vault.categories) {
    const n = counts[c.id] || 0;
    if (n === 0 && vaultFilter !== c.id && vaultFilter !== 'all') continue;
    if (n === 0 && vaultFilter === 'all') continue;
    const active = vaultFilter === c.id ? ' is-active' : '';
    html += `<button type="button" class="vault-chip${active}" data-vault-filter="${escapeHtml(c.id)}"><span class="chip-icon">${c.icon}</span><span>${escapeHtml(c.name)}</span><span class="chip-count">${n}</span></button>`;
  }
  if (isAdmin) {
    html += '<button type="button" class="vault-chip vault-chip-add" data-vault-add="category"><span class="chip-icon">＋</span><span>分类</span></button>';
    if (vaultFilter !== 'all') {
      html += '<button type="button" class="vault-chip vault-chip-act" data-vault-rename="category">✎ 改名</button>';
    }
  }
  return html;
}

function vaultFoldersHtml(cat) {
  if (!cat) return '';
  let html = `<button type="button" class="vault-chip${vaultFolder ? '' : ' is-active'}" data-vault-folder=""><span class="chip-icon">📂</span><span>全部文件</span></button>`;
  for (const f of cat.folders) {
    const active = vaultFolder === f.id ? ' is-active' : '';
    html += `<button type="button" class="vault-chip${active}" data-vault-folder="${escapeHtml(f.id)}"><span class="chip-icon">📁</span><span>${escapeHtml(f.name)}</span></button>`;
  }
  if (isAdmin) {
    html += '<button type="button" class="vault-chip vault-chip-add" data-vault-add="folder"><span class="chip-icon">＋</span><span>文件夹</span></button>';
    if (vaultFolder) html += '<button type="button" class="vault-chip vault-chip-act" data-vault-rename="folder">✎ 改名</button>';
  }
  return html;
}

function vaultTimeLabel(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day} ${formatTime(iso)}`;
}

function vaultItemHtml(it) {
  const kind = it.kind || 'file';
  const cat = vaultCatById(vaultCategoryOf(it)) || { name: '未分类', icon: '📦' };
  const badge = `<span class="vault-badge">${escapeHtml(cat.name)}</span>`;
  const thumb = kind === 'image'
    ? `<div class="vault-thumb" data-vault-thumb="${escapeHtml(it.path)}">${badge}<span class="vault-thumb-ph">🖼️</span></div>`
    : `<div class="vault-thumb">${badge}<span class="vault-thumb-icon">${cat.icon}</span></div>`;
  const folderName = vaultFolderName(it);
  const folderTag = folderName ? `<span class="vault-folder-tag" title="${escapeHtml(folderName)}">📁 ${escapeHtml(folderName)}</span>` : '';
  const previewBtn = (kind === 'image' || kind === 'video')
    ? `<button type="button" class="ghost-btn sm" data-vault-action="preview" data-vault-id="${escapeHtml(it.id)}">预览</button>` : '';
  const deleteBtn = isAdmin
    ? `<button type="button" class="ghost-btn sm danger" data-vault-action="delete" data-vault-id="${escapeHtml(it.id)}">删除</button>` : '';
  return `<div class="vault-item">
    ${thumb}
    <div class="vault-info">
      <span class="vault-name" title="${escapeHtml(it.name)}">${escapeHtml(it.name)}</span>
      <span class="vault-meta">${formatBytes(it.size)} · ${escapeHtml(it.uploader || '未知')} · ${vaultTimeLabel(it.time)}</span>
      ${folderTag}
    </div>
    <div class="vault-item-actions">
      ${previewBtn}
      <button type="button" class="ghost-btn sm" data-vault-action="download" data-vault-id="${escapeHtml(it.id)}">下载</button>
      ${deleteBtn}
    </div>
  </div>`;
}

function renderVault() {
  const listEl = $('#vaultList');
  if (!listEl) return;
  ensureVault();
  if (vaultFilter !== 'all' && !vault.categories.some((c) => c.id === vaultFilter)) {
    vaultFilter = 'all';
    vaultFolder = '';
  }
  if (vaultFilter === 'all') vaultFolder = '';
  const cat = vaultFilter === 'all' ? null : vault.categories.find((c) => c.id === vaultFilter);
  if (cat && vaultFolder && !cat.folders.some((f) => f.id === vaultFolder)) vaultFolder = '';

  vaultView = vaultView === 'list' ? 'list' : 'grid';
  listEl.className = 'vault-list ' + vaultView;
  document.querySelectorAll('[data-vault-view]').forEach((b) => {
    b.classList.toggle('is-active', b.getAttribute('data-vault-view') === vaultView);
  });

  const all = vault.items.slice().sort((a, b) => String(b.time || '').localeCompare(String(a.time || '')));
  const filtersEl = $('#vaultFilters');
  if (filtersEl) filtersEl.innerHTML = vaultFiltersHtml(all);
  const foldersEl = $('#vaultFolders');
  if (foldersEl) {
    foldersEl.innerHTML = vaultFoldersHtml(cat);
    foldersEl.classList.toggle('is-hidden', !cat);
  }

  let items = all;
  if (cat) items = items.filter((it) => vaultCategoryOf(it) === cat.id);
  if (vaultFolder) items = items.filter((it) => vaultFolderOf(it) === vaultFolder);
  listEl.innerHTML = items.map(vaultItemHtml).join('');

  const emptyEl = $('#vaultEmpty');
  if (emptyEl) {
    const base = vaultFilter === 'all'
      ? '还没有存放任何文件'
      : (vaultFolder ? '该文件夹下还没有文件' : '该分类下还没有文件');
    emptyEl.textContent = base + (isAdmin ? '' : '（仅管理员可上传）');
    emptyEl.classList.toggle('is-hidden', items.length > 0);
  }
  const sub = $('#vaultSub');
  if (sub) {
    const total = all.reduce((sum, it) => sum + (Number(it.size) || 0), 0);
    sub.textContent = `${all.length} 个文件 · 共 ${formatBytes(total)}`;
  }
  const roleEl = $('#vaultRole');
  if (roleEl) {
    roleEl.textContent = isAdmin ? '管理员' : '只读';
    roleEl.className = 'vault-role' + (isAdmin ? ' is-admin' : '');
  }
  const uploadBtn = $('#vaultUploadBtn');
  if (uploadBtn) uploadBtn.classList.toggle('is-hidden', !isAdmin);
  hydrateVaultThumbs(listEl);
}

function hydrateVaultThumbs(box) {
  box.querySelectorAll('[data-vault-thumb]:not([data-hydrated])').forEach((el) => {
    el.setAttribute('data-hydrated', '1');
    const path = el.getAttribute('data-vault-thumb');
    loadMedia(path).then((url) => {
      const img = document.createElement('img');
      img.src = url; img.alt = ''; img.loading = 'lazy';
      el.innerHTML = '';
      el.appendChild(img);
    }).catch(() => {});
  });
}

async function refreshVault() {
  if (!api) return;
  try {
    vault = await api.loadVault();
    ensureVault();
    renderVault();
  } catch (err) {
    showToast('读取存放文件失败：' + (err.message || '未知错误'), 'error');
  }
}

async function openVault() {
  if (!api || !me) return;
  const page = $('#vaultPage');
  if (!page) return;
  const pathEl = $('#vaultPath');
  if (pathEl) pathEl.textContent = `${room.name} · 永久存放区`;
  vaultView = loadVaultView();
  vaultFilter = loadVaultFilter();
  vaultFolder = '';
  renderVault();
  page.classList.remove('is-hidden');
  await refreshVault();
}

function closeVault() {
  const page = $('#vaultPage');
  if (!page) return;
  page.classList.add('is-hidden');
  page.classList.remove('is-drag');
}

async function vaultUpload(files) {
  if (!api || !me) return;
  if (!isAdmin) { showToast('仅管理员可上传文件（当前密钥权限不足）', 'error'); return; }
  const list = Array.from(files || []).filter(Boolean);
  if (!list.length) return;
  const targetCat = vaultFilter !== 'all' ? vaultFilter : '';
  const targetFolder = vaultFilter !== 'all' ? vaultFolder : '';
  const btn = $('#vaultUploadBtn');
  if (btn) { btn.disabled = true; btn.textContent = '上传中…'; }
  let ok = 0;
  try {
    for (const f of list) {
      if (f.size > roomMaxFileSize(room)) {
        showToast(`「${f.name}」超过 ${formatBytes(roomMaxFileSize(room))} 限制`, 'error');
        continue;
      }
      try {
        const id = makeId();
        const path = await api.uploadVaultFile(id, f, safeFileName(f.name));
        let catId = targetCat;
        if (!catId) {
          const guess = categoryOf(f.type, f.name);
          catId = vault.categories.some((c) => c.id === guess)
            ? guess
            : (vault.categories[0] ? vault.categories[0].id : 'other');
        }
        vault.items.push({
          id,
          name: f.name,
          path,
          size: f.size,
          mime: f.type || '',
          kind: kindOf(f.type, f.name),
          category: catId,
          folder: targetFolder || '',
          uploader: me.username,
          time: new Date().toISOString()
        });
        ok += 1;
        renderVault();
      } catch (err) {
        showToast(`「${f.name}」上传失败：${err.message}`, 'error');
      }
    }
    if (ok) {
      await api.saveVault(vault);
      showToast(`已存放 ${ok} 个文件`, 'success');
    }
  } catch (err) {
    showToast('保存失败：' + (err.message || '未知错误'), 'error');
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '上传文件'; }
  }
}

async function vaultCreateCategory() {
  if (!api || !me) return;
  if (!isAdmin) { showToast('仅管理员可管理分类', 'error'); return; }
  const input = window.prompt('新分类名称', '');
  if (input === null) return;
  const name = String(input).trim();
  if (!name) { showToast('分类名称不能为空', 'error'); return; }
  ensureVault();
  const id = 'cat-' + makeId();
  vault.categories.push({ id, name, icon: '🏷️', folders: [] });
  try {
    await api.saveVault(vault);
    vaultFilter = id;
    vaultFolder = '';
    saveVaultFilter(id);
    renderVault();
    showToast(`已创建分类「${name}」`, 'success');
  } catch (err) {
    vault.categories = vault.categories.filter((c) => c.id !== id);
    renderVault();
    showToast('创建分类失败：' + (err.message || '未知错误'), 'error');
  }
}

async function vaultRenameCategory() {
  if (!isAdmin) { showToast('仅管理员可管理分类', 'error'); return; }
  const cat = vaultFilter === 'all' ? null : vaultCatById(vaultFilter);
  if (!cat) return;
  const input = window.prompt('重命名分类', cat.name);
  if (input === null) return;
  const name = String(input).trim();
  if (!name || name === cat.name) return;
  const old = cat.name;
  cat.name = name;
  try {
    await api.saveVault(vault);
    renderVault();
    showToast('分类已重命名', 'success');
  } catch (err) {
    cat.name = old;
    renderVault();
    showToast('重命名失败：' + (err.message || '未知错误'), 'error');
  }
}

async function vaultCreateFolder() {
  if (!isAdmin) { showToast('仅管理员可新建文件夹', 'error'); return; }
  const cat = vaultFilter === 'all' ? null : vaultCatById(vaultFilter);
  if (!cat) { showToast('请先选择一个分类', 'info'); return; }
  const input = window.prompt(`在「${cat.name}」里新建文件夹`, '');
  if (input === null) return;
  const name = String(input).trim();
  if (!name) { showToast('文件夹名称不能为空', 'error'); return; }
  const id = 'fd-' + makeId();
  try {
    // Git 不能提交空目录，这里会写入一个名为 1 的空白文件占位
    await api.createVaultFolder(cat.id, id);
    cat.folders.push({ id, name, createdAt: new Date().toISOString() });
    await api.saveVault(vault);
    vaultFolder = id;
    renderVault();
    showToast(`已新建文件夹「${name}」`, 'success');
  } catch (err) {
    cat.folders = cat.folders.filter((f) => f.id !== id);
    renderVault();
    showToast('新建文件夹失败：' + (err.message || '未知错误'), 'error');
  }
}

async function vaultRenameFolder() {
  if (!isAdmin) { showToast('仅管理员可管理文件夹', 'error'); return; }
  const cat = vaultFilter === 'all' ? null : vaultCatById(vaultFilter);
  const folder = cat && cat.folders.find((f) => f.id === vaultFolder);
  if (!folder) return;
  const input = window.prompt('重命名文件夹', folder.name);
  if (input === null) return;
  const name = String(input).trim();
  if (!name || name === folder.name) return;
  const old = folder.name;
  folder.name = name;
  try {
    await api.saveVault(vault);
    renderVault();
    showToast('文件夹已重命名', 'success');
  } catch (err) {
    folder.name = old;
    renderVault();
    showToast('重命名失败：' + (err.message || '未知错误'), 'error');
  }
}

async function vaultPreview(it) {
  if (!api || !it) return;
  try {
    const url = await loadMedia(it.path);
    openLightbox(url, it.kind === 'video' ? 'video' : 'image');
  } catch (err) {
    showToast('预览失败：' + err.message, 'error');
  }
}

async function vaultDownload(it) {
  if (!api || !it) return;
  try {
    const url = await loadMedia(it.path);
    const a = document.createElement('a');
    a.href = url; a.download = it.name || 'file';
    document.body.appendChild(a); a.click(); a.remove();
  } catch (err) {
    showToast('下载失败：' + err.message, 'error');
  }
}

async function vaultDelete(it) {
  if (!api || !it) return;
  if (!isAdmin) { showToast('仅管理员可删除文件', 'error'); return; }
  if (!window.confirm(`确定从永久存放中删除「${it.name}」吗？`)) return;
  try {
    await api.removeFile(it.path);
    vault.items = vault.items.filter((x) => x.id !== it.id);
    await api.saveVault(vault);
    renderVault();
    showToast('已删除', 'success');
  } catch (err) {
    showToast('删除失败：' + (err.message || '未知错误'), 'error');
  }
}

function bindVault() {
  const openBtn = $('#vaultBtn');
  if (openBtn) openBtn.addEventListener('click', openVault);
  const closeBtn = $('#vaultClose');
  if (closeBtn) closeBtn.addEventListener('click', closeVault);
  const pick = $('#vaultUploadBtn');
  const input = $('#vaultFileInput');
  if (pick && input) pick.addEventListener('click', () => input.click());
  if (input) input.addEventListener('change', (e) => {
    const files = Array.from(e.target.files || []);
    e.target.value = '';
    if (files.length) vaultUpload(files);
  });
  document.querySelectorAll('[data-vault-view]').forEach((b) => {
    b.addEventListener('click', () => {
      vaultView = b.getAttribute('data-vault-view') === 'list' ? 'list' : 'grid';
      saveVaultView(vaultView);
      renderVault();
    });
  });
  const page = $('#vaultPage');
  if (page) {
    page.addEventListener('click', (e) => {
      const addBtn = e.target.closest && e.target.closest('[data-vault-add]');
      if (addBtn) {
        if (addBtn.getAttribute('data-vault-add') === 'category') vaultCreateCategory();
        else vaultCreateFolder();
        return;
      }
      const renBtn = e.target.closest && e.target.closest('[data-vault-rename]');
      if (renBtn) {
        if (renBtn.getAttribute('data-vault-rename') === 'category') vaultRenameCategory();
        else vaultRenameFolder();
        return;
      }
      const folderChip = e.target.closest && e.target.closest('[data-vault-folder]');
      if (folderChip) {
        vaultFolder = folderChip.getAttribute('data-vault-folder') || '';
        renderVault();
        return;
      }
      const chip = e.target.closest && e.target.closest('[data-vault-filter]');
      if (chip) {
        const next = chip.getAttribute('data-vault-filter');
        vaultFilter = next === 'all' || vaultCatById(next) ? next : 'all';
        vaultFolder = '';
        saveVaultFilter(vaultFilter);
        renderVault();
        return;
      }
      const btn = e.target.closest && e.target.closest('[data-vault-action]');
      if (!btn) return;
      const id = btn.getAttribute('data-vault-id');
      const it = vault.items.find((x) => x.id === id);
      if (!it) return;
      const act = btn.getAttribute('data-vault-action');
      if (act === 'preview') vaultPreview(it);
      else if (act === 'download') vaultDownload(it);
      else if (act === 'delete') vaultDelete(it);
    });
    const hasFiles = (e) => !!(e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files'));
    page.addEventListener('dragover', (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      e.stopPropagation();
      page.classList.add('is-drag');
    });
    page.addEventListener('dragleave', (e) => {
      if (e.target !== page) return;
      page.classList.remove('is-drag');
    });
    page.addEventListener('drop', (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      e.stopPropagation();
      page.classList.remove('is-drag');
      if (!isAdmin) { showToast('仅管理员可上传文件（当前密钥权限不足）', 'error'); return; }
      vaultUpload(Array.from((e.dataTransfer && e.dataTransfer.files) || []));
    });
  }
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeVault(); });
}

/* ===== 聊天室切换（两个聊天室完全独立，切换即重载当前房间会话） ===== */
function switchRoom(id) {
  const target = findRoom(id);
  if (!target || target.id === room.id) return;
  stopPolling();
  Session.setActiveRoom(target.id);
  try {
    const url = new URL(location.href);
    url.searchParams.set('room', target.id);
    url.searchParams.delete('dm');
    url.searchParams.delete('peer');
    location.replace(url.toString());
  } catch {
    location.reload();
  }
}

function buildRoomPicker() {
  const box = $('#authRoomPicker');
  if (!box) return;
  box.innerHTML = '';
  for (const r of CONFIG.rooms) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'room-pick' + (r.id === room.id ? ' is-active' : '');
    b.innerHTML = `<span class="room-pick-name">${escapeHtml(r.name)}</span>`;
    b.addEventListener('click', () => switchRoom(r.id));
    box.appendChild(b);
  }
}

function toggleRoomMenu(force) {
  const menu = $('#roomMenu');
  const btn = $('#roomBtn');
  if (!menu) return;
  const show = force === undefined ? menu.classList.contains('is-hidden') : !!force;
  menu.classList.toggle('is-hidden', !show);
  if (btn) btn.setAttribute('aria-expanded', show ? 'true' : 'false');
}

function buildRoomMenu() {
  const menu = $('#roomMenu');
  if (!menu) return;
  menu.innerHTML = '';
  for (const r of CONFIG.rooms) {
    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'room-item' + (r.id === room.id ? ' is-active' : '');
    item.innerHTML = `<span class="room-item-name">${escapeHtml(r.name)}</span><small>${escapeHtml(roomPlatform(r))}</small>`;
    item.addEventListener('click', () => { toggleRoomMenu(false); switchRoom(r.id); });
    menu.appendChild(item);
  }
}

function bindRooms() {
  buildRoomPicker();
  buildRoomMenu();
  const btn = $('#roomBtn');
  if (btn) btn.addEventListener('click', (e) => { e.stopPropagation(); toggleRoomMenu(); });
  const menu = $('#roomMenu');
  if (menu) menu.addEventListener('click', (e) => e.stopPropagation());
  document.addEventListener('click', () => toggleRoomMenu(false));
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') toggleRoomMenu(false); });
}

/* ===== 单独聊天室：创建、进入、自动受邀、退出删除 ===== */
const DM_SEEN_KEY = `openchat_dm_seen::${room.id}`;

function readSeen() {
  try {
    const arr = JSON.parse(localStorage.getItem(DM_SEEN_KEY) || '[]');
    return Array.isArray(arr) ? arr : [];
  } catch { return []; }
}

function writeSeen(list) {
  try { localStorage.setItem(DM_SEEN_KEY, JSON.stringify([...new Set(list)].slice(-300))); } catch {}
}

function jumpToDm(peer) {
  try {
    const url = new URL(location.href);
    url.searchParams.set('room', room.id);
    url.searchParams.set('dm', '1');
    if (peer) url.searchParams.set('peer', peer); else url.searchParams.delete('peer');
    location.href = url.toString();
  } catch {
    location.href = `?room=${encodeURIComponent(room.id)}&dm=1&peer=${encodeURIComponent(peer || '')}`;
  }
}

/** 面板上“回到已有私聊”的目标 */
let dmSheetJump = null;

/**
 * 看某个人的文件夹：返回 { busy, peers[] }
 * 只要里面有任何“不是跟我这条”的文件，就算他正在单独聊天（文件名是 1 也算）。
 */
async function inspectUserFolder(username, selfName) {
  const files = await api.listDmFolder(username);
  const mine = `${selfName}.json`;
  const others = files.filter((n) => n !== mine);
  return { busy: others.length > 0, files, others };
}

function otherNameOf(record, selfName) {
  const me_ = String(selfName || '').toLowerCase();
  if (record && String(record.from || '').toLowerCase() !== me_) return record.from || '';
  if (record && String(record.to || '').toLowerCase() !== me_) return record.to || '';
  return '';
}

function dmSheetMarkup(name, state) {
  const { hint, label, disabled } = state;
  return `
    <div class="dm-sheet-card" role="dialog" aria-label="与 ${escapeHtml(name)} 互动">
      <div class="dm-sheet-head">
        <span class="dm-sheet-avatar" style="background:${colorFor(name)}">${escapeHtml(initial(name))}</span>
        <span class="dm-sheet-name">@${escapeHtml(name)}</span>
      </div>
      ${hint ? `<p class="dm-sheet-hint">${escapeHtml(hint)}</p>` : ''}
      <button type="button" class="dm-sheet-btn primary" id="dmCreateBtn" ${disabled ? 'disabled' : ''}>${escapeHtml(label)}</button>
      <button type="button" class="dm-sheet-btn" id="dmCancelBtn">取消</button>
    </div>`;
}

let dmSheetOpenedAt = 0;
let dmTapAt = 0;

function openDmSheet(author) {
  try {
    openDmSheetInner(author);
  } catch (err) {
    showToast('打开单独聊天面板失败：' + ((err && err.message) || '未知错误'), 'error');
  }
}

function openDmSheetInner(author) {
  const name = String(author || '').trim();
  if (!name || (me && name.toLowerCase() === me.username.toLowerCase())) return;
  closeDmSheet();
  dmSheetJump = null;

  const mask = document.createElement('div');
  mask.className = 'dm-sheet';
  mask.id = 'dmSheet';
  mask.innerHTML = dmSheetMarkup(name, { hint: '', label: '与他/她创建单独聊天室', disabled: false });
  const ae = document.activeElement;
  if (ae && typeof ae.blur === 'function' && ae.tagName !== 'BODY') ae.blur();
  document.body.appendChild(mask);
  dmSheetOpenedAt = Date.now();

  const apply = (state, jump) => {
    dmSheetJump = jump || null;
    const card = mask.querySelector('.dm-sheet-card');
    if (card) card.outerHTML = dmSheetMarkup(name, state);
    const b = mask.querySelector('#dmCreateBtn');
    if (b) b.addEventListener('click', onClickCreate);
  };

  async function onClickCreate(e) {
    const b = e.currentTarget;
    if (dmSheetJump) {
      const peer = dmSheetJump;
      closeDmSheet();
      jumpToDm(peer);
      return;
    }
    b.disabled = true;
    b.textContent = '正在创建…';
    try {
      const mine = await inspectUserFolder(me.username, name);
      const mineBusy = mine.others.length > 0;          // 我自己已经有别的私聊
      const record = await safeRecord(me.username, name);
      if (record && otherNameOf(record.data, me.username) === name) {
        closeDmSheet();
        jumpToDm(name);
        return;
      }
      if (mineBusy && !record) {
        apply({ hint: '你已经在另一个单独聊天室里了，同一时间只能有一个', label: '回到我的单独聊天室', disabled: false },
          await guessMyPeer(name));
        return;
      }
      const theirs = await inspectUserFolder(name, me.username);
      if (theirs.busy) {
        apply({ hint: 'TA 已经在单独聊天室里了，暂时不能发起', label: 'TA 已在单独聊天室中', disabled: true });
        return;
      }
      await api.createDm(me.username, name);
      const seen = readSeen();
      seen.push(name);
      writeSeen(seen);
      closeDmSheet();
      jumpToDm(name);
    } catch (err) {
      b.disabled = false;
      b.textContent = '与他/她创建单独聊天室';
      showToast('创建失败：' + ((err && err.message) || '网络异常'), 'error');
    }
  }

  const btn = mask.querySelector('#dmCreateBtn');
  btn.addEventListener('click', onClickCreate);
  mask.addEventListener('click', (e) => {
    if (e.target !== mask) return;
    if (Date.now() - dmSheetOpenedAt < 350) return;
    closeDmSheet();
  });
  mask.querySelector('#dmCancelBtn').addEventListener('click', closeDmSheet);

  (async () => {
    if (!api) return;
    const mine = await inspectUserFolder(me.username, name);
    const record = await safeRecord(me.username, name);
    if (record) {
      apply({ hint: '你们已经有一个单独聊天室了', label: '进入单独聊天室', disabled: false }, name);
      return;
    }
    if (mine.others.length) {
      apply({ hint: '你已经在另一个单独聊天室里了，同一时间只能有一个', label: '回到我的单独聊天室', disabled: false },
        await guessMyPeer(name));
      return;
    }
    const theirs = await inspectUserFolder(name, me.username);
    if (theirs.busy) {
      apply({ hint: 'TA 已经在单独聊天室里了，暂时不能发起', label: 'TA 已在单独聊天室中', disabled: true });
    }
  })();
}

/** 读记录，出错当没读到（不影响界面） */
async function safeRecord(a, b) {
  try { return await api.readDmRecord(a, b); } catch { return null; }
}

/** 把一个文件名解析成 { peer, record }；解析不出来返回 null */
async function resolveDmEntry(name, selfName) {
  const lowerSelf = String(selfName || '').toLowerCase();
  if (/\.json$/i.test(name)) {
    const peer = name.replace(/\.json$/i, '');
    const rec = await safeRecord(selfName, peer);
    if (rec) {
      const from = String(rec.data.from || '').toLowerCase();
      return { peer: from && from !== lowerSelf ? rec.data.from : (rec.data.to || peer), record: rec };
    }
  }
  // 名字不是 .json（比如被改成 1）：内容是一个路径，指向真正的记录
  const raw = await api.readDmRaw(selfName, name);
  const ptr = raw && raw.text ? parsePointer(raw.text) : null;
  if (ptr) {
    const rec = await safeRecord(ptr.owner, ptr.peer);
    if (rec) return { peer: rec.data.from || ptr.owner, record: rec };
  }
  return null;
}

/** 从自己文件夹里推断“我正在跟谁单独聊天” */
async function guessMyPeer(expected) {
  const files = await api.listDmFolder(me.username);
  for (const name of files) {
    const peer = name.replace(/\.json$/, '');
    if (peer === me.username) continue;
    const rec = await safeRecord(me.username, peer);
    if (rec) return peer;
    if (peer !== expected) return peer;
  }
  return expected;
}

function closeDmSheet() {
  const el = document.getElementById('dmSheet');
  if (el) el.remove();
}

/* ===== 私聊页：顶部标题 + 退出删除 ===== */
function setupDmHeader() {
  if (!isDm) return;
  const app = $('#app');
  if (app) app.classList.add('dm-mode');
  const sw = document.querySelector('.topbar .room-switch');
  if (sw) sw.style.display = 'none';

  if (document.querySelector('.dm-bar')) return;
  const bar = document.createElement('div');
  bar.className = 'dm-bar';
  bar.innerHTML = `
    <span class="dm-bar-title">与 <b>${escapeHtml(dmPeer)}</b> 的单独聊天室</span>
    <button type="button" class="dm-exit" id="dmExitBtn">退出聊天室</button>`;
  const header = document.querySelector('.topbar');
  if (header && header.parentNode) header.parentNode.insertBefore(bar, header.nextSibling);
  bar.querySelector('#dmExitBtn').addEventListener('click', exitDm);
}

function backToRoom() {
  try {
    const url = new URL(location.href);
    url.searchParams.delete('dm');
    url.searchParams.delete('peer');
    url.searchParams.set('room', room.id);
    location.replace(url.toString());
  } catch {
    location.replace(`?room=${encodeURIComponent(room.id)}`);
  }
}

let dmClosed = false;
let dmClosing = false;

function leaveDmPassive(msg) {
  if (dmClosed) return;
  dmClosed = true;
  stopPolling();
  if (api && me && dmPeer) {
    // 对方那边已经没了，自己这份残留也删掉，免得刷新后又自动进去
    api.removeDmArtifacts(me.username, dmPeer).catch(() => {});
    api.removeDmArtifacts(dmPeer, me.username).catch(() => {});
  }
  try { localStorage.removeItem(MSG_CACHE_PREFIX + cacheScope()); } catch {}
  try { localStorage.removeItem(OUTBOX_KEY); } catch {}
  showToast(msg || '单独聊天室已被对方关闭', 'info');
  setTimeout(backToRoom, 1400);
}

/** 每轮检查：记录还在不在，不在就说明对方退出了 */
async function checkDmAlive() {
  if (!isDm || dmClosed || dmClosing || !api) return;
  try {
    const rec = await api.readDmRecord(me.username, dmPeer);
    if (!rec) leaveDmPassive('对方已退出，单独聊天室已关闭');
  } catch {
    // 网络异常/服务端错误：不当作“对方退出”
  }
}

async function exitDm() {
  const ok = window.confirm('退出后将删除这个单独聊天室的所有聊天记录和附件，且对方也看不到，确定吗？');
  if (!ok) return;
  dmClosing = true;
  stopPolling();
  const btn = document.getElementById('dmExitBtn');
  if (btn) { btn.disabled = true; btn.textContent = '正在删除…'; }
  try {
    await api.deleteDmAll(me.username, dmPeer);
    try { localStorage.removeItem(MSG_CACHE_PREFIX + cacheScope()); } catch {}
    try { localStorage.removeItem(OUTBOX_KEY); } catch {}
    const seen = readSeen();
    seen.push(dmPeer);
    writeSeen(seen);
    showToast('已退出并删除该单独聊天室', 'success');
  } catch (err) {
    dmClosing = false;
    showToast('删除失败：' + ((err && err.message) || '网络异常'), 'error');
    if (btn) { btn.disabled = false; btn.textContent = '退出聊天室'; }
    return;
  }
  backToRoom();
}

/* ===== 自己文件夹里还有私聊：刷新/重开就自动进去，只能靠“退出”结束 ===== */
let dmInviteBusy = false;

async function checkDmInvites() {
  if (isDm || !api || !me || dmInviteBusy || dmClosed || dmClosing) return;
  dmInviteBusy = true;
  try {
    const files = await api.listDmFolder(me.username);
    if (!files.length) return;

    const mineLower = String(me.username).toLowerCase();
    let found = null;
    for (const name of files) {
      const entry = await resolveDmEntry(name, me.username);
      if (!entry) continue;
      const from = String(entry.record.data.from || '').toLowerCase();
      const to = String(entry.record.data.to || '').toLowerCase();
      if (from !== mineLower && to !== mineLower) continue;   // 跟我无关的残留
      found = { peer: entry.record.data.from && from !== mineLower ? entry.record.data.from : (entry.record.data.to || entry.peer) };
      break;
    }
    if (!found) return;

    const ta = $('#textInput');
    if (ta && ta.value.trim()) return;      // 正在打字不打断，下一轮再来
    showToast(`正在进入与 ${found.peer} 的单独聊天室…`, 'success');
    stopPolling();                       // 只跳一次，别重复触发
    setTimeout(() => jumpToDm(found.peer), 500);
  } finally {
    dmInviteBusy = false;
  }
}

function fillDmPeer() {
  if (!isDm) return;
  const b = document.querySelector('.dm-bar-title b');
  if (b) b.textContent = dmPeer;
}

let dmTapAtUnused = 0;

function onDmAvatarTap(e) {
  const t = e.target;
  // @面板、成员列表、已有的面板内部不触发单独聊天（点@面板的头像等于选人）
  if (t && t.closest && (t.closest('#mentionPanel') || t.closest('#membersModal') || t.closest('.dm-sheet') || t.closest('.mention-panel'))) return;
  const hit = t && t.closest ? (t.closest('.avatar[data-user]') || t.closest('.msg-author[data-user]')) : null;
  if (!hit) return;
  const now = Date.now();
  if (now - dmTapAt < 400) return;
  dmTapAt = now;
  const name = hit.getAttribute('data-user');
  if (!name) return;
  if (me && String(name).toLowerCase() === String(me.username).toLowerCase()) {
    showToast('这是你自己的头像，点对方的头像可以发起单独聊天', 'info');
    return;
  }
  openDmSheet(name);
}

function bindDm() {
  setupDmHeader();
  // 绑在 document 上做事件委托：消息重绘、换容器都不影响；click 不灵时还有 pointerup 兜底
  if (document.__dmBound) return;
  document.__dmBound = true;
  document.addEventListener('click', onDmAvatarTap, true);
}

/* ===== 群聊成员（类似 QQ 的成员列表）===== */
let membersAll = [];

function memberLetter(name) {
  const ch = String(name || '').trim().charAt(0);
  if (!ch) return '#';
  const up = ch.toUpperCase();
  return /[A-Z]/.test(up) ? up : '#';
}

function renderMembers(keyword) {
  const box = $('#membersList');
  if (!box) return;
  const k = String(keyword || '').trim().toLowerCase();
  const items = membersAll.filter((n) => !k || String(n).toLowerCase().includes(k));
  const cnt = $('#membersCount');
  if (cnt) cnt.textContent = `(${membersAll.length})`;
  if (!items.length) {
    box.innerHTML = '<div class="members-empty">没有找到成员</div>';
    return;
  }
  let html = '';
  let letter = '';
  for (const name of items) {
    const L = memberLetter(name);
    if (L !== letter) { letter = L; html += `<div class="member-group">${L}</div>`; }
    const isMe = me && String(name).toLowerCase() === String(me.username).toLowerCase();
    html += `<button type="button" class="member-row" data-user="${escapeHtml(name)}">
      ${avatarHtml(name)}
      <span class="member-name">${escapeHtml(name)}</span>
      ${isMe ? '<span class="member-tag">我</span>' : '<span class="member-hint">单独聊天</span>'}
    </button>`;
  }
  box.innerHTML = html;
  box.querySelectorAll('[data-avatar-path]').forEach((el) => paintAvatar(el, el.getAttribute('data-user')));
}

async function openMembers() {
  const modal = $('#membersModal');
  if (!modal) return;
  modal.classList.remove('is-hidden');
  const box = $('#membersList');
  if (box) box.innerHTML = '<div class="members-empty">加载中…</div>';
  try {
    const users = await api.loadUsers();
    membersAll = users.map((u) => u.username).filter(Boolean)
      .sort((a, b) => String(a).localeCompare(String(b), 'zh-Hans-CN'));
  } catch {
    membersAll = [];
  }
  renderMembers($('#membersSearch') ? $('#membersSearch').value : '');
}

function bindMembers() {
  const btn = $('#membersBtn');
  const modal = $('#membersModal');
  if (!btn || !modal) return;
  btn.addEventListener('click', () => { toggleEmojiPanel(false); closeMentionPanel(); openMembers(); });
  $('#membersClose').addEventListener('click', () => modal.classList.add('is-hidden'));
  modal.addEventListener('click', (e) => { if (e.target === modal) modal.classList.add('is-hidden'); });
  const search = $('#membersSearch');
  if (search) search.addEventListener('input', () => renderMembers(search.value));
  const list = $('#membersList');
  if (list) {
    list.addEventListener('click', (e) => {
      const row = e.target.closest && e.target.closest('.member-row');
      if (!row) return;
      const name = row.getAttribute('data-user');
      if (!name) return;
      if (me && String(name).toLowerCase() === String(me.username).toLowerCase()) {
        showToast('这是你自己', 'info');
        return;
      }
      modal.classList.add('is-hidden');
      openDmSheet(name);
    });
  }
}

/* ===== @ 提醒 ===== */
let mentionStart = -1;

function closeMentionPanel() {
  const p = $('#mentionPanel');
  if (p) p.classList.add('is-hidden');
  mentionStart = -1;
}

function renderMentionPanel(keyword) {
  const panel = $('#mentionPanel');
  if (!panel) return;
  const k = String(keyword || '').trim().toLowerCase();
  const items = membersAll.filter((n) => !k || String(n).toLowerCase().includes(k)).slice(0, 30);
  if (!items.length) {
    panel.innerHTML = '<div class="mention-empty">没有匹配的成员</div>';
  } else {
    panel.innerHTML = items.map((name) => {
      const isMe = me && String(name).toLowerCase() === String(me.username).toLowerCase();
      return `<button type="button" class="mention-row" data-user="${escapeHtml(name)}">
        ${avatarHtml(name)}<span class="mention-name">${escapeHtml(name)}</span>${isMe ? '<span class="member-tag">我</span>' : ''}
      </button>`;
    }).join('');
    panel.querySelectorAll('[data-avatar-path]').forEach((el) => paintAvatar(el, el.getAttribute('data-user')));
  }
  panel.classList.remove('is-hidden');
}

async function ensureMembersLoaded() {
  if (membersAll.length) return;
  try {
    const users = await api.loadUsers();
    membersAll = users.map((u) => u.username).filter(Boolean)
      .sort((a, b) => String(a).localeCompare(String(b), 'zh-Hans-CN'));
  } catch {}
}

async function openMentionPanel(keyword) {
  await ensureMembersLoaded();
  renderMentionPanel(keyword);
}

function insertMention(name) {
  const ta = $('#textInput');
  if (!ta) return;
  const caret = ta.selectionStart == null ? ta.value.length : ta.selectionStart;
  const start = mentionStart >= 0 ? mentionStart : caret;
  const before = ta.value.slice(0, start);
  const after = ta.value.slice(caret);
  ta.value = `${before}@${name} ${after}`;
  const pos = (before + `@${name} `).length;
  ta.focus();
  try { ta.setSelectionRange(pos, pos); } catch {}
  closeMentionPanel();
  autoGrow();
}

function bindMention() {
  const btn = $('#mentionBtn');
  const ta = $('#textInput');
  const panel = $('#mentionPanel');
  if (!btn || !ta || !panel) return;

  btn.addEventListener('click', async (e) => {
    e.stopPropagation();
    toggleEmojiPanel(false);
    if (!panel.classList.contains('is-hidden')) { closeMentionPanel(); return; }
    const caret = ta.selectionStart == null ? ta.value.length : ta.selectionStart;
    const head = ta.value.slice(0, caret);
    const m = head.match(/(^|[\s\u00a0])@([^\s@]{0,24})$/);
    mentionStart = m ? head.length - m[2].length - 1 : caret;
    await openMentionPanel(m ? m[2] : '');
  });

  panel.addEventListener('click', (e) => {
    e.stopPropagation();
    const row = e.target.closest && e.target.closest('.mention-row');
    if (row) insertMention(row.getAttribute('data-user'));
  });

  ta.addEventListener('input', () => {
    const caret = ta.selectionStart == null ? ta.value.length : ta.selectionStart;
    const head = ta.value.slice(0, caret);
    const m = head.match(/(^|[\s\u00a0])@([^\s@]{0,24})$/);
    if (!m) { if (!panel.classList.contains('is-hidden')) closeMentionPanel(); return; }
    mentionStart = head.length - m[2].length - 1;
    openMentionPanel(m[2]);
  });

  ta.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeMentionPanel(); });
  document.addEventListener('click', () => closeMentionPanel());
}

function bindApp() {
  $('#messages').addEventListener('click', (e) => {
    const rb = e.target.closest && e.target.closest('.retry-btn');
    if (rb) { retryMessage(rb.getAttribute('data-retry-id')); return; }
    const ra = e.target.closest && e.target.closest('.reply-action');
    if (ra) { const m = findMessageById(ra.getAttribute('data-reply-id')); if (m) setReplyTarget(m); return; }
    const q = e.target.closest && e.target.closest('.quote');
    if (q) { const qid = q.getAttribute('data-quote-id'); if (qid) flashMessage(qid); return; }
  });
  const replyCancelBtn = $('#replyCancel');
  if (replyCancelBtn) replyCancelBtn.addEventListener('click', clearReplyTarget);
  $('#refreshBtn').addEventListener('click', () => loadMessages(true));

  // 记录用户是否在看最新消息：贴底才自动跟随，翻历史时不打扰
  const messagesEl = $('#messages');
  if (messagesEl) {
    messagesEl.addEventListener('scroll', () => {
      stickToBottom = isNearBottom(messagesEl);
    }, { passive: true });
  }
  // 键盘弹起 / 收起、横竖屏切换后重新贴底
  const repoBottom = () => {
    const box = $('#messages');
    if (box && stickToBottom) box.scrollTop = box.scrollHeight;
  };
  if (window.visualViewport) window.visualViewport.addEventListener('resize', repoBottom);
  window.addEventListener('resize', () => setTimeout(repoBottom, 60));
  window.addEventListener('orientationchange', () => setTimeout(repoBottom, 300));
  const taInput = $('#textInput');
  if (taInput) {
    taInput.addEventListener('focus', () => {
      stickToBottom = true;
      setTimeout(() => pinBottom($('#messages'), false), 260);
    });
  }
  $('#logoutBtn').addEventListener('click', logout);
  $('#themeBtn').addEventListener('click', () => {
    const cur = document.documentElement.getAttribute('data-theme');
    const next = cur === 'dark' ? 'light' : 'dark';
    applyTheme(next);
    Session.setTheme(next);
  });
  $('#lightbox .lightbox-close').addEventListener('click', closeLightbox);
  $('#lightbox').addEventListener('click', (e) => { if (e.target.id === 'lightbox') closeLightbox(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeLightbox(); });
}

async function init() {
  initTheme();
  requestPersistence().catch(() => {});
  document.title = `hhuijk开放 · ${room.name}`;
  const roomLabel = $('#roomLabel');
  if (roomLabel) roomLabel.textContent = room.name;
  const tokenInput = $('#token');
  if (tokenInput) tokenInput.placeholder = `${room.provider === 'gitee' ? 'Gitee' : 'GitHub'} 密钥`;
  bindAuth();
  bindRooms();
  bindProfile();
  bindVault();
  bindApp();
  bindComposer();
  bindEmoji();
  bindDnd();
  bindSettings();
  bindSendRecovery();
  const u = Session.getUsername(room.id);
  if (u) $('#username').value = u;
  const resumed = await resumeSession();
  if (!resumed) {
    const enrolled = await tryAutoEnroll();
    if (!enrolled) $('#authScreen').classList.remove('is-hidden');
  }
  // 登录成功后再续发上次没发出去的消息
  if (api && me) restoreOutbox();
}

init();
