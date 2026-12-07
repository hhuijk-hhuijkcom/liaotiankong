export const CONFIG = {
  // 每个聊天室自带仓库信息，完全独立：provider 决定走哪家 API，owner/repo/branch 各自独立
  // 数组第一个即默认聊天室
  rooms: [
    {
      id: 'gitee1',
      name: '聊天室一',
      provider: 'gitee',
      host: 'gitee.com',
      owner: 'taishif',
      repo: 'chat-1',
      branch: 'master',
      // 每天 03:00 自动清空这之前（昨天 3 点之后）的聊天记录（账号与永久存放区不受影响）
      autoPurgeHour: 3,
      // Gitee 单文件上限约 20MB
      maxFileSize: 20 * 1024 * 1024
    },
    {
      id: 'room1',
      name: '聊天室二',
      provider: 'github',
      host: 'github.com',
      owner: 'hhuijk-hhuijkcom',
      repo: 'liaotian1',
      branch: 'main'
    },
    {
      id: 'room2',
      name: '聊天室三',
      provider: 'github',
      host: 'github.com',
      owner: 'hhuijk-hhuijkcom',
      repo: 'liaotian2',
      branch: 'main'
    }
  ],
  usersFile: 'chat/users.json',
  messagesDir: 'chat/messages',
  dmDir: 'chat/dm',
  mediaDir: 'chat/media',
  avatarsDir: 'chat/avatars',
  vaultDir: 'vault/files',
  vaultFoldersDir: 'vault/folders',
  vaultFile: 'vault/files.json',
  pollInterval: 5,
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

// 默认聊天室：Gitee 的 chat-1
export function defaultRoom() {
  return CONFIG.rooms[0];
}

export function roomProvider(room) {
  return (room && room.provider) || 'github';
}

export function roomPlatform(room) {
  return (room && room.provider === 'gitee') ? 'Gitee' : 'GitHub';
}

export function roomLabel(room) {
  if (!room) return '';
  const host = room.host || (room.provider === 'gitee' ? 'gitee.com' : 'github.com');
  return `${host}/${room.owner}/${room.repo}`;
}

export function roomMaxFileSize(room, fallback) {
  const size = room && room.maxFileSize;
  return size && size > 0 ? size : (fallback || CONFIG.maxFileSize);
}
