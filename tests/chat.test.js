import test from 'node:test';
import assert from 'node:assert/strict';
import {
  formatBytes, safeFileName, dayKey, kindOf, sortMessages, dedupeById,
  mergeMessages, groupByDay, escapeHtml, normalizeUser, formatDayLabel, hashPassword,
  categoryOf, VAULT_CATEGORIES
} from '../js/chat.js';

test('formatBytes 常见单位', () => {
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(512), '512 B');
  assert.equal(formatBytes(1024), '1 KB');
  assert.equal(formatBytes(1536), '1.5 KB');
  assert.equal(formatBytes(1024 * 1024), '1 MB');
  assert.equal(formatBytes(25 * 1024 * 1024), '25 MB');
});

test('safeFileName 清理非法字符并保留扩展名', () => {
  assert.equal(safeFileName('a b/c.jpg'), 'a_b_c.jpg');
  assert.equal(safeFileName('报告 2024.pdf'), '报告_2024.pdf');
  assert.equal(safeFileName('...hidden.png'), 'hidden.png');
  assert.equal(safeFileName(''), 'file');
  assert.ok(safeFileName('x'.repeat(300)).length <= 120);
});

test('dayKey 生成本地日期键', () => {
  assert.equal(dayKey(new Date(2026, 11, 5, 8, 0, 0)), '2026-12-05');
  assert.equal(dayKey(new Date(2026, 0, 9)), '2026-01-09');
});

test('kindOf 识别图片/视频/文件', () => {
  assert.equal(kindOf('image/png'), 'image');
  assert.equal(kindOf('video/mp4'), 'video');
  assert.equal(kindOf('application/pdf'), 'file');
  assert.equal(kindOf('', 'photo.JPG'), 'image');
  assert.equal(kindOf('', 'clip.webm'), 'video');
  assert.equal(kindOf('', 'archive.zip'), 'file');
});

test('categoryOf 归类图片/视频/音频/文档/压缩包/其他', () => {
  assert.equal(categoryOf('image/png'), 'image');
  assert.equal(categoryOf('', 'photo.JPG'), 'image');
  assert.equal(categoryOf('video/mp4', 'clip.mp4'), 'video');
  assert.equal(categoryOf('audio/mpeg', 'song.mp3'), 'audio');
  assert.equal(categoryOf('application/pdf', '报告.pdf'), 'doc');
  assert.equal(categoryOf('application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'a.docx'), 'doc');
  assert.equal(categoryOf('text/plain', 'notes.txt'), 'doc');
  assert.equal(categoryOf('application/zip', 'pack.zip'), 'archive');
  assert.equal(categoryOf('application/vnd.rar', 'pack.rar'), 'archive');
  assert.equal(categoryOf('', 'data.7z'), 'archive');
  assert.equal(categoryOf('application/octet-stream', 'blob.bin'), 'other');
  assert.equal(categoryOf('', ''), 'other');
});

test('VAULT_CATEGORIES 每项都有标签与图标', () => {
  for (const [id, meta] of Object.entries(VAULT_CATEGORIES)) {
    assert.ok(meta.label, id + ' 缺少 label');
    assert.ok(meta.icon, id + ' 缺少 icon');
  }
});

test('sortMessages 按时间升序', () => {
  const a = { id: 'a', time: '2026-01-01T10:00:00Z' };
  const b = { id: 'b', time: '2026-01-01T09:00:00Z' };
  const c = { id: 'c', time: '2026-01-02T09:00:00Z' };
  assert.deepEqual(sortMessages([a, b, c]).map((m) => m.id), ['b', 'a', 'c']);
});

test('dedupeById 去掉重复与无效项', () => {
  const list = [{ id: 'a' }, { id: 'a' }, { id: 'b' }, { id: '' }, null];
  assert.deepEqual(dedupeById(list).map((m) => m.id), ['a', 'b']);
});

test('mergeMessages 去重并排序', () => {
  const list = [
    { id: 'x', time: '2026-01-01T10:00:00Z' },
    { id: 'y', time: '2026-01-01T08:00:00Z' },
    { id: 'x', time: '2026-01-01T10:00:00Z' }
  ];
  assert.deepEqual(mergeMessages(list).map((m) => m.id), ['y', 'x']);
});

test('groupByDay 按天分组', () => {
  const list = [
    { id: '1', time: new Date(2026, 11, 5, 9).toISOString() },
    { id: '2', time: new Date(2026, 11, 5, 18).toISOString() },
    { id: '3', time: new Date(2026, 11, 6, 9).toISOString() }
  ];
  const groups = groupByDay(list);
  assert.equal(groups.length, 2);
  assert.equal(groups[0].day, '2026-12-05');
  assert.deepEqual(groups[0].messages.map((m) => m.id), ['1', '2']);
  assert.equal(groups[1].day, '2026-12-06');
});

test('escapeHtml 转义危险字符', () => {
  assert.equal(escapeHtml('<script>"&'), '&lt;script&gt;&quot;&amp;');
});

test('normalizeUser 过滤非法记录', () => {
  assert.equal(normalizeUser(null), null);
  assert.equal(normalizeUser({ username: '  ' }), null);
  const u = normalizeUser({ username: ' alice ', passwordHash: 'h', token: 't' });
  assert.equal(u.username, 'alice');
  assert.equal(u.passwordHash, 'h');
  assert.equal(u.avatar, '');
  const withAvatar = normalizeUser({ username: 'bob', avatar: 'chat/avatars/bob.jpg' });
  assert.equal(withAvatar.avatar, 'chat/avatars/bob.jpg');
});

test('formatDayLabel 今天', () => {
  assert.equal(formatDayLabel(dayKey(new Date())), '今天');
});

test('hashPassword 稳定且加盐', async () => {
  const h1 = await hashPassword('secret', 'salt::');
  const h2 = await hashPassword('secret', 'salt::');
  const h3 = await hashPassword('secret', 'other::');
  assert.equal(h1, h2);
  assert.notEqual(h1, h3);
  assert.match(h1, /^[0-9a-f]{64}$/);
});
