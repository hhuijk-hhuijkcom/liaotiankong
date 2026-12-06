import test from 'node:test';
import assert from 'node:assert/strict';
import { CONFIG, findRoom, defaultRoom, roomMaxFileSize, roomLabel } from '../js/config.js';

test('配置包含 Gitee 与 GitHub 三个互相独立的聊天室仓库', () => {
  assert.equal(CONFIG.rooms.length, 3);
  assert.deepEqual(CONFIG.rooms.map((r) => r.repo), ['chat-1', 'liaotian1', 'liaotian2']);
  assert.equal(findRoom('gitee1').provider, 'gitee');
  assert.equal(findRoom('room2').repo, 'liaotian2');
  assert.equal(findRoom('room1').repo, 'liaotian1');
});

test('未知房间返回空，默认房间为 Gitee 聊天室', () => {
  assert.equal(findRoom('nope'), null);
  assert.equal(findRoom(''), null);
  assert.equal(defaultRoom().id, 'gitee1');
  assert.equal(defaultRoom().provider, 'gitee');
  assert.equal(defaultRoom().branch, 'master');
});

test('Gitee 默认聊天室每天 03:00 清理且单文件上限 20MB', () => {
  assert.equal(defaultRoom().autoPurgeMinutes, undefined);
  assert.equal(defaultRoom().autoPurgeHour, 3);
  assert.equal(roomMaxFileSize(defaultRoom()), 20 * 1024 * 1024);
  assert.equal(roomMaxFileSize(findRoom('room1')), CONFIG.maxFileSize);
});

test('头像目录与大小限制已配置', () => {
  assert.equal(CONFIG.avatarsDir, 'chat/avatars');
  assert.ok(CONFIG.maxAvatarSize > 0);
  assert.equal(CONFIG.avatarSize, 256);
});
