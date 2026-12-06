# 每小时整点自动清空 Gitee 聊天室

`cleanup-gitee-chats.yml` 是一份 GitHub Actions 工作流：

- **触发**：每小时整点（`0 * * * *`），也能在 Actions 页面手动 Run workflow
- **动作**：调用 Gitee API 删除 `taishif/chat-1` 里上一小时之前的 `chat/messages` 消息与对应附件
- **保留**：账号 `chat/users.json`、头像 `chat/avatars`、永久存放区 `vault/`
- **密钥**：本仓库已配好 `GITEE_TOKEN`（Gitee 私人令牌，需 `projects` 权限）
- **心跳**：每天更新一次 `deploy/last-cleanup.txt`，避免 GitHub 因 60 天无提交自动停掉定时任务

## 启用（一次性，约 30 秒）

写入 `.github/workflows/` 需要令牌具备 `workflow` 权限，当前令牌没有，所以文件先放在 `deploy/`，
在网页上搬一次即可：

1. 打开 <https://github.com/hhuijk-hhuijkcom/liaotiankong>
2. **Add file → Create new file**，文件名填 `.github/workflows/cleanup-gitee-chats.yml`
3. 把 `deploy/cleanup-gitee-chats.yml` 的内容整段粘贴进去，提交
4. 到 **Actions** → 左侧 **Cleanup Gitee chats** → **Run workflow** 跑一次验证

## 本地手动清理

```bash
GITEE_TOKEN=<Gitee 令牌> python3 deploy/cleanup-chats.py            # 清空全部
GITEE_TOKEN=<Gitee 令牌> python3 deploy/cleanup-chats.py --keep-after "$(date -u +%Y-%m-%dT%H:00:00+00:00)"
```

## 兜底

网页端也有一层清理：任何成员打开聊天室（或页面一直开着）时，前端会自动把上一小时之前的
消息与附件清掉，所以即使工作流没跑，聊天室同样会每小时清空。
