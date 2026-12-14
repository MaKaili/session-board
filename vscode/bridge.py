"""Private JSON-lines channel for one VS Code window. No web server."""

import argparse
import json
import sqlite3
import sys
from pathlib import Path

from board.groups import Conflict
from board.server import Board, Source

PAGE_SIZE = 20


class SessionList:
    """Keep the complete search index in Python and page only ungrouped rows."""

    def __init__(self, board):
        self.board = board
        self.data = None
        self.limit = PAGE_SIZE
        self.inbox = []

    def snapshot(self):
        assigned = {key for group in self.data["groups"] for key in group["keys"]}
        grouped, self.inbox = [], []
        for row in self.data["sessions"]:
            target = grouped if row["key"] in assigned else self.inbox
            target.append(row)
        return {
            **self.data,
            "sessions": grouped + self.inbox[:self.limit],
            "inboxTotal": len(self.inbox),
        }

    def handle(self, request):
        action = request["action"]
        if action == "snapshot" or self.data is None:
            self.data = self.board.snapshot()
        if action == "search":
            return self.data
        if action == "localCodexIds":
            # Only native transcripts from this extension host qualify. Include
            # all pages, even when the new chat is outside the visible inbox.
            return [
                row["id"] for row in self.board.sources[0].summaries.values()
                if row.get("provider") == "codex" and row.get("nativeId")
            ]
        if action == "loadMore":
            # A stale click (e.g. after a refresh or worker restart) must not
            # skip a page or append the same sessions twice.
            if request.get("offset") != self.limit or self.limit >= len(self.inbox):
                return self.snapshot()
            start = self.limit
            self.limit += PAGE_SIZE
            return {"append": self.inbox[start:self.limit]}
        if action != "snapshot":
            result = self.board.edit(request)
            # The store omits empty annotations, including after the last
            # description or note was cleared.
            self.data.update({"annotations": {}, **result})
        return self.snapshot()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--home", action="append", default=[], metavar="LABEL=DIR")
    sources = [Source("当前环境", "local")]
    for item in parser.parse_args().home:
        label, _, path = item.partition("=")
        if not label.strip() or not path or any(s.name == label for s in sources):
            parser.error("--home 需要唯一来源名和挂载目录")
        # Keep temporarily unavailable mounts so the next refresh can recover.
        sources.append(Source(label, "mount", path))
    directory = Path.home() / ".local/share/session-board"
    sessions = SessionList(Board(sources, directory))
    for line in sys.stdin.buffer:
        try:
            request = json.loads(line)
            reply = {"data": sessions.handle(request)}
        except Conflict:
            reply = {"error": "其他窗口已更新分组，请刷新后重试。"}
        except ValueError as exc:
            reply = {"error": str(exc)}
        except sqlite3.Error:
            reply = {"error": "无法访问分组数据库，请检查目录权限和磁盘空间。"}
        # ASCII escaping works even when the remote shell uses a non-UTF-8 locale.
        print(json.dumps(reply), flush=True)


if __name__ == "__main__":
    main()
