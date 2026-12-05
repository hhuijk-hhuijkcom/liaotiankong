const KEY = 'openchat_settings';

export const DEFAULT_SETTINGS = {
  downloadThreads: 3,
  autoLoadMedia: true,
  cacheEnabled: true,
  pollInterval: 5,
  recentDays: 14
};

function clampInt(v, min, max, dflt) {
  const n = parseInt(v, 10);
  if (Number.isNaN(n)) return dflt;
  return Math.min(max, Math.max(min, n));
}

export function normalizeSettings(o) {
  const src = o || {};
  return {
    downloadThreads: clampInt(src.downloadThreads, 1, 10, DEFAULT_SETTINGS.downloadThreads),
    autoLoadMedia: src.autoLoadMedia !== false,
    cacheEnabled: src.cacheEnabled !== false,
    pollInterval: clampInt(src.pollInterval, 2, 60, DEFAULT_SETTINGS.pollInterval),
    recentDays: clampInt(src.recentDays, 1, 90, DEFAULT_SETTINGS.recentDays)
  };
}

export function loadSettings() {
  try {
    const raw = localStorage.getItem(KEY);
    return normalizeSettings(raw ? JSON.parse(raw) : {});
  } catch {
    return normalizeSettings({});
  }
}

export function saveSettings(s) {
  const norm = normalizeSettings(s);
  try { localStorage.setItem(KEY, JSON.stringify(norm)); } catch {}
  return norm;
}
