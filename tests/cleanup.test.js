import test from 'node:test';
import assert from 'node:assert/strict';
import { collectReferencedPaths, findOrphans } from '../js/chat.js';

test('collectReferencedPaths 汇总所有附件路径', () => {
  const messages = [
    { id: '1', attachments: [{ path: 'chat/media/a/x.jpg' }, { path: 'chat/media/a/y.png' }] },
    { id: '2', attachments: [{ path: 'chat/media/b/z.mp4' }] },
    { id: '3', attachments: [] },
    { id: '4' },
    null
  ];
  const refs = collectReferencedPaths(messages);
  assert.equal(refs.size, 3);
  assert.ok(refs.has('chat/media/a/x.jpg'));
  assert.ok(refs.has('chat/media/b/z.mp4'));
});

test('collectReferencedPaths 对空输入安全', () => {
  assert.equal(collectReferencedPaths([]).size, 0);
  assert.equal(collectReferencedPaths(null).size, 0);
});

test('findOrphans 找出未被引用的文件', () => {
  const files = [
    { path: 'chat/media/a/x.jpg' },
    { path: 'chat/media/a/y.png' },
    { path: 'chat/media/c/orphan.jpg' }
  ];
  const refs = collectReferencedPaths([{ attachments: [{ path: 'chat/media/a/x.jpg' }] }]);
  const orphans = findOrphans(files, refs);
  assert.deepEqual(orphans.map((f) => f.path), ['chat/media/a/y.png', 'chat/media/c/orphan.jpg']);
});

test('findOrphans 无孤儿时返回空', () => {
  const files = [{ path: 'chat/media/a/x.jpg' }];
  const orphans = findOrphans(files, new Set(['chat/media/a/x.jpg']));
  assert.equal(orphans.length, 0);
});

test('findOrphans 接受数组形式的引用', () => {
  const files = [{ path: 'chat/media/a/x.jpg' }, { path: 'chat/media/b/y.jpg' }];
  const orphans = findOrphans(files, ['chat/media/a/x.jpg']);
  assert.deepEqual(orphans.map((f) => f.path), ['chat/media/b/y.jpg']);
});