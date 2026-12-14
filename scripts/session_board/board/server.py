"""Loopback-only HTTP server for the session board."""

from __future__ import annotations

import argparse
import colorsys
import json
import re
import sqlite3
import subprocess
import threading
import zlib
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from importlib.resources import files
from pathlib import Path

from . import reader
from .groups import Conflict, GroupStore

PACKAGE = files(__package__)
ASSETS = {
    "/": ("index.html", "text/html"),
    "/app.js": ("app.js", "text/javascript"),
    "/style.css": ("style.css", "text/css"),
}


def vscode_uri(provider: str, session_id: str) -> str | None:
    """Build a history link from the native ID, never from a prompt or path."""
    # VS Code can decode the query before the extension parses it. Restrict the
    # ID to a single token so it cannot introduce additional URI parameters.
    if not re.fullmatch(r"[A-Za-z0-9_-]+", session_id):
        return None
    if provider == "codex":
        return f"vscode://openai.chatgpt/local/{session_id}"
    if provider == "claude":
        return f"vscode://anthropic.claude-code/open?session={session_id}"
    return None


@dataclass
class Source:
    name: str
    kind: str
    home: str = ""
    # Keys identify files within this source and stay out of the browser.
    stamps: dict[str, str] = field(default_factory=dict)
    summaries: dict[str, dict] = field(default_factory=dict)

    def scan(self) -> dict:
        if self.kind != "docker":
            return reader.scan(self.home, self.stamps)
        # Reuse the exact same parser without installing files in the container.
        request = {"home": self.home, "known": self.stamps}
        program = PACKAGE.joinpath("reader.py").read_text(encoding="utf-8")
        proc = subprocess.run(
            ["docker", "exec", "-i", self.name, "python3", "-I", "-c", program],
            input=json.dumps(request).encode(),
            capture_output=True,
            timeout=45,
            check=True,
        )
        return json.loads(proc.stdout)

    def refresh(self) -> tuple[dict, list[str]]:
        try:
            data = self.scan()
        except (OSError, subprocess.SubprocessError, ValueError):
            if self.kind == "docker":
                return {}, ["连接失败，请检查 Docker、容器名称及容器内的 python3"]
            return {}, ["无法读取目录，请检查路径和权限"]
        self.summaries.update(data["changes"])
        self.stamps = data["stamps"]
        self.summaries = {key: self.summaries[key] for key in self.stamps}
        rows = {}
        for key, summary in self.summaries.items():
            if not summary:
                continue
            row = summary.copy()
            row["vscodeUri"] = (
                vscode_uri(row["provider"], row["id"]) if row.pop("nativeId") else None
            )
            if row["provider"] == "codex":
                row["title"] = data["titles"].get(row["id"]) or row["title"]
            rows[key] = row
        return rows, data["warnings"]


def source_colors(sources: list[Source]) -> dict[str, dict[str, str]]:
    """Share the same environment palette between the web and VS Code views."""
    def shade(hue: float, lightness: float) -> str:
        rgb = colorsys.hls_to_rgb(hue / 360, lightness, 0.86)
        return "#" + "".join(f"{round(c * 255):02x}" for c in rgb)

    # Reserve blue for the host. Resolve collisions by name, independent of
    # session order, scan results, and whether a mount is currently reachable.
    palette = [331, 181, 30, 153, 51, 5, 267, 91]
    used = {207}
    colors = {}
    for source in sorted(sources, key=lambda s: s.name):
        hue = 207
        if source.kind != "local":
            start = zlib.crc32(source.name.encode()) % len(palette)
            for hue in palette[start:] + palette[:start]:
                if hue not in used:
                    break
            else:
                # Split the largest remaining hue interval for additional sources.
                ordered = sorted(used)
                ordered.append(ordered[0] + 360)
                gap, left = max((b - a, a) for a, b in zip(ordered, ordered[1:]))
                hue = (left + gap / 2) % 360
            used.add(hue)

        colors[source.name] = {"dark": shade(hue, 0.69), "light": shade(hue, 0.31)}
    return colors


class Board:
    def __init__(self, sources: list[Source], directory: Path):
        self.sources = sources
        self.store = GroupStore(directory)
        self.lock = threading.Lock()
        self.session_keys: set[str] = set()

    def snapshot(self) -> dict:
        with (
            self.lock,
            ThreadPoolExecutor(max_workers=min(6, len(self.sources))) as pool,
        ):
            sessions, statuses = {}, []
            colors = source_colors(self.sources)
            for source, (rows, warnings) in zip(
                self.sources, pool.map(Source.refresh, self.sources)
            ):
                statuses.append(
                    {
                        "name": source.name,
                        "kind": source.kind,
                        "warnings": warnings[:3],
                        "colors": colors[source.name],
                    }
                )
                for row in rows.values():
                    # Bind mounts can expose one transcript twice. A feature follows
                    # its native provider + session ID even after moving the file.
                    key = f"{row['provider']}:{row['id']}"
                    current = sessions.get(key)
                    names = current["sources"] if current else []
                    if source.name not in names:
                        names.append(source.name)
                    if not current or row["updated"] > current["updated"]:
                        sessions[key] = {**row, "key": key, "sources": names}
            self.session_keys = set(sessions)
            return {
                # Keep page boundaries stable when several logs share a timestamp.
                "sessions": sorted(sessions.values(), key=lambda s: (-s["updated"], s["key"])),
                "sources": statuses,
                **self.store.snapshot(),
            }

    def edit(self, data: dict) -> dict:
        with self.lock:
            return self.store.edit(data, self.session_keys)


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        # Request URLs contain session IDs.
        pass

    def respond(self, payload, status=200, mime="application/json"):
        body = (
            payload
            if isinstance(payload, bytes)
            else json.dumps(payload, ensure_ascii=False).encode()
        )
        self.send_response(status)
        self.send_header("Content-Type", mime + "; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Cross-Origin-Resource-Policy", "same-origin")
        self.send_header(
            "Content-Security-Policy",
            "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'",
        )
        self.end_headers()
        try:
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def allowed(self) -> bool:
        host = self.headers.get("Host", "")
        origin = self.headers.get("Origin")
        return bool(re.fullmatch(r"(127\.0\.0\.1|localhost)(:\d+)?", host)) and (
            (origin is None and self.command == "GET") or origin == "http://" + host
        )

    def do_GET(self):
        if not self.allowed():
            return self.respond({"error": "仅允许本机访问"}, 403)
        if self.path in ASSETS:
            filename, mime = ASSETS[self.path]
            return self.respond(
                PACKAGE.joinpath("static").joinpath(filename).read_bytes(), mime=mime
            )
        if self.path == "/api/board":
            try:
                return self.respond(self.server.board.snapshot())
            except sqlite3.Error:
                return self.respond({"error": "无法读取分组，请检查本地数据库"}, 503)
        self.respond({"error": "找不到页面"}, 404)

    def do_POST(self):
        if not self.allowed() or self.headers.get_content_type() != "application/json":
            return self.respond({"error": "请求来源或格式不正确"}, 403)
        if self.path != "/api/groups":
            return self.respond({"error": "找不到页面"}, 404)
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if not 0 < length <= 1_000_000:
                raise ValueError("请求大小不正确")
            data = json.loads(self.rfile.read(length))
            if not isinstance(data, dict):
                return self.respond({"error": "请求格式不正确"}, 400)
            self.respond(self.server.board.edit(data))
        except Conflict:
            self.respond({"error": "其他窗口已更新分组，请刷新后重试"}, 409)
        except ValueError as exc:
            self.respond({"error": str(exc)}, 400)
        except sqlite3.Error:
            self.respond(
                {"error": "无法保存分组，请检查数据库状态、目录权限和可用空间"}, 503
            )


def main():
    parser = argparse.ArgumentParser(description="在本机整理会话并跳转到 VS Code")
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument(
        "--docker",
        action="append",
        default=[],
        metavar="NAME[=/home/user]",
        help="读取正在运行的容器，可重复指定",
    )
    parser.add_argument(
        "--home",
        action="append",
        default=[],
        metavar="LABEL=DIR",
        help="额外读取已挂载的用户主目录，可重复指定",
    )
    parser.add_argument(
        "--data-dir",
        type=Path,
        default=Path.home() / ".local/share/session-board",
        help="存放分组数据库 board.db 的本地目录",
    )
    args = parser.parse_args()
    sources = [
        Source("当前容器" if Path("/.dockerenv").exists() else "宿主机", "local")
    ]
    for item in args.home:
        label, _, path = item.partition("=")
        if not label.strip() or not Path(path).expanduser().is_dir() or not path:
            parser.error("--home 需要 LABEL=已挂载目录路径")
        sources.append(Source(label, "mount", path))
    for item in args.docker:
        name, _, home = item.partition("=")
        if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.-]*", name) or (
            home and not home.startswith("/")
        ):
            parser.error("--docker 需要容器名或 容器名=/用户主目录")
        sources.append(Source(name, "docker", home))
    if len({s.name for s in sources}) != len(sources):
        parser.error("数据源名称不能重复")
    if not 0 <= args.port <= 65535:
        parser.error("端口号应在 0 到 65535 之间")
    try:
        board = Board(sources, args.data_dir.expanduser())
    except (OSError, ValueError, sqlite3.Error) as exc:
        parser.error(f"无法初始化看板数据库（{args.data_dir}） {exc}")
    with ThreadingHTTPServer(("127.0.0.1", args.port), Handler) as httpd:
        httpd.board = board
        print(
            f"会话看板  http://127.0.0.1:{httpd.server_port}  ·  按 Ctrl+C 退出",
            flush=True,
        )
        try:
            httpd.serve_forever()
        except KeyboardInterrupt:
            pass
