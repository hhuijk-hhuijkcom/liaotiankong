# 每小时自动清空聊天室一

同一份清理脚本，两处可跑，二选一或都留着都行。

## 方案 A（推荐，免费）：GitHub Actions

- `deploy/cleanup-gitee-chats.yml`：每小时第 5 分钟触发，跑 `deploy/cleanup-chats.py`
- 密钥：本仓库已配好 Actions 密钥 `GITEE_TOKEN`
- 费用：私有仓库每月 2000 分钟免费，每小时一次≈720 分钟，够用且不花钱

启用（一次性，约 30 秒）：

1. 打开 <https://github.com/hhuijk-hhuijkcom/liaotiankong>
2. **Add file → Create new file**，文件名填 `.github/workflows/cleanup-gitee-chats.yml`
3. 粘贴 `deploy/cleanup-gitee-chats.yml` 的全部内容，提交
4. **Actions → Cleanup Gitee chats → Run workflow** 跑一次验证

> 之所以要手动粘一次：当前 GitHub 令牌没有 `workflow` 权限，无法用 API 写 `.github/workflows/`。

## 方案 B：Gitee Go 流水线（需付费额度）

- 仓库 <https://gitee.com/taishif/chat-1>，流水线 `.workflow/cleanup-chats.yml`，cron `0 0 * * * ?`（秒 分 时 日 月 周）
- 免费额度只有 200 分钟/仓库 + 每月 500 分钟，每小时一次≈720 分钟/月，**会显示「构建时长不足」**
- 想用这条：到 Gitee「计费管理」买加时包（800 分钟 200 元/月）或把频率降为每天一次

## 清理范围（两个方案一致）

- 删除：上一小时之前的 `chat/messages` 消息、对应 `chat/media/<消息ID>` 附件、聊天文件区 `chat/files`
- 保留：账号 `chat/users.json`、头像 `chat/avatars`、永久存放区 `vault/`

## 本地手动跑

```bash
python3 deploy/cleanup-chats.py --dry-run    # 只打印不动手
python3 deploy/cleanup-chats.py              # 真删（保留当前整点之后）
python3 deploy/cleanup-chats.py --all        # 全清
```

## 兜底

网页端还有一层：打开聊天室或页面跨过整点时，前端会把上一小时之前的内容清掉。即使云端定时没跑，聊天室同样每小时清空，只是需要有人打开页面。