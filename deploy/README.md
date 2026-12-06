# 每天 03:00 自动清空聊天室一

同一份清理脚本，两处可跑，任选其一。

## 方案 A：Gitee Go 流水线（每天一次，免费额度够用）

- 仓库 <https://gitee.com/taishif/chat-1>，流水线 `.workflow/cleanup-chats.yml`
- cron `0 0 3 * * ?`（秒 分 时 日 月 周），每天 03:00
- 每天一次 ≈ 30 分钟/月，免费额度（200 分钟/仓库 + 每月 500 分钟）足够
- 用法：仓库页 → **Gitee Go** → 流水线 **CleanupChats** → 运行一次

## 方案 B：GitHub Actions（备用，免费 2000 分钟/月）

- `deploy/cleanup-gitee-chats.yml`，每天 03:10 跑 `deploy/cleanup-chats.py`
- 密钥 `GITEE_TOKEN` 已配好在 GitHub 仓库
- 启用：在 GitHub 网页新建 `.github/workflows/cleanup-gitee-chats.yml`，粘贴该文件内容（令牌无 `workflow` 权限，无法 API 写入）

## 清理范围（两个方案一致）

- 删除：今天 03:00 之前的 `chat/messages` 消息、对应 `chat/media/<消息ID>` 附件、聊天文件区 `chat/files`
- 保留：账号 `chat/users.json`、头像 `chat/avatars`、永久存放区 `vault/`

## 本地手动跑

```bash
python3 deploy/cleanup-chats.py --dry-run        # 只打印不动手
python3 deploy/cleanup-chats.py                  # 删今天 03:00 之前的
python3 deploy/cleanup-chats.py --keep-after 2026-12-06T03:00:00+08:00
python3 deploy/cleanup-chats.py --all            # 全清
```

## 兜底

网页端也有同样的逻辑：打开聊天室或页面跨过 03:00 时，前端会清掉今天 03:00 之前的内容。
即使云端定时没跑，聊天室同样每天清空，只是需要有人打开页面。