import argparse
import json
import re
import secrets
import threading
import time
from collections import OrderedDict
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlsplit


MAX_RECORDS = 1000
MAX_BODY = 32 * 1024 * 1024
SESSION_TTL = 30
RESOURCE_TYPES = {"fetch", "xhr", "document", "stylesheet", "script", "image",
                  "media", "font", "websocket", "manifest", "other"}


class NetworkServer(ThreadingHTTPServer):
    """本地抓包查询服务；参数为监听地址；记录仅保存在内存中。"""

    def __init__(self, address):
        """初始化存储；address 为 (IP, 端口)；无返回值。"""
        super().__init__(address, NetworkHandler)
        self.records = OrderedDict()
        self.lock = threading.Lock()
        self.evicted = 0
        self.sessions = {}

    def service_actions(self):
        """定期删除心跳过期的会话和请求；无参数；无返回值。"""
        with self.lock:
            self.expire_sessions()

    def expire_sessions(self):
        """持锁时清理过期会话；无参数；无返回值。"""
        expired = [key for key, value in self.sessions.items() if value["expires"] <= time.monotonic()]
        for key in expired:
            del self.sessions[key]
        for key in list(self.records):
            if (self.records[key]["session_id"] not in self.sessions
                    and self.records[key].get("clear_on_close", True)):
                del self.records[key]


class NetworkHandler(BaseHTTPRequestHandler):
    """处理本地 HTTP 查询和扩展上报；响应统一使用 JSON。"""

    def _allowed(self):
        """检查 Host 和 Origin；无参数；返回是否允许访问。"""
        origin = self.headers.get("Origin", "")
        valid_origin = (not origin or origin == f"http://127.0.0.1:{self.server.server_port}"
                        or re.fullmatch(r"chrome-extension://[a-p]{32}", origin))
        return self.headers.get("Host") == f"127.0.0.1:{self.server.server_port}" and valid_origin

    def _reply(self, status, data):
        """发送 JSON；status 为状态码，data 为响应数据；无返回值。"""
        body = json.dumps(data, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        origin = self.headers.get("Origin", "")
        if re.fullmatch(r"chrome-extension://[a-p]{32}", origin):
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Content-Type")
            self.send_header("Vary", "Origin")
        self.end_headers()
        self.wfile.write(body)

    def do_OPTIONS(self):
        """处理扩展预检；无参数；返回允许的方法或 403。"""
        self._reply(200 if self._allowed() else 403, {})

    def do_GET(self):
        """提供管理页面或查询记录；支持查询过滤和摘要；返回页面、列表或详情。"""
        if not self._allowed():
            self._reply(403, {"error": "不允许的 Host 或 Origin"})
            return
        route = urlsplit(self.path)
        pages = {"/": ("index.html", "text/html"), "/ui/app.js": ("app.js", "text/javascript"),
                 "/ui/style.css": ("style.css", "text/css")}
        if route.path in pages:
            name, content_type = pages[route.path]
            try:
                body = (Path(__file__).parent / "ui" / name).read_bytes()
            except OSError:
                self._reply(500, {"error": "管理页面文件不可用，请检查 ui 目录是否完整"})
                return
            self.send_response(200)
            self.send_header("Content-Type", content_type + "; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("Content-Security-Policy", "default-src 'none'; script-src 'self'; "
                             "style-src 'self'; connect-src 'self'; base-uri 'none'; "
                             "frame-ancestors 'none'; form-action 'none'")
            self.end_headers()
            self.wfile.write(body)
            return
        query = parse_qs(route.query)
        tab_id = query.get("tab_id", [None])[0]
        types = query.get("type", [""])[0]
        aliases = {"js": "script", "html": "document"}
        types = [aliases.get(value.strip().lower(), value.strip().lower())
                 for value in types.split(",")] if types else []
        if any(value not in RESOURCE_TYPES for value in types):
            self._reply(400, {"error": "type 包含未知资源类型"})
            return
        try:
            tab_id = int(tab_id) if tab_id is not None else None
        except ValueError:
            self._reply(400, {"error": "tab_id 必须是整数"})
            return
        with self.server.lock:
            self.server.expire_sessions()
            if route.path == "/health":
                data = {"count": len(self.server.records), "limit": MAX_RECORDS,
                        "evicted": self.server.evicted}
            elif route.path == "/requests":
                keyword = query.get("url", [""])[0]
                items = [item for item in self.server.records.values()
                         if (tab_id is None or item["tab_id"] == tab_id)
                         and keyword in item["entry"]["request"]["url"]
                         and (not types or item["resource_type"] in types)]
                if query.get("summary", [""])[0] == "1":
                    items = [{"id": item["id"], "tab_id": item["tab_id"],
                              "resource_type": item["resource_type"],
                              "url": item["entry"]["request"]["url"],
                              "method": item["entry"]["request"].get("method", ""),
                              "status": item["entry"]["response"].get("status", 0)} for item in items]
                data = {"count": len(items), "items": items}
            elif route.path.startswith("/requests/"):
                data = self.server.records.get(unquote(route.path[len("/requests/"):]))
            elif route.path == "/debugger":
                session = self.server.sessions.get(query.get("session_id", [""])[0])
                if not session or session.get("closed"):
                    self._reply(410, {"error": "调试会话已关闭或过期"})
                    return
                data = session.get("debugger", {"command": None, "result": None, "breakpoint_url": ""})
            else:
                data = None
        self._reply(200 if data is not None else 404, data if data is not None else {"error": "未找到"})

    def do_POST(self):
        """接收 HAR、会话或批量删除；请求体为 JSON；返回保存或删除结果。"""
        if not self._allowed():
            self._reply(403, {"error": "不允许的 Host 或 Origin"})
            return
        if self.path not in ("/requests", "/sessions", "/requests/delete", "/debugger"):
            self._reply(404, {"error": "未找到"})
            return
        if self.headers.get_content_type() != "application/json":
            self._reply(415, {"error": "需要 application/json"})
            return
        try:
            size = int(self.headers.get("Content-Length", "0"))
            if not 0 < size <= MAX_BODY:
                self._reply(413, {"error": "单条记录上限为 32 MiB"})
                return
            self.connection.settimeout(10)
            item = json.loads(self.rfile.read(size))
            if not isinstance(item, dict):
                raise ValueError("JSON 必须是对象")
            if self.path == "/debugger":
                session_id = item.get("session_id")
                action = item.get("action")
                url = item.get("url", "")
                line = item.get("line", 1)
                if (not isinstance(session_id, str) or not 0 < len(session_id) <= 128
                        or action not in ("set-breakpoint", "clear-breakpoint", "open-source")
                        or set(item) - {"session_id", "action", "url", "line"}
                        or not isinstance(url, str) or len(url) > 4096
                        or type(line) is not int or not 1 <= line <= 10000000):
                    raise ValueError("无效调试命令：需要有效会话、操作、URL（最多 4096 字符）和正整数行号")
                if action == "set-breakpoint" and not url.strip():
                    raise ValueError("断点 URL 关键字不能为空")
                if action == "open-source" and urlsplit(url).scheme not in ("http", "https"):
                    raise ValueError("源码 URL 必须使用 http 或 https")
                with self.server.lock:
                    self.server.expire_sessions()
                    session = self.server.sessions.get(session_id)
                    if not session or session.get("closed"):
                        self._reply(410, {"error": "调试会话已关闭或过期"})
                        return
                    state = session.setdefault("debugger", {"command": None, "result": None, "breakpoint_url": ""})
                    if state["command"] and state["result"] is None:
                        self._reply(409, {"error": "上一条调试命令尚未完成，请保持 DevTools 打开并等待"})
                        return
                    state["command"] = {"id": secrets.token_hex(16), "action": action, "url": url, "line": line}
                    state["result"] = None
                    data = dict(state)
                self._reply(202, data)
                return
            if self.path == "/requests/delete":
                ids = item.get("ids")
                if (set(item) != {"ids"} or not isinstance(ids, list) or not 0 < len(ids) <= MAX_RECORDS
                        or any(not isinstance(key, str) or not 0 < len(key) <= 128 for key in ids)):
                    raise ValueError("ids 必须为 1 至 1000 个有效记录 ID 组成的数组，且不接受其他字段")
                with self.server.lock:
                    deleted = 0
                    for key in set(ids):
                        if key in self.server.records:
                            del self.server.records[key]
                            deleted += 1
                self._reply(200, {"deleted": deleted})
                return
            session_id = item.get("session_id")
            if (not isinstance(session_id, str) or not 0 < len(session_id) <= 128
                    or type(item.get("tab_id")) is not int):
                raise ValueError("缺少有效的 session_id 或 tab_id")
            if self.path == "/sessions":
                clear_on_close = item.get("clear_on_close", True)
                if type(clear_on_close) is not bool:
                    raise ValueError("clear_on_close 必须是布尔值")
                types = item.get("types")
                if not isinstance(types, list) or any(not isinstance(value, str) or value not in RESOURCE_TYPES for value in types):
                    raise ValueError("types 必须为有效资源类型组成的数组")
                result = item.get("debugger_result")
                if result is not None and (not isinstance(result, dict)
                        or set(result) != {"id", "error"}
                        or not isinstance(result["id"], str) or len(result["id"]) > 128
                        or (result["error"] is not None and
                            (not isinstance(result["error"], str) or len(result["error"]) > 4096))):
                    raise ValueError("无效的调试结果")
                with self.server.lock:
                    self.server.expire_sessions()
                    previous = self.server.sessions.get(session_id)
                    if previous and (previous.get("closed") or previous["tab_id"] != item["tab_id"]):
                        self._reply(410, {"error": "会话已关闭或标签页不匹配"})
                        return
                    session = previous if previous is not None else {}
                    session.update({
                        "tab_id": item["tab_id"], "types": types,
                        "clear_on_close": clear_on_close,
                        "expires": time.monotonic() + SESSION_TTL})
                    self.server.sessions[session_id] = session
                    state = session.get("debugger")
                    if state and result and result["id"] == state["command"]["id"]:
                        state["result"] = result
                        if result["error"] is None:
                            if state["command"]["action"] == "set-breakpoint":
                                state["breakpoint_url"] = state["command"]["url"]
                            elif state["command"]["action"] == "clear-breakpoint":
                                state["breakpoint_url"] = ""
                    command = state["command"] if state and state["result"] is None else None
                    for key in list(self.server.records):
                        record = self.server.records[key]
                        if record["session_id"] == session_id:
                            if clear_on_close:
                                record.pop("clear_on_close", None)
                            else:
                                record["clear_on_close"] = False
                            if record["resource_type"] not in types:
                                del self.server.records[key]
                self._reply(200, {"reset": previous is None, "ttl": SESSION_TTL,
                                  "debugger_command": command})
                return
            valid = (isinstance(item, dict) and isinstance(item.get("id"), str)
                     and 0 < len(item["id"]) <= 128 and type(item.get("tab_id")) is int
                     and isinstance(item.get("entry"), dict)
                     and isinstance(item["entry"].get("request"), dict)
                     and isinstance(item["entry"]["request"].get("url"), str)
                     and isinstance(item["entry"].get("response"), dict)
                     and isinstance(item.get("body"), dict)
                     and isinstance(item.get("resource_type"), str)
                     and item["resource_type"] in RESOURCE_TYPES)
            if not valid:
                raise ValueError("缺少 id、tab_id、entry.request.url、entry.response 或 body")
        except (ValueError, UnicodeError, TimeoutError) as error:
            self._reply(400, {"error": str(error)})
            return
        with self.server.lock:
            self.server.expire_sessions()
            session = self.server.sessions.get(session_id)
            if not session or session.get("closed") or session["tab_id"] != item["tab_id"]:
                self._reply(410, {"error": "会话已关闭或过期，请重新发送心跳"})
                return
            if item["resource_type"] not in session["types"]:
                self._reply(200, {"filtered": item["id"]})
                return
            existing = self.server.records.get(item["id"])
            if existing and existing["session_id"] != session_id:
                self._reply(409, {"error": "记录 ID 已被其他会话使用"})
                return
            if session.get("clear_on_close", True):
                item.pop("clear_on_close", None)
            else:
                item["clear_on_close"] = False
            self.server.records[item["id"]] = item
            if len(self.server.records) > MAX_RECORDS:
                self.server.records.popitem(last=False)
                self.server.evicted += 1
        self._reply(200, {"saved": item["id"]})

    def do_DELETE(self):
        """清理全部或指定标签页记录、关闭会话；参数来自路径和查询；返回删除数量。"""
        if not self._allowed():
            self._reply(403, {"error": "不允许的 Host 或 Origin"})
            return
        route = urlsplit(self.path)
        if route.path.startswith("/sessions/"):
            session_id = unquote(route.path[len("/sessions/"):])
            with self.server.lock:
                session = self.server.sessions.get(session_id)
                if session:
                    session["closed"] = True
                    session["expires"] = time.monotonic() + SESSION_TTL
                else:
                    self.server.sessions[session_id] = {
                        "closed": True, "expires": time.monotonic() + SESSION_TTL}
                ids = [key for key, item in self.server.records.items()
                       if item["session_id"] == session_id and item.get("clear_on_close", True)]
                for key in ids:
                    del self.server.records[key]
            self._reply(200, {"deleted": len(ids)})
            return
        if route.path != "/requests":
            self._reply(404, {"error": "未找到"})
            return
        query = parse_qs(route.query, keep_blank_values=True)
        if query and (set(query) != {"tab_id"} or len(query["tab_id"]) != 1):
            self._reply(400, {"error": "DELETE /requests 仅支持单个 tab_id 参数"})
            return
        tab_id = query.get("tab_id", [None])[0]
        try:
            tab_id = int(tab_id) if tab_id is not None else None
        except ValueError:
            self._reply(400, {"error": "tab_id 必须是整数"})
            return
        with self.server.lock:
            ids = [key for key, item in self.server.records.items()
                   if tab_id is None or item["tab_id"] == tab_id]
            for key in ids:
                del self.server.records[key]
        self._reply(200, {"deleted": len(ids), "tab_id": tab_id})


def main():
    """读取 --port 并启动回环服务；无参数；中断后关闭服务。"""
    parser = argparse.ArgumentParser(description="DevTools Network 本地 HTTP 桥接")
    parser.add_argument("--port", type=int, default=8765)
    args = parser.parse_args()
    server = NetworkServer(("127.0.0.1", args.port))
    print(f"管理页面：http://127.0.0.1:{server.server_port}/", flush=True)
    print(f"查询接口：http://127.0.0.1:{server.server_port}/requests", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
