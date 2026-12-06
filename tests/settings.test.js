import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeSettings, DEFAULT_SETTINGS } from '../js/settings.js';

test('normalizeSettings 空对象返回默认值', () => {
  assert.deepEqual(normalizeSettings({}), DEFAULT_SETTINGS);
  assert.deepEqual(normalizeSettings(null), DEFAULT_SETTINGS);
});

test('normalizeSettings 对数值做范围钳制', () => {
  const s = normalizeSettings({ pollInterval: 1, recentDays: 999 });
  assert.equal(s.pollInterval, 2);
  assert.equal(s.recentDays, 90);
  const s2 = normalizeSettings({ pollInterval: 0, recentDays: 0 });
  assert.equal(s2.pollInterval, 2);
  assert.equal(s2.recentDays, 1);
});

test('加载线程数固定为 3，设置中不可改动', () => {
  assert.equal(DEFAULT_SETTINGS.downloadThreads, undefined);
  assert.equal(normalizeSettings({ downloadThreads: 9 }).downloadThreads, undefined);
});

test('normalizeSettings 非法数字回落到默认', () => {
  const s = normalizeSettings({ pollInterval: '', recentDays: undefined });
  assert.equal(s.pollInterval, DEFAULT_SETTINGS.pollInterval);
  assert.equal(s.recentDays, DEFAULT_SETTINGS.recentDays);
});

test('normalizeSettings 布尔项仅显式 false 才关闭', () => {
  assert.equal(normalizeSettings({}).autoLoadMedia, true);
  assert.equal(normalizeSettings({ autoLoadMedia: false }).autoLoadMedia, false);
  assert.equal(normalizeSettings({ cacheEnabled: false }).cacheEnabled, false);
  assert.equal(normalizeSettings({ cacheEnabled: 0 }).cacheEnabled, true);
});

test('默认只自动下载图片，视频不自动缓存', () => {
  assert.equal(DEFAULT_SETTINGS.autoLoadMedia, true);   // 图片自动加载
  assert.equal(DEFAULT_SETTINGS.cacheEnabled, true);    // 图片落本机缓存
  assert.equal(DEFAULT_SETTINGS.videoAutoCache, false); // 视频默认按需
  const s = normalizeSettings({});                      // 老用户存档同样默认不自动下视频
  assert.equal(s.videoAutoCache, false);
  assert.equal(normalizeSettings({ videoAutoCache: true }).videoAutoCache, true);
  assert.equal(normalizeSettings({ videoAutoCache: 'yes' }).videoAutoCache, false); // 只认真正的 true
});
