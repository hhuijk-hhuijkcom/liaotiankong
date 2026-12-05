const TOKEN_KEY = 'openchat_token';
const USER_KEY = 'openchat_user';
const REMEMBER_KEY = 'openchat_remember';
const THEME_KEY = 'openchat_theme';

export const Session = {
  getToken() {
    try {
      const persistent = localStorage.getItem(TOKEN_KEY);
      if (persistent) return persistent;
      return sessionStorage.getItem(TOKEN_KEY);
    } catch { return null; }
  },
  getUsername() {
    try { return localStorage.getItem(USER_KEY); } catch { return null; }
  },
  isRemembered() {
    try { return localStorage.getItem(REMEMBER_KEY) === '1'; } catch { return false; }
  },
  set(token, username, remember = true) {
    try {
      if (remember) {
        localStorage.setItem(TOKEN_KEY, token);
        localStorage.setItem(REMEMBER_KEY, '1');
        sessionStorage.removeItem(TOKEN_KEY);
      } else {
        sessionStorage.setItem(TOKEN_KEY, token);
        localStorage.removeItem(TOKEN_KEY);
        localStorage.setItem(REMEMBER_KEY, '0');
      }
      if (username) localStorage.setItem(USER_KEY, username);
    } catch {}
  },
  clear() {
    try { sessionStorage.removeItem(TOKEN_KEY); } catch {}
    try { localStorage.removeItem(TOKEN_KEY); } catch {}
    try { localStorage.removeItem(USER_KEY); } catch {}
    try { localStorage.removeItem(REMEMBER_KEY); } catch {}
  },
  getTheme() {
    try { return localStorage.getItem(THEME_KEY); } catch { return null; }
  },
  setTheme(theme) {
    try { localStorage.setItem(THEME_KEY, theme); } catch {}
  }
};
