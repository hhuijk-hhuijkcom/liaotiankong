import { CONFIG } from './config.js?v=20261205k';
import { GitHubAPI } from './api.js?v=20261205k';
import { Session } from './store.js?v=20261205k';
import { loadSettings, saveSettings, DEFAULT_SETTINGS } from './settings.js?v=20261205k';
import {
  formatBytes, safeFileName, dayKey, makeId, kindOf, mergeMessages,
  groupByDay, formatTime, formatDayLabel, escapeHtml
} from './chat.js?v=20261205k';

const $ = (s) => document.querySelector(s);

let api = null;
let me = null;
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
    const client = new GitHubAPI(token, CONFIG.owner, CONFIG.repo, CONFIG.branch);
    await client.getUser();
    if (authMode === 'register') {
      await client.register(username, password);
      showToast('注册成功', 'success');
    }
    const rec = await client.login(username, password);
    api = client;
    me = { username: rec.username };
    const remember = $('#remember') ? $('#remember').checked : true;
    Session.set(token, me.username, remember);
    enterApp();
  } catch (err) {
    showAuthError(err.message || '出错了，请重试');
  } finally {
    setAuthLoading(false);
  }
}

async function resumeSession() {
  const token = Session.getToken();
  const username = Session.getUsername();
  if (!token || !username) return false;
  try {
    const client = new GitHubAPI(token, CONFIG.owner, CONFIG.repo, CONFIG.branch);
    await client.getUser();
    const users = await client.loadUsers();
    const rec = users.find((u) => u.username.toLowerCase() === username.toLowerCase());
    if (!rec) {
      Session.clear();
      return false;
    }
    api = client;
    me = { username: rec.username };
    enterApp();
    return true;
  } catch (err) {
    if (err && (err.status === 401 || err.status === 403)) {
      Session.clear();
      showToast('登录已失效，请重新登录', 'error');
    }
    return false;
  }
}

function enterApp() {
  $('#authScreen').classList.add('is-hidden');
  $('#app').classList.remove('is-hidden');
  $('#currentUser').textContent = '@' + me.username;
  loadMessages(true);
  startPolling();
}

function logout() {
  stopPolling();
  Session.clear();
  api = null;
  me = null;
  lastSerialized = null;
  serverMessages = [];
  pendingMessages.forEach(cleanupMsgUrls);
  pendingMessages = [];
  mediaCache.clear();
  $('#app').classList.add('is-hidden');
  $('#authScreen').classList.remove('is-hidden');
  switchTab('login');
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
    <div class="avatar" style="background:${colorFor(m.author)}">${escapeHtml(initial(m.author))}</div>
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
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 160;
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
  hydrateMedia(box);
  if (scrollBottom || nearBottom) {
    requestAnimationFrame(() => { box.scrollTop = box.scrollHeight; });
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
  let depth = 0;
  const hide = () => { depth = 0; if (overlay) overlay.classList.add('is-hidden'); };
  document.addEventListener('dragenter', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    if (!appVisible()) return;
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
    if (!appVisible() || !files.length) return;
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
  bindAuth();
  bindApp();
  bindComposer();
  bindEmoji();
  bindDnd();
  bindSettings();
  const u = Session.getUsername();
  if (u) $('#username').value = u;
  const resumed = await resumeSession();
  if (!resumed) $('#authScreen').classList.remove('is-hidden');
}

init();
