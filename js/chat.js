export function formatBytes(n) {
  if (n === 0) return '0 B';
  if (!n && n !== 0) return '';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i += 1; }
  const rounded = i === 0 || v >= 10 ? Math.round(v) : Math.round(v * 10) / 10;
  return `${rounded} ${units[i]}`;
}

export function safeFileName(name) {
  const raw = String(name || 'file');
  const dot = raw.lastIndexOf('.');
  const base = dot > 0 ? raw.slice(0, dot) : raw;
  const ext = dot > 0 ? raw.slice(dot) : '';
  const cleanBase = base.replace(/[\\/:*?"<>|#%\s]+/g, '_').replace(/^\.+/, '').slice(0, 100) || 'file';
  const cleanExt = ext.replace(/[^.\w]+/g, '').slice(0, 16);
  return cleanBase + cleanExt;
}

export function dayKey(d) {
  const dt = d instanceof Date ? d : new Date(d);
  const y = dt.getFullYear();
  const m = String(dt.getMonth() + 1).padStart(2, '0');
  const day = String(dt.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function makeId() {
  return Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
}

export function kindOf(mime, name = '') {
  const m = String(mime || '');
  if (m.startsWith('image/')) return 'image';
  if (m.startsWith('video/')) return 'video';
  if (/\.(png|jpe?g|gif|webp|bmp|svg|avif)$/i.test(name)) return 'image';
  if (/\.(mp4|webm|ogg|mov|m4v|mkv)$/i.test(name)) return 'video';
  return 'file';
}

// 永久存放的分类：图片 / 视频 / 音频 / 文档 / 压缩包 / 其他
export const VAULT_CATEGORIES = {
  image: { label: '图片', icon: '🖼️' },
  video: { label: '视频', icon: '🎬' },
  audio: { label: '音频', icon: '🎵' },
  doc: { label: '文档', icon: '📄' },
  archive: { label: '压缩包', icon: '🗂️' },
  other: { label: '其他', icon: '📦' }
};

export function categoryOf(mime, name = '') {
  const m = String(mime || '').toLowerCase();
  const ext = (String(name || '').toLowerCase().match(/\.([a-z0-9]+)$/) || [])[1] || '';
  if (m.startsWith('image/')) return 'image';
  if (m.startsWith('video/')) return 'video';
  if (m.startsWith('audio/')) return 'audio';
  if (/zip|rar|7z|tar|gzip|x-bzip|x-xz|compressed/.test(m)) return 'archive';
  if (/^application\/(pdf|msword|vnd\.|json|xml|rtf)|^text\//.test(m)) return 'doc';
  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'avif', 'heic', 'ico', 'tiff'].includes(ext)) return 'image';
  if (['mp4', 'webm', 'mov', 'm4v', 'mkv', 'avi', 'flv', 'wmv'].includes(ext)) return 'video';
  if (['mp3', 'wav', 'flac', 'aac', 'ogg', 'm4a', 'wma', 'opus'].includes(ext)) return 'audio';
  if (['zip', 'rar', '7z', 'tar', 'gz', 'bz2', 'xz', 'iso'].includes(ext)) return 'archive';
  if (['pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'txt', 'md', 'csv', 'json', 'xml', 'html', 'htm', 'rtf', 'epub'].includes(ext)) return 'doc';
  return 'other';
}

export function sortMessages(list) {
  return [...list].sort((a, b) => new Date(a.time) - new Date(b.time));
}

export function dedupeById(list) {
  const map = new Map();
  for (const m of list) {
    if (!m || !m.id) continue;
    if (!map.has(m.id)) map.set(m.id, m);
  }
  return [...map.values()];
}

export function mergeMessages(list) {
  return sortMessages(dedupeById(list));
}

export function groupByDay(list) {
  const groups = [];
  let cur = null;
  for (const m of sortMessages(dedupeById(list))) {
    const k = dayKey(new Date(m.time));
    if (!cur || cur.day !== k) { cur = { day: k, messages: [] }; groups.push(cur); }
    cur.messages.push(m);
  }
  return groups;
}

export function formatTime(iso) {
  const d = new Date(iso);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export function formatDayLabel(dayStr) {
  const today = dayKey(new Date());
  const y = new Date();
  y.setDate(y.getDate() - 1);
  const yesterday = dayKey(y);
  if (dayStr === today) return '今天';
  if (dayStr === yesterday) return '昨天';
  const parts = dayStr.split('-');
  if (parts.length === 3) return `${parts[0]}年${Number(parts[1])}月${Number(parts[2])}日`;
  return dayStr;
}

export function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

export async function sha256Hex(text) {
  const data = new TextEncoder().encode(text);
  const buf = await crypto.subtle.digest('SHA-256', data);
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function hashPassword(password, salt) {
  return sha256Hex(`${salt}${password}`);
}

export function normalizeUser(u) {
  if (!u || typeof u !== 'object') return null;
  const username = String(u.username || '').trim();
  if (!username) return null;
  return {
    username,
    passwordHash: String(u.passwordHash || ''),
    token: String(u.token || ''),
    avatar: String(u.avatar || ''),
    createdAt: u.createdAt || ''
  };
}