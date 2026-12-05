# OpenChat · 基于 GitHub 存储的开源聊天室

纯前端零依赖的聊天室静态站点，界面清爽、支持明暗主题。所有数据（账号、消息、图片、视频、文件）都存放在 GitHub 私有仓库中，通过 GitHub Contents API 读写。

- 静态站点托管：主项目仓库 `hhuijk-hhuijkcom/hhuijk1312`（分支 `main`）
- 聊天数据仓库：`hhuijk-hhuijkcom/liaotian1`（私有）

## 功能

- 账号体系：**用户名 + 密码 + 令牌**，账号记录保存在聊天仓库的 `chat/users.json`
- 登录：输入用户名 + 密码 + 令牌，令牌用于访问仓库，密码以加盐 SHA-256 校验
- 注册：将新账号写入 `chat/users.json`（密码存加盐哈希，令牌随账号存档）
- 聊天：发送文字消息，显示时间与作者
- 附件：支持图片、视频预览与文件下载（≤ 25MB / 个）
- 消息按天归档，5 秒轮询自动刷新，支持明暗主题切换
- 记住登录：可持久保存在本设备，打开即自动登录，直到令牌失效或主动退出
- 一键清理：顶栏垃圾桶按钮，扫描所有消息并删除未被引用的孤儿附件（失败上传残留）

> 令牌只由用户在登录/注册时输入：勾选「保持登录」时会持久保存在本设备浏览器（localStorage），直到令牌失效或主动退出；未勾选则仅存当前会话。**令牌绝不写入网站代码或提交到静态仓库**。

## 运行

```bash
python3 -m http.server 8000
# 打开 http://localhost:8000
```

## 使用

1. 打开页面，切换到「注册」，填写用户名、密码，以及一个对 `hhuijk-hhuijkcom/liaotian1` 有读写权限的 GitHub 令牌（如 `ghp_...`），提交即可创建账号并进入聊天室。
2. 之后可用「登录」随时进入。
3. 已注册其他成员用各自具备仓库权限的令牌登录即可共享同一个聊天室。

## 数据存储结构（仓库 liaotian1）

```
chat/users.json                     账号数组 [{ username, passwordHash, token, createdAt }]
chat/messages/YYYY-MM-DD.json       每日消息数组
chat/media/<messageId>/<文件名>      消息附件（图片/视频/文件）
```

消息对象：

```json
{
  "id": "唯一ID",
  "author": "用户名",
  "text": "文字内容",
  "time": "ISO 时间",
  "attachments": [
    { "name": "原始文件名", "path": "chat/media/<id>/<安全文件名>", "size": 1234, "mime": "image/png", "kind": "image" }
  ]
}
```

私有仓库中的图片/视频通过带令牌的 `fetch` 读取为 Blob 后以 `object URL` 展示，令牌不会出现在任何 URL 中。

## 测试

```bash
node --test tests/*.test.js
```

## 目录结构

```
index.html            入口（登录/注册 + 聊天界面）
css/style.css         样式系统（明暗主题）
js/config.js          仓库与路径配置（不含任何令牌）
js/chat.js            纯逻辑工具（时间/文件/消息合并/密码哈希）
js/store.js           会话与主题存储
js/api.js             GitHub Contents API 封装（账号/消息/附件读写）
js/app.js             视图渲染与交互
tests/                node --test 单元测试
```
