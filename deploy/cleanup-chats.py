#!/usr/bin/env python3
"""每天 03:00 清空 Gitee 聊天仓库里的聊天记录与附件（账号、永久存放区保留）。

在 Gitee Go 流水线里每天 03:00 自动执行，也可本地手动跑。

用法:
  python3 scripts/cleanup-chats.py                # 删除今天 03:00 之前的消息与附件（默认，每天 03:00 定时用）
  python3 scripts/cleanup-chats.py --all          # 全清（谨慎）
  python3 scripts/cleanup-chats.py --dry-run      # 只打印，不动手

密钥来源: 环境变量 GITEE_TOKEN，否则读取本仓库 chat/users.json 里第一个非空 token。
环境变量可覆盖: GITEE_OWNER(默认 taishif) GITEE_REPO(默认 chat-1) GITEE_BRANCH(默认 master)
"""
import argparse
import base64
import datetime as dt
import json
import os
import sys
import urllib.error
import urllib.request

OWNER = os.environ.get("GITEE_OWNER", "taishif")
REPO = os.environ.get("GITEE_REPO", "chat-1")
BRANCH = os.environ.get("GITEE_BRANCH", "master")
API = f"https://gitee.com/api/v5/repos/{OWNER}/{REPO}"
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DRY = False


def find_token():
    tok = os.environ.get("GITEE_TOKEN", "").strip()
    if tok:
        return tok
    for p in (os.path.join(ROOT, "chat", "users.json"), "chat/users.json"):
        try:
            with open(p, encoding="utf-8") as f:
                data = json.load(f)
        except Exception:
            continue
        users = data.get("users", []) if isinstance(data, dict) else data
        for u in users if isinstance(users, list) else []:
            t = str(u.get("token") or "").strip()
            if t:
                return t
    return ""


TOKEN = ""


def req(url, method="GET", body=None, ok=(200, 201, 204)):
    headers = {"Authorization": f"token {TOKEN}"}
    data = None
    if body is not None:
        headers["Content-Type"] = "application/json"
        data = json.dumps(body).encode()
    for attempt in range(3):
        r = urllib.request.Request(url, data=data, headers=headers, method=method)
        try:
            with urllib.request.urlopen(r, timeout=60) as resp:
                raw = resp.read()
                return resp.status, (json.loads(raw.decode() or "null") if raw else None)
        except urllib.error.HTTPError as e:
            if e.code in ok:
                return e.code, None
            # 5xx / 429 重试，4xx 直接返回
            if e.code >= 500 or e.code == 429:
                print(f"  重试 {e.code} {url}", file=sys.stderr)
                continue
            print(f"  失败 {e.code} {url}: {e.read().decode()[:200]}", file=sys.stderr)
            return e.code, None
        except Exception as e:
            print(f"  异常({attempt + 1}/3) {url}: {e}", file=sys.stderr)
    return 0, None


def list_dir(path):
    status, data = req(f"{API}/contents/{path}?ref={BRANCH}", ok=(200, 404))
    return [x for x in data if isinstance(x, dict)] if isinstance(data, list) else []


def get_text(path):
    status, data = req(f"{API}/contents/{path}?ref={BRANCH}", ok=(200, 404))
    if status != 200 or not isinstance(data, dict) or not data.get("content"):
        return None
    return base64.b64decode(data["content"]).decode()


def put_text(path, text, sha, message):
    if DRY:
        print(f"  [dry] 写入 {path}")
        return
    body = {
        "content": base64.b64encode(text.encode()).decode(),
        "message": message,
        "branch": BRANCH,
    }
    if sha:
        body["sha"] = sha
        req(f"{API}/contents/{path}", "PUT", body)
    else:
        req(f"{API}/contents/{path}", "POST", body)


def delete(path, sha, message):
    if DRY:
        print(f"  [dry] 删除 {path}")
        return True
    status, _ = req(f"{API}/contents/{path}", "DELETE",
                    {"message": message, "sha": sha, "branch": BRANCH},
                    ok=(200, 204, 404, 409))
    return status in (200, 204)


def delete_tree(path):
    n = 0
    for item in list_dir(path):
        if item.get("type") == "dir":
            n += delete_tree(item["path"])
        else:
            delete(item["path"], item["sha"], f"cleanup: {item['name']}")
            n += 1
    return n


def parse_time(s):
    try:
        t = dt.datetime.fromisoformat(str(s).replace("Z", "+00:00"))
        return t if t.tzinfo else t.replace(tzinfo=dt.timezone.utc)
    except Exception:
        return None


def main():
    global TOKEN, DRY
    ap = argparse.ArgumentParser()
    ap.add_argument("--keep-after", default="", help="保留该时间之后的消息(ISO8601)")
    ap.add_argument("--all", action="store_true", help="全部清空，不留当前这一小时")
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--token", default="")
    args = ap.parse_args()
    DRY = args.dry_run
    TOKEN = args.token.strip() or find_token()
    if not TOKEN:
        print("提示：没有可用密钥，本次跳过（不影响流水线）")
        return 0

    if args.all:
        cutoff = None
    elif args.keep_after:
        cutoff = parse_time(args.keep_after)
    else:
        # 默认：最近一个北京时间 03:00（每天 03:00 跑一次，删这之前的全部）
        cst = dt.timezone(dt.timedelta(hours=8))
        now = dt.datetime.now(cst)
        cutoff = now.replace(hour=3, minute=0, second=0, microsecond=0)
        if now < cutoff:
            cutoff -= dt.timedelta(days=1)
    print(f"目标 {OWNER}/{REPO}@{BRANCH} 保留起点: "
          f"{cutoff.astimezone(dt.timezone(dt.timedelta(hours=8))).strftime('%Y-%m-%d %H:%M') + ' (北京时间)' if cutoff else '全清'}")

    removed_msgs = 0
    kept_ids, removed_ids = set(), set()

    for item in list_dir("chat/messages"):
        if item.get("type") != "file" or not item["name"].endswith(".json"):
            continue
        path = item["path"]
        if cutoff is None:
            delete(path, item["sha"], f"cleanup: reset {item['name']}")
            print(f"  删除 {path}")
            continue
        try:
            arr = json.loads(get_text(path) or "[]")
        except Exception:
            arr = []
        if not isinstance(arr, list):
            arr = []
        keep = []
        for m in arr:
            t = parse_time(m.get("time", ""))
            if t and t < cutoff:
                removed_msgs += 1
                if m.get("id"):
                    removed_ids.add(m["id"])
            else:
                keep.append(m)
                if m.get("id"):
                    kept_ids.add(m["id"])
        if len(keep) == len(arr):
            continue
        if not keep:
            delete(path, item["sha"], f"cleanup: reset {item['name']}")
            print(f"  删除空文件 {path}")
        else:
            put_text(path, json.dumps(keep, ensure_ascii=False, indent=2), item["sha"],
                     f"cleanup: trim {item['name']}")
            print(f"  裁剪 {path} 保留 {len(keep)} 条")

    # 附件目录：默认只删被移除消息对应的目录；--all 时整目录清空
    if cutoff is None:
        n = delete_tree("chat/media")
        print(f"  消息附件删除 {n} 个")
    else:
        for mid in removed_ids:
            if mid in kept_ids:
                continue
            n = delete_tree(f"chat/media/{mid}")
            if n:
                print(f"  消息附件删除 chat/media/{mid} ({n})")

    # 聊天文件区（chat/files + 索引），不属于永久存放区，一并清空
    n = delete_tree("chat/files")
    idx = list_dir("chat") 
    files_json = None
    for it in idx:
        if it.get("name") == "files.json":
            files_json = it
    if files_json:
        put_text("chat/files.json", json.dumps({"items": []}, ensure_ascii=False, indent=2),
                 files_json["sha"], "cleanup: reset chat/files.json")
    print(f"  聊天文件清空 {n} 个")

    print(f"完成：删除消息 {removed_msgs if cutoff else '全部'} 条")
    return 0


if __name__ == "__main__":
    sys.exit(main())