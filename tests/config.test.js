import test from 'node:test';
import assert from 'node:assert/strict';
import { CONFIG, findRoom, defaultRoom } from '../js/config.js';

test('配置包含两个互相独立的聊天室仓库', () => {
  assert.equal(CONFIG.rooms.length, 2);
  assert.deepEqual(CONFIG.rooms.map((r) => r.repo), ['liaotian1', 'liaotian2']);
  assert.equal(findRoom('room2').repo, 'liaotian2');
  assert.equal(findRoom('room1').repo, 'liaotian1');
});

test('未知房间返回空，默认房间为聊天室一', () => {
  assert.equal(findRoom('nope'), null);
  assert.equal(findRoom(''), null);
  assert.equal(defaultRoom().id, 'room1');
});

test('头像目录与大小限制已配置', () => {
  assert.equal(CONFIG.avatarsDir, 'chat/avatars');
  assert.ok(CONFIG.maxAvatarSize > 0);
  assert.equal(CONFIG.avatarSize, 256);
});
