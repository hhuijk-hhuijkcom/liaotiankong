const TOKEN_PREFIX = 'openchat_token::';
const USER_PREFIX = 'openchat_user::';
const REMEMBER_PREFIX = 'openchat_remember::';
const ROOM_KEY = 'openchat_active_room';
const THEME_KEY = 'openchat_theme';

function roomKey(prefix, room) {
  return `${prefix}${room || ''}`;
}

function roomFromUrl() {
  try {
    return new URL(location.href).searchParams.get('room') || '';
  } catch {
    return '';
  }
}

export const Session = {
  getActiveRoom() {
    const fromUrl = roomFromUrl();
    if (fromUrl) return fromUrl;
    try { return localStorage.getItem(ROOM_KEY) || ''; } catch { return ''; }
  },
  setActiveRoom(id) {
    try { localStorage.setItem(ROOM_KEY, String(id || '')); } catch {}
  },
  getToken(room) {
    try {
      const key = roomKey(TOKEN_PREFIX, room);
      const persistent = localStorage.getItem(key);
      if (persistent) return persistent;
      return sessionStorage.getItem(key);
    } catch { return null; }
  },
  getUsername(room) {
    try { return localStorage.getItem(roomKey(USER_PREFIX, room)); } catch { return null; }
  },
  isRemembered(room) {
    try { return localStorage.getItem(roomKey(REMEMBER_PREFIX, room)) === '1'; } catch { return false; }
  },
  // 每个聊天室单独保存令牌与用户名，切房间不会串号
  set(room, token, username, remember = true) {
    try {
      const key = roomKey(TOKEN_PREFIX, room);
      if (remember) {
        localStorage.setItem(key, token);
        localStorage.setItem(roomKey(REMEMBER_PREFIX, room), '1');
        sessionStorage.removeItem(key);
      } else {
        sessionStorage.setItem(key, token);
        localStorage.removeItem(key);
        localStorage.setItem(roomKey(REMEMBER_PREFIX, room), '0');
      }
      if (username) localStorage.setItem(roomKey(USER_PREFIX, room), username);
    } catch {}
  },
  clear(room) {
    try { sessionStorage.removeItem(roomKey(TOKEN_PREFIX, room)); } catch {}
    try { localStorage.removeItem(roomKey(TOKEN_PREFIX, room)); } catch {}
    try { localStorage.removeItem(roomKey(USER_PREFIX, room)); } catch {}
    try { localStorage.removeItem(roomKey(REMEMBER_PREFIX, room)); } catch {}
  },
  getTheme() {
    try { return localStorage.getItem(THEME_KEY); } catch { return null; }
  },
  setTheme(theme) {
    try { localStorage.setItem(THEME_KEY, theme); } catch {}
  }
};
