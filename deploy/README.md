# 每小时整点自动清空聊天室一（Gitee 内执行）

清理任务跑在 **Gitee 自己的流水线（Gitee Go）** 里，不依赖 GitHub Actions。

- 仓库：<https://gitee.com/taishif/chat-1>
- 流水线文件：`.workflow/cleanup-chats.yml`（定时触发 `0 * * * ?`，每小时整点）
- 执行脚本：`scripts/cleanup-chats.py`
- 动作：删除上一小时之前的 `chat/messages` 消息、对应附件目录 `chat/media/<消息ID>`、聊天文件区 `chat/files`
- 保留：账号 `chat/users.json`、头像 `chat/avatars`、永久存放区 `vault/`
- 密钥：脚本优先读环境变量 `GITEE_TOKEN`，没有就自动读仓库里的 `chat/users.json`，无需额外配置

## 一次性开通（约 1 分钟）

1. 打开 <https://gitee.com/taishif/chat-1>
2. 左侧菜单 → **Gitee Go**，首次进入点「开通」
3. 流水线列表里会出现 **每小时清空聊天记录**，点进去 **运行** 一次，确认构建成功
4. 之后每小时整点自动执行，构建记录可在「构建历史」里查看

## 手动跑一次

```bash
git clone https://gitee.com/taishif/chat-1 && cd chat-1
python3 scripts/cleanup-chats.py --dry-run   # 只打印不动手
python3 scripts/cleanup-chats.py             # 真删（保留当前整点之后）
```

## 额度

免费版每月 1000 核分（1C2G 约 1000 分钟 / 2C4G 约 500 分钟），每次清理约 1 分钟：
每小时一次 ≈ 720 次/月，1C2G 约 720 核分，够用；2C4G 约 1440 核分，会超额。
建议在流水线「高级设置」里把资源规格选成 1C2G。

## 兜底

网页端也有一层清理：打开聊天室时前端会把上一小时之前的内容清掉，即使流水线没跑，聊天室同样会每小时清空。