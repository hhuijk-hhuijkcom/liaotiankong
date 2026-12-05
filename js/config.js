export const CONFIG = {
  owner: 'hhuijk-hhuijkcom',
  branch: 'main',
  // 两个聊天室完全独立：各自的数据仓库、账号、消息、附件与头像互不影响
  rooms: [
    { id: 'room1', name: '聊天室一', repo: 'liaotian1' },
    { id: 'room2', name: '聊天室二', repo: 'liaotian2' }
  ],
  usersFile: 'chat/users.json',
  messagesDir: 'chat/messages',
  mediaDir: 'chat/media',
  avatarsDir: 'chat/avatars',
  vaultDir: 'vault/files',
  vaultFoldersDir: 'vault/folders',
  vaultFile: 'vault/files.json',
  pollInterval: 5000,
  recentDays: 14,
  maxFileSize: 25 * 1024 * 1024,
  maxAvatarSize: 8 * 1024 * 1024,
  avatarSize: 256,
  passwordSalt: 'openchat::v1::'
};

export function findRoom(id) {
  const key = String(id || '');
  return CONFIG.rooms.find((r) => r.id === key) || null;
}

export function defaultRoom() {
  return CONFIG.rooms[0];
}
