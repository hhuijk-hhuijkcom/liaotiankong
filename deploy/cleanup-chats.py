#!/usr/bin/env python3
"""清空 Gitee 聊天仓库里的聊天记录（保留账号与 vault 永久文件）。

仅用标准库，可在 GitHub Actions / 本地 / 任意服务器上直接跑：
  GITEE_TOKEN=xxx python3 cleanup-chats.py                              # 删除全部消息与附件
  GITEE_TOKEN=xxx python3 cleanup-chats.py --keep-after 2026-12-06T03:00:00+08:00
                                                                        # 只删该时间点之前的（凌晨 3 点定时清理）
环境变量可覆盖: GITEE_OWNER(taishif) GITEE_REPO(chat-1) GITEE_BRANCH(master)
"""
import argparse
import base64
import datetime as dt
import json
import os
import sys
import urllib.error
import urllib.request

TOKEN = os.environ.get("GITEE_TOKEN", "").strip()
OWNER = os.environ.get("GITEE_OWNER", "taishif")
REPO = os.environ.get("GITEE_REPO", "chat-1")
BRANCH = os.environ.get("GITEE_BRANCH", "master")
API = f"https://gitee.com/api/v5/repos/{OWNER}/{REPO}"


def req(url, method="GET", body=None, ok=(200, 201, 204)):
    headers = {"Authorization": f"token {TOKEN}"}
    data = None
    if body is not None:
        headers["Content-Type"] = "application/json"
        data = json.dumps(body).encode()
    r = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(r, timeout=90) as resp:
            raw = resp.read()
            return resp.status, (json.loads(raw.decode() or "null") if raw else None)
    except urllib.error.HTTPError as e:
        if e.code in ok:
            return e.code, None
        print(f"  失败 {e.code} {url}: {e.read().decode()[:200]}", file=sys.stderr)
        return e.code, None


def list_dir(path):
    status, data = req(f"{API}/contents/{path}?ref={BRANCH}", ok=(200, 404))
    return [x for x in data if isinstance(x, dict)] if isinstance(data, list) else []


def get_text(path):
    status, data = req(f"{API}/contents/{path}?ref={BRANCH}", ok=(200, 404))
    if status != 200 or not isinstance(data, dict) or not data.get("content"):
        return None
    return base64.b64decode(data["content"]).decode()


def put_text(path, text, sha, message):
    body = {
        "access_token": TOKEN,
        "content": base64.b64encode(text.encode()).decode(),
        "message": message,
        "branch": BRANCH,
    }
    if sha:
        body["sha"] = sha
        return req(f"{API}/contents/{path}", "PUT", body)
    return req(f"{API}/contents/{path}", "POST", body)


def delete(path, sha, message):
    body = {"access_token": TOKEN, "message": message, "sha": sha, "branch": BRANCH}
    req(f"{API}/contents/{path}", "DELETE", body, ok=(200, 204, 404, 409))


def delete_tree(path):
    n = 0
    for item in list_dir(path):
        if item.get("type") == "dir":
            n += delete_tree(item["path"])
        else:
            delete(item["path"], item["sha"], f"cleanup: {item['name']}")
            n += 1
    return n


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--keep-after", default="", help="保留该时间之后的消息(ISO8601)，其余删除")
    args = ap.parse_args()
    if not TOKEN:
        sys.exit("缺少 GITEE_TOKEN")

    cutoff = None
    if args.keep_after:
        cutoff = dt.datetime.fromisoformat(args.keep_after)
        if cutoff.tzinfo is None:
            cutoff = cutoff.replace(tzinfo=dt.timezone.utc)

    removed_msgs = 0
    kept_ids = set()
    removed_ids = set()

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
            try:
                t = dt.datetime.fromisoformat(str(m.get("time", "")).replace("Z", "+00:00"))
            except Exception:
                t = None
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
            print(f"  删除 {path}")
        else:
            put_text(path, json.dumps(keep, ensure_ascii=False, indent=2), item["sha"],
                     f"cleanup: trim {item['name']}")
            print(f"  清理 {path} 保留 {len(keep)} 条")

    if cutoff is None:
        n = delete_tree("chat/media")
        print(f"  附件删除 {n} 个")
    else:
        for mid in removed_ids:
            if mid in kept_ids:
                continue
            n = delete_tree(f"chat/media/{mid}")
            if n:
                print(f"  附件删除 chat/media/{mid} ({n})")

    print(f"完成：删除消息 {removed_msgs if cutoff else '全部'} 条")


if __name__ == "__main__":
    main()
