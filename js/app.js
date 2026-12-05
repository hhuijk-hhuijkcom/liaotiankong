import { CONFIG, findRoom, defaultRoom } from './config.js?v=20261205r';
import { GitHubAPI, fileToBase64 } from './api.js?v=20261205r';
import { Session } from './store.js?v=20261205r';
import { loadSettings, saveSettings, DEFAULT_SETTINGS } from './settings.js?v=20261205r';
import {
  formatBytes, safeFileName, dayKey, makeId, kindOf, mergeMessages,
  groupByDay, formatTime, formatDayLabel, escapeHtml,
  categoryOf, VAULT_CATEGORIES
} from './chat.js?v=20261205r';

const $ = (s) => document.querySelector(s);

const room = findRoom(Session.getActiveRoom()) || defaultRoom();
Session.setActiveRoom(room.id);

let api = null;
let me = null;
let usersMap = new Map();
let usersLoaded = false;
let authMode = 'login';
let pendingFiles = [];
let pollTimer = null;
let lastSerialized = null;
let serverMessages = [];
let pendingMessages = [];
const mediaCache = new Map();
let toastTimer = null;
let settings = loadSettings();
let replyTarget = null;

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
  if (!username || !password || !token) { showAuthError('请填写用户名、密码和令牌'); return; }
  if (authMode === 'register' && password !== $('#password2').value) { showAuthError('两次输入的密码不一致'); return; }
  setAuthLoading(true);
  try {
    const client = new GitHubAPI(token, CONFIG.owner, room.repo, CONFIG.branch);
    await client.getUser();
    if (authMode === 'register') {
      await client.register(username, password);
      showToast('注册成功', 'success');
    }
    const rec = await client.login(username, password);
    api = client;
    me = { username: rec.username };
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
    const client = new GitHubAPI(token, CONFIG.owner, room.repo, CONFIG.branch);
    await client.getUser();
    const users = await client.loadUsers();
    const rec = users.find((u) => u.username.toLowerCase() === username.toLowerCase());
    if (!rec) {
      Session.clear(room.id);
      return false;
    }
    api = client;
    me = { username: rec.username };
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

async function enterApp() {
  $('#authScreen').classList.add('is-hidden');
  $('#app').classList.remove('is-hidden');
  $('#currentUser').textContent = '@' + me.username;
  if (!usersLoaded) await loadUsersMap();
  paintTopAvatar();
  loadMessages(true);
  startPolling();
}

function logout() {
  stopPolling();
  closeVault();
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

async function loadMessages(scrollBottom) {
  if (!api || !me) return;
  try {
    setConn('loading');
    const msgs = await api.loadRecentMessages(settings.recentDays);
    const merged = mergeMessages(msgs);
    const serialized = JSON.stringify(merged);
    const changed = serialized !== lastSerialized;
    lastSerialized = serialized;
    serverMessages = merged;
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
    if (scrollBottom) showToast('加载失败：' + err.message, 'error');
  }
}

function renderAll(scrollBottom) {
  const combined = mergeMessages([...serverMessages, ...pendingMessages]);
  renderMessages(combined, scrollBottom);
}

function cleanupMsgUrls(m) {
  for (const a of (m.attachments || [])) {
    if (a && a._localUrl && String(a._localUrl).startsWith('blob:')) {
      try { URL.revokeObjectURL(a._localUrl); } catch {}
    }
    if (a) a._localUrl = null;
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
  const path = avatarPathOf(username);
  if (path) {
    return `<div class="avatar" style="background:${colorFor(username)}" data-avatar-path="${escapeHtml(path)}">${escapeHtml(initial(username))}</div>`;
  }
  return `<div class="avatar" style="background:${colorFor(username)}">${escapeHtml(initial(username))}</div>`;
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
        if (a._localUrl) {
          if (a.kind === 'video') {
            inner += `<div class="attach-media"><video src="${escapeHtml(a._localUrl)}" controls preload="metadata"></video></div>`;
          } else {
            inner += `<div class="attach-media" data-local-src="${escapeHtml(a._localUrl)}" data-media-kind="image"><img src="${escapeHtml(a._localUrl)}" alt="图片" loading="lazy"></div>`;
          }
        } else if (a.path) {
          inner += `<div class="attach-media" data-media-path="${escapeHtml(a.path)}" data-media-kind="${escapeHtml(a.kind)}"><div class="media-loading"><span class="spinner"></span>加载中</div></div>`;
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
  const textHtml = hasBubble ? `<div class="bubble">${quoteHtml}${m.text ? `<span class="bubble-text">${escapeHtml(m.text)}</span>` : ''}</div>` : '';
  let statusHtml = '';
  if (m._failed) {
    statusHtml = `<div class="msg-status failed">发送失败 <button type="button" class="retry-btn" data-retry-id="${escapeHtml(m.id)}">重试</button></div>`;
  } else if (m._pending) {
    statusHtml = `<div class="msg-status pending"><span class="spinner tiny"></span>发送中…</div>`;
  }
  const replyBtn = m._pending ? '' : `<button type="button" class="reply-action" data-reply-id="${escapeHtml(m.id)}" title="引用回复">引用</button>`;
  return `<div class="msg ${isMe ? 'me' : ''}${m._failed ? ' msg-failed' : ''}" data-id="${escapeHtml(m.id)}">
    ${avatarHtml(m.author)}
    <div class="msg-body">
      <div class="msg-meta"><span class="msg-author">${isMe ? '我' : escapeHtml(m.author || '未知')}</span><span>${formatTime(m.time)}</span>${replyBtn}</div>
      ${textHtml}
      ${attHtml}
      ${statusHtml}
    </div>
  </div>`;
}

function renderMessages(msgs, scrollBottom) {
  const box = $('#messages');
  const prevTop = box.scrollTop;
  const nearBottom = box.scrollHeight - prevTop - box.clientHeight < 160;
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
  // 同步定位，不用平滑滚动：避免“发送中”状态消失后列表被动画推回，产生回弹
  if (scrollBottom || nearBottom) {
    box.scrollTop = box.scrollHeight;
    requestAnimationFrame(() => { box.scrollTop = box.scrollHeight; });
  } else {
    box.scrollTop = prevTop;
  }
}

let activeDownloads = 0;
const downloadQueue = [];

function pumpDownloads() {
  const max = Math.max(1, settings.downloadThreads || 3);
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

async function loadMedia(path) {
  if (settings.cacheEnabled && mediaCache.has(path)) return mediaCache.get(path);
  const url = await scheduleDownload(async () => {
    const blob = await api.getBlob(path);
    return URL.createObjectURL(blob);
  });
  const old = mediaCache.get(path);
  if (old && old !== url) { try { URL.revokeObjectURL(old); } catch {} }
  mediaCache.set(path, url);
  return url;
}

function hydrateAvatars(box) {
  box.querySelectorAll('[data-avatar-path]:not([data-hydrated])').forEach((el) => {
    el.setAttribute('data-hydrated', '1');
    const path = el.getAttribute('data-avatar-path');
    loadMedia(path).then((url) => {
      const img = document.createElement('img');
      img.src = url;
      img.alt = '';
      img.decoding = 'async';
      img.addEventListener('load', () => el.classList.add('has-photo'));
      el.appendChild(img);
    }).catch(() => {});
  });
}

function hydrateMedia(box) {
  box.querySelectorAll('[data-media-path]:not([data-hydrated])').forEach((el) => {
    el.setAttribute('data-hydrated', '1');
    const path = el.getAttribute('data-media-path');
    const kind = el.getAttribute('data-media-kind');
    const load = async () => {
      try {
        const url = await loadMedia(path);
        el.innerHTML = '';
        if (kind === 'video') {
          const v = document.createElement('video');
          v.src = url; v.controls = true; v.preload = 'metadata';
          el.appendChild(v);
        } else {
          const img = document.createElement('img');
          img.src = url; img.alt = '图片'; img.loading = 'lazy';
          el.appendChild(img);
          el.addEventListener('click', () => openLightbox(url, kind));
        }
      } catch {
        el.innerHTML = '<div class="media-loading">加载失败</div>';
      }
    };
    if (settings.autoLoadMedia) {
      load();
    } else {
      el.innerHTML = '<button type="button" class="media-load-btn">点击加载图片/视频</button>';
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

function openLightbox(url, kind) {
  const lb = $('#lightbox');
  const c = $('.lightbox-content');
  c.innerHTML = '';
  if (kind === 'video') {
    const v = document.createElement('video');
    v.src = url; v.controls = true; v.autoplay = true;
    c.appendChild(v);
  } else {
    const img = document.createElement('img');
    img.src = url;
    c.appendChild(img);
  }
  lb.classList.remove('is-hidden');
}

function closeLightbox() {
  const lb = $('#lightbox');
  lb.classList.add('is-hidden');
  $('.lightbox-content').innerHTML = '';
}

function autoGrow() {
  const ta = $('#textInput');
  ta.style.height = 'auto';
  ta.style.height = Math.min(ta.scrollHeight, 160) + 'px';
}

function addFiles(files) {
  for (const f of files) {
    if (f.size > CONFIG.maxFileSize) {
      showToast(`「${f.name}」超过 ${formatBytes(CONFIG.maxFileSize)} 限制`, 'error');
      continue;
    }
    const isMedia = f.type.startsWith('image/') || f.type.startsWith('video/');
    const url = isMedia ? URL.createObjectURL(f) : null;
    pendingFiles.push({ file: f, url, kind: kindOf(f.type, f.name) });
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
  pendingFiles = [];
  renderPreviews();
  ta.value = '';
  clearReplyTarget();
  autoGrow();
  pendingMessages.push(localMsg);
  renderAll(true);
  processMessage(localMsg);
}

async function processMessage(localMsg) {
  try {
    const serverAtts = [];
    for (const a of localMsg.attachments) {
      if (a._file) {
        const safe = safeFileName(a.name);
        await api.uploadMedia(localMsg.id, a._file, safe);
        a.path = `${CONFIG.mediaDir}/${localMsg.id}/${safe}`;
      }
      serverAtts.push({ name: a.name, path: a.path, size: a.size, mime: a.mime, kind: a.kind });
    }
    const serverMsg = {
      id: localMsg.id,
      author: localMsg.author,
      text: localMsg.text,
      time: localMsg.time,
      attachments: serverAtts,
      reply: localMsg.reply || null
    };
    await api.appendMessage(dayKey(new Date(localMsg.time)), serverMsg);
    localMsg._pending = false;
    localMsg._failed = false;
    lastSerialized = null;
    await loadMessages(false);
  } catch (err) {
    localMsg._pending = false;
    localMsg._failed = true;
    localMsg._error = err.message;
    renderAll(false);
    showToast('发送失败：' + err.message, 'error');
  }
}

function retryMessage(id) {
  const m = pendingMessages.find((x) => x.id === id);
  if (!m || m._pending) return;
  m._failed = false;
  m._pending = true;
  m._error = null;
  renderAll(false);
  processMessage(m);
}

function startPolling() {
  stopPolling();
  pollTimer = setInterval(() => {
    if (document.visibilityState === 'visible') loadMessages(false);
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
  set('#setThreads', settings.downloadThreads);
  set('#setPoll', settings.pollInterval);
  set('#setDays', settings.recentDays);
  const am = $('#setAutoMedia'); if (am) am.checked = !!settings.autoLoadMedia;
  const ce = $('#setCache'); if (ce) ce.checked = !!settings.cacheEnabled;
  const cnt = $('#cacheCount'); if (cnt) cnt.textContent = String(mediaCache.size);
}

function openSettings() { renderSettingsForm(); const m = $('#settingsModal'); if (m) m.classList.remove('is-hidden'); }
function closeSettings() { const m = $('#settingsModal'); if (m) m.classList.add('is-hidden'); }

function clearMediaCache() {
  for (const url of mediaCache.values()) { try { URL.revokeObjectURL(url); } catch {} }
  mediaCache.clear();
  const cnt = $('#cacheCount'); if (cnt) cnt.textContent = '0';
  if (api && me) { lastSerialized = null; renderAll(false); }
  showToast('已清空附件缓存', 'success');
}

function applySettings(next) {
  settings = saveSettings(next);
  startPolling();
  lastSerialized = null;
  if (api && me) loadMessages(true); else renderAll(false);
}

function bindSettings() {
  const openBtn = $('#settingsBtn'); if (openBtn) openBtn.addEventListener('click', openSettings);
  const closeBtn = $('#settingsClose'); if (closeBtn) closeBtn.addEventListener('click', closeSettings);
  const modal = $('#settingsModal');
  if (modal) modal.addEventListener('click', (e) => { if (e.target.id === 'settingsModal') closeSettings(); });
  const saveBtn = $('#settingsSave');
  if (saveBtn) saveBtn.addEventListener('click', () => {
    applySettings({
      downloadThreads: $('#setThreads').value,
      pollInterval: $('#setPoll').value,
      recentDays: $('#setDays').value,
      autoLoadMedia: $('#setAutoMedia').checked,
      cacheEnabled: $('#setCache').checked
    });
    closeSettings();
    showToast('设置已保存', 'success');
  });
  const resetBtn = $('#settingsReset');
  if (resetBtn) resetBtn.addEventListener('click', () => {
    $('#setThreads').value = DEFAULT_SETTINGS.downloadThreads;
    $('#setPoll').value = DEFAULT_SETTINGS.pollInterval;
    $('#setDays').value = DEFAULT_SETTINGS.recentDays;
    $('#setAutoMedia').checked = DEFAULT_SETTINGS.autoLoadMedia;
    $('#setCache').checked = DEFAULT_SETTINGS.cacheEnabled;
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
  if (roomEl) roomEl.textContent = `${room.name} · ${CONFIG.owner}/${room.repo}`;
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

/* ===== 永久存放（文件库） ===== */
let vault = { items: [] };
let vaultView = 'grid';
let vaultFilter = 'all';

function vaultViewKey() { return 'openchat_vault_view::' + room.id; }
function loadVaultView() {
  try { return localStorage.getItem(vaultViewKey()) === 'list' ? 'list' : 'grid'; } catch { return 'grid'; }
}
function saveVaultView(v) { try { localStorage.setItem(vaultViewKey(), v); } catch {} }

function vaultFilterKey() { return 'openchat_vault_filter::' + room.id; }
function loadVaultFilter() {
  try {
    const saved = localStorage.getItem(vaultFilterKey()) || 'all';
    return saved === 'all' || VAULT_CATEGORIES[saved] ? saved : 'all';
  } catch { return 'all'; }
}
function saveVaultFilter(v) { try { localStorage.setItem(vaultFilterKey(), v); } catch {} }

function vaultCategoryOf(it) {
  if (it && it.category && VAULT_CATEGORIES[it.category]) return it.category;
  const cat = categoryOf(it && it.mime, it && it.name);
  return VAULT_CATEGORIES[cat] ? cat : 'other';
}

function vaultFiltersHtml(items) {
  const counts = {};
  for (const it of items) {
    const cat = vaultCategoryOf(it);
    counts[cat] = (counts[cat] || 0) + 1;
  }
  const defs = [{ id: 'all', label: '全部', icon: '📚' }]
    .concat(Object.entries(VAULT_CATEGORIES).map(([id, meta]) => ({ id, label: meta.label, icon: meta.icon })));
  let html = '';
  for (const d of defs) {
    const n = d.id === 'all' ? items.length : (counts[d.id] || 0);
    if (d.id !== 'all' && n === 0 && vaultFilter !== d.id) continue;
    const active = vaultFilter === d.id ? ' is-active' : '';
    html += `<button type="button" class="vault-chip${active}" data-vault-filter="${d.id}"><span class="chip-icon">${d.icon}</span><span>${escapeHtml(d.label)}</span><span class="chip-count">${n}</span></button>`;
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
  const meta = VAULT_CATEGORIES[vaultCategoryOf(it)] || VAULT_CATEGORIES.other;
  const badge = `<span class="vault-badge">${escapeHtml(meta.label)}</span>`;
  const thumb = kind === 'image'
    ? `<div class="vault-thumb" data-vault-thumb="${escapeHtml(it.path)}">${badge}<span class="vault-thumb-ph">🖼️</span></div>`
    : `<div class="vault-thumb">${badge}<span class="vault-thumb-icon">${meta.icon}</span></div>`;
  const previewBtn = (kind === 'image' || kind === 'video')
    ? `<button type="button" class="ghost-btn sm" data-vault-action="preview" data-vault-id="${escapeHtml(it.id)}">预览</button>` : '';
  return `<div class="vault-item">
    ${thumb}
    <div class="vault-info">
      <span class="vault-name" title="${escapeHtml(it.name)}">${escapeHtml(it.name)}</span>
      <span class="vault-meta">${formatBytes(it.size)} · ${escapeHtml(it.uploader || '未知')} · ${vaultTimeLabel(it.time)}</span>
    </div>
    <div class="vault-item-actions">
      ${previewBtn}
      <button type="button" class="ghost-btn sm" data-vault-action="download" data-vault-id="${escapeHtml(it.id)}">下载</button>
      <button type="button" class="ghost-btn sm danger" data-vault-action="delete" data-vault-id="${escapeHtml(it.id)}">删除</button>
    </div>
  </div>`;
}

function renderVault() {
  const listEl = $('#vaultList');
  if (!listEl) return;
  vaultView = vaultView === 'list' ? 'list' : 'grid';
  listEl.className = 'vault-list ' + vaultView;
  document.querySelectorAll('[data-vault-view]').forEach((b) => {
    b.classList.toggle('is-active', b.getAttribute('data-vault-view') === vaultView);
  });
  const all = vault.items.slice().sort((a, b) => String(b.time || '').localeCompare(String(a.time || '')));
  const filtersEl = $('#vaultFilters');
  if (filtersEl) filtersEl.innerHTML = vaultFiltersHtml(all);
  const items = vaultFilter === 'all' ? all : all.filter((it) => vaultCategoryOf(it) === vaultFilter);
  listEl.innerHTML = items.map(vaultItemHtml).join('');
  const emptyEl = $('#vaultEmpty');
  if (emptyEl) {
    emptyEl.textContent = vaultFilter === 'all' ? '还没有存放任何文件' : '该分类下还没有文件';
    emptyEl.classList.toggle('is-hidden', items.length > 0);
  }
  const sub = $('#vaultSub');
  if (sub) {
    const total = all.reduce((sum, it) => sum + (Number(it.size) || 0), 0);
    sub.textContent = `${all.length} 个文件 · 共 ${formatBytes(total)}`;
  }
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
  if (pathEl) pathEl.textContent = `${CONFIG.owner}/${room.repo}/${CONFIG.vaultDir}`;
  vaultView = loadVaultView();
  vaultFilter = loadVaultFilter();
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
  const list = Array.from(files || []).filter(Boolean);
  if (!list.length) return;
  if (vaultFilter !== 'all') { vaultFilter = 'all'; saveVaultFilter('all'); }
  const btn = $('#vaultUploadBtn');
  if (btn) { btn.disabled = true; btn.textContent = '上传中…'; }
  let ok = 0;
  try {
    for (const f of list) {
      if (f.size > CONFIG.maxFileSize) {
        showToast(`「${f.name}」超过 ${formatBytes(CONFIG.maxFileSize)} 限制`, 'error');
        continue;
      }
      try {
        const id = makeId();
        const path = await api.uploadVaultFile(id, f, safeFileName(f.name));
        vault.items.push({
          id,
          name: f.name,
          path,
          size: f.size,
          mime: f.type || '',
          kind: kindOf(f.type, f.name),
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
  if (!window.confirm(`确定从永久存放中删除「${it.name}」吗？`)) return;
  try {
    await api.removeFile(it.path);
    vault = { items: vault.items.filter((x) => x.id !== it.id) };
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
      const chip = e.target.closest && e.target.closest('[data-vault-filter]');
      if (chip) {
        const next = chip.getAttribute('data-vault-filter');
        vaultFilter = next === 'all' || VAULT_CATEGORIES[next] ? next : 'all';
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
    item.innerHTML = `<span class="room-item-name">${escapeHtml(r.name)}</span><small>${escapeHtml(CONFIG.owner)}/${escapeHtml(r.repo)}</small>`;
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
  document.title = `hhuijk开放 · ${room.name}`;
  const roomLabel = $('#roomLabel');
  if (roomLabel) roomLabel.textContent = room.name;
  const tokenInput = $('#token');
  if (tokenInput) tokenInput.placeholder = `访问 ${room.repo} 的令牌`;
  bindAuth();
  bindRooms();
  bindProfile();
  bindVault();
  bindApp();
  bindComposer();
  bindEmoji();
  bindDnd();
  bindSettings();
  const u = Session.getUsername(room.id);
  if (u) $('#username').value = u;
  const resumed = await resumeSession();
  if (!resumed) $('#authScreen').classList.remove('is-hidden');
}

init();
