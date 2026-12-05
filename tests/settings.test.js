import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeSettings, DEFAULT_SETTINGS } from '../js/settings.js';

test('normalizeSettings 空对象返回默认值', () => {
  assert.deepEqual(normalizeSettings({}), DEFAULT_SETTINGS);
  assert.deepEqual(normalizeSettings(null), DEFAULT_SETTINGS);
});

test('normalizeSettings 对数值做范围钳制', () => {
  const s = normalizeSettings({ downloadThreads: 99, pollInterval: 1, recentDays: 999 });
  assert.equal(s.downloadThreads, 10);
  assert.equal(s.pollInterval, 2);
  assert.equal(s.recentDays, 90);
  const s2 = normalizeSettings({ downloadThreads: 0, pollInterval: 0, recentDays: 0 });
  assert.equal(s2.downloadThreads, 1);
  assert.equal(s2.pollInterval, 2);
  assert.equal(s2.recentDays, 1);
});

test('normalizeSettings 非法数字回落到默认', () => {
  const s = normalizeSettings({ downloadThreads: 'abc', pollInterval: '', recentDays: undefined });
  assert.equal(s.downloadThreads, DEFAULT_SETTINGS.downloadThreads);
  assert.equal(s.pollInterval, DEFAULT_SETTINGS.pollInterval);
  assert.equal(s.recentDays, DEFAULT_SETTINGS.recentDays);
});

test('normalizeSettings 布尔项仅显式 false 才关闭', () => {
  assert.equal(normalizeSettings({}).autoLoadMedia, true);
  assert.equal(normalizeSettings({ autoLoadMedia: false }).autoLoadMedia, false);
  assert.equal(normalizeSettings({ cacheEnabled: false }).cacheEnabled, false);
  assert.equal(normalizeSettings({ cacheEnabled: 0 }).cacheEnabled, true);
});
