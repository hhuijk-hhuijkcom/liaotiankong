import { CONFIG } from './config.js';

/**
 * 单独聊天室（两人私聊）的路径与命名规则
 * 目录：chat/dm/<两人标记>/<YYYY-MM-DD>.json
 * 元信息：chat/dm/<两人标记>/_meta.json
 * 两人标记与顺序无关，所以双方算出的是同一个目录。
 */

/** 用户名 -> 目录安全的片段（带短哈希，避免中文/符号重名） */
export function safeToken(name) {
  const raw = String(name || '').trim().toLowerCase();
  let hash = 0;
  for (let i = 0; i < raw.length; i += 1) hash = ((hash * 31) + raw.charCodeAt(i)) >>> 0;
  const base = raw.replace(/[^a-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 24) || 'u';
  return `${base}-${hash.toString(36).slice(0, 6)}`;
}

/** 两个人的组合标记：顺序无关 */
export function dmKeyFor(a, b) {
  const ta = safeToken(a);
  const tb = safeToken(b);
  return ta <= tb ? `${ta}__${tb}` : `${tb}__${ta}`;
}

export function dmDir(key) {
  return `${CONFIG.dmDir}/${key}`;
}

export function dmMetaPath(key) {
  return `${CONFIG.dmDir}/${key}/_meta.json`;
}

/** 目录名里是否包含某个人（用于发现“发给我的单独聊天室”） */
export function dmKeyHasUser(key, name) {
  return String(key || '').split('__').includes(safeToken(name));
}
