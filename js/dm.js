import { CONFIG } from './config.js';

/**
 * 单独聊天室（两人私聊）的路径规则 —— 全部用真实用户名，仓库里一眼能看懂
 *
 *   chat/dm/<发起人>/<接收人>.json   这段私聊的记录本体（from/to/createdAt/messages）
 *   chat/dm/<接收人>/<发起人>.json   一个“定位”文件，内容是上一条的路径：<发起人>/<接收人>.json
 *
 * 判断某个人是否空闲：看他/她的文件夹里有没有“不是跟我这条”的文件，
 * 有任何一个（哪怕名字是 1、aaa）就说明他正在单独聊天。
 */

/** 用户名里不能出现在路径上的字符做最小替换，其余原样保留 */
export function pathName(name) {
  return String(name || '').trim().replace(/[\/\\:*?"<>|]+/g, '_').slice(0, 60) || '_';
}

export function dmFolder(user) {
  return `${CONFIG.dmDir}/${pathName(user)}`;
}

export function dmFile(user, peer) {
  return `${dmFolder(user)}/${pathName(peer)}.json`;
}

/** “定位”文件的内容：发起人/接收人.json */
export function pointerOf(owner, peer) {
  return `${pathName(owner)}/${pathName(peer)}.json`;
}

/** 从定位文件内容里解析出路径（容错：允许带/不带引号、带前导斜杠） */
export function parsePointer(text) {
  const raw = String(text || '').trim().replace(/^"|"$/g, '');
  const m = raw.match(/([^/\\]+)\/([^/\\]+)\.json$/);
  if (!m) return null;
  return { owner: m[1], peer: m[2] };
}
