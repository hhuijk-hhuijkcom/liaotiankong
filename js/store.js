const TOKEN_KEY = 'openchat_token';
const USER_KEY = 'openchat_user';
const THEME_KEY = 'openchat_theme';

export const Session = {
  getToken() {
    try { return sessionStorage.getItem(TOKEN_KEY); } catch { return null; }
  },
  getUsername() {
    try { return localStorage.getItem(USER_KEY); } catch { return null; }
  },
  set(token, username) {
    try { sessionStorage.setItem(TOKEN_KEY, token); } catch {}
    try { if (username) localStorage.setItem(USER_KEY, username); } catch {}
  },
  clear() {
    try { sessionStorage.removeItem(TOKEN_KEY); } catch {}
  },
  getTheme() {
    try { return localStorage.getItem(THEME_KEY); } catch { return null; }
  },
  setTheme(theme) {
    try { localStorage.setItem(THEME_KEY, theme); } catch {}
  }
};
