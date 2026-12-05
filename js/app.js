import { CONFIG } from './config.js?v=20261205c';
import { GitHubAPI } from './api.js?v=20261205c';
import { Session } from './store.js?v=20261205c';
import {
  formatBytes, safeFileName, dayKey, makeId, kindOf, mergeMessages,
  groupByDay, formatTime, formatDayLabel, escapeHtml
} from './chat.js?v=20261205c';

const $ = (s) => document.querySelector(s);

let api = null;
let me = null;
let authMode = 'login';
let pendingFiles = [];
let pollTimer = null;
let sending = false;
let lastSerialized = null;
const mediaCache = new Map();
let toastTimer = null;

function applyTheme(t) { document.documentElement.setAttribute('data-theme', t); }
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
    const msgs = await api.loadRecentMessages(CONFIG.recentDays);
    const merged = mergeMessages(msgs);
    const serialized = JSON.stringify(merged);
    if (serialized !== lastSerialized) {
      lastSerialized = serialized;
      renderMessages(merged, scrollBottom);
    }
    setConn('online');
  } catch (err) {
    setConn('offline');
    if (scrollBottom) showToast('加载失败：' + err.message, 'error');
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
        inner += `<div class="attach-media" data-media-path="${escapeHtml(a.path)}" data-media-kind="${escapeHtml(a.kind)}"><div class="media-loading"><span class="spinner"></span>加载中</div></div>`;
      }
      attHtml += `<div class="attachments grid">${inner}</div>`;
    }
    if (fileAtts.length) {
      let files = '';
      for (const a of fileAtts) {
        files += `<button type="button" class="attach-file" data-download-path="${escapeHtml(a.path)}" data-download-name="${escapeHtml(a.name)}"><span class="file-icon">📄</span><span class="file-meta"><span class="file-name">${escapeHtml(a.name)}</span><span class="file-size">${formatBytes(a.size)}</span></span></button>`;
      }
      attHtml += `<div class="attachments">${files}</div>`;
    }
  }
  const textHtml = m.text ? `<div class="bubble">${escapeHtml(m.text)}</div>` : '';
  return `<div class="msg ${isMe ? 'me' : ''}">
    <div class="avatar" style="background:${colorFor(m.author)}">${escapeHtml(initial(m.author))}</div>
    <div class="msg-body">
      <div class="msg-meta"><span class="msg-author">${isMe ? '我' : escapeHtml(m.author || '未知')}</span><span>${formatTime(m.time)}</span></div>
      ${textHtml}
      ${attHtml}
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

async function loadMedia(path) {
  if (mediaCache.has(path)) return mediaCache.get(path);
  const blob = await api.getBlob(path);
  const url = URL.createObjectURL(blob);
  mediaCache.set(path, url);
  return url;
}

function hydrateMedia(box) {
  box.querySelectorAll('[data-media-path]:not([data-hydrated])').forEach(async (el) => {
    el.setAttribute('data-hydrated', '1');
    const path = el.getAttribute('data-media-path');
    const kind = el.getAttribute('data-media-kind');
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

async function sendMessage() {
  if (sending || !api || !me) return;
  const ta = $('#textInput');
  const text = ta.value.trim();
  if (!text && pendingFiles.length === 0) return;
  sending = true;
  $('#sendBtn').disabled = true;
  try {
    const id = makeId();
    const attachments = [];
    for (const pf of pendingFiles) {
      const safe = safeFileName(pf.file.name);
      await api.uploadMedia(id, pf.file, safe);
      attachments.push({
        name: pf.file.name,
        path: `${CONFIG.mediaDir}/${id}/${safe}`,
        size: pf.file.size,
        mime: pf.file.type || '',
        kind: pf.kind
      });
    }
    const msg = { id, author: me.username, text, time: new Date().toISOString(), attachments };
    await api.appendMessage(dayKey(new Date()), msg);
    for (const pf of pendingFiles) { if (pf.url) URL.revokeObjectURL(pf.url); }
    pendingFiles = [];
    renderPreviews();
    ta.value = '';
    autoGrow();
    lastSerialized = null;
    await loadMessages(true);
  } catch (err) {
    showToast('发送失败：' + err.message, 'error');
  } finally {
    sending = false;
    $('#sendBtn').disabled = false;
  }
}

function startPolling() {
  stopPolling();
  pollTimer = setInterval(() => {
    if (document.visibilityState === 'visible') loadMessages(false);
  }, CONFIG.pollInterval);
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

async function runCleanup() {
  if (!api || !me) return;
  if (!window.confirm('将扫描所有消息，删除未被任何消息引用的聊天附件（孤儿文件）。此操作会真实删除仓库文件，确定继续？')) return;
  const btn = $('#cleanupBtn');
  if (btn) btn.disabled = true;
  showToast('正在清理，请稍候…', 'info');
  try {
    const res = await api.cleanupOrphanMedia();
    if (res.orphans === 0) {
      showToast(`没有需要清理的孤儿附件（共扫描 ${res.scanned} 个文件）`, 'success');
    } else if (res.failed && res.failed.length) {
      showToast(`清理完成：扫描 ${res.scanned}，删除 ${res.deleted}/${res.orphans}，${res.failed.length} 个失败`, 'error');
    } else {
      showToast(`清理完成：扫描 ${res.scanned} 个附件，删除 ${res.deleted} 个孤儿文件`, 'success');
    }
    lastSerialized = null;
    await loadMessages(true);
  } catch (err) {
    showToast('清理失败：' + err.message, 'error');
  } finally {
    if (btn) btn.disabled = false;
  }
}

function bindApp() {
  const cleanupBtn = $('#cleanupBtn');
  if (cleanupBtn) cleanupBtn.addEventListener('click', runCleanup);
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
  const u = Session.getUsername();
  if (u) $('#username').value = u;
  const resumed = await resumeSession();
  if (!resumed) $('#authScreen').classList.remove('is-hidden');
}

init();
