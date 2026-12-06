/**
 * 本机媒体缓存库（IndexedDB）
 * 用途：
 *   1. 把聊天里的图片 / 视频 / 文件真正存到本机，断网、清空浏览器缓存后照样能看
 *   2. 自己上传过的视频，上传成功后直接写进这里，之后重渲染不用再从服务器拉一遍
 * 数据只在当前设备，不会上传到任何地方。
 */

const DB_NAME = 'openchat_media';
const DB_VERSION = 1;
const STORE = 'files';

let dbPromise = null;

function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    if (!window.indexedDB) { reject(new Error('当前浏览器不支持 IndexedDB')); return; }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) {
        const store = db.createObjectStore(STORE, { keyPath: 'key' });
        store.createIndex('savedAt', 'savedAt');
        store.createIndex('room', 'room');
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('打开媒体缓存失败'));
  });
  return dbPromise;
}

function tx(mode) {
  return openDB().then((db) => db.transaction(STORE, mode).objectStore(STORE));
}

/** 保存一个 Blob：key 建议用 `${roomId}::${path}` */
export async function putMedia(key, blob, meta = {}) {
  if (!key || !blob) return false;
  const store = await tx('readwrite');
  await new Promise((resolve, reject) => {
    const req = store.put({
      key,
      blob,
      size: blob.size || 0,
      type: blob.type || meta.type || '',
      room: meta.room || '',
      path: meta.path || '',
      savedAt: Date.now()
    });
    req.onsuccess = () => resolve(true);
    req.onerror = () => reject(req.error);
  });
  return true;
}

export async function getMedia(key) {
  if (!key) return null;
  try {
    const store = await tx('readonly');
    const rec = await new Promise((resolve, reject) => {
      const req = store.get(key);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });
    return rec && rec.blob ? rec.blob : null;
  } catch {
    return null;
  }
}

export async function hasMedia(key) {
  try {
    const store = await tx('readonly');
    const count = await new Promise((resolve, reject) => {
      const req = store.count(key);
      req.onsuccess = () => resolve(req.result || 0);
      req.onerror = () => reject(req.error);
    });
    return count > 0;
  } catch {
    return false;
  }
}

export async function deleteMedia(key) {
  const store = await tx('readwrite');
  await new Promise((resolve, reject) => {
    const req = store.delete(key);
    req.onsuccess = () => resolve(true);
    req.onerror = () => reject(req.error);
  });
}

export async function clearMedia() {
  const store = await tx('readwrite');
  await new Promise((resolve, reject) => {
    const req = store.clear();
    req.onsuccess = () => resolve(true);
    req.onerror = () => reject(req.error);
  });
}

/** 统计：条数与总占用（字节） */
export async function mediaStats() {
  try {
    const store = await tx('readonly');
    const list = await new Promise((resolve, reject) => {
      const req = store.getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
    const bytes = list.reduce((sum, r) => sum + (r.size || 0), 0);
    return { count: list.length, bytes };
  } catch {
    return { count: 0, bytes: 0 };
  }
}

/** 列出某个聊天室已缓存的 key（用于渲染时判断“已缓存”） */
export async function listKeys(roomId) {
  try {
    const store = await tx('readonly');
    const list = await new Promise((resolve, reject) => {
      const req = store.getAllKeys();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
    if (!roomId) return list;
    return list.filter((k) => String(k).startsWith(`${roomId}::`));
  } catch {
    return [];
  }
}

/** 浏览器是否允许持久化存储，尽量申请，避免被系统自动清理 */
export async function requestPersistence() {
  try {
    if (navigator.storage && navigator.storage.persist) {
      return await navigator.storage.persist();
    }
  } catch {}
  return false;
}