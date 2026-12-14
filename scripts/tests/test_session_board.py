"""Run with python3 -m unittest scripts.tests.test_session_board."""

import json
import os
import sqlite3
import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from http.client import HTTPConnection
from pathlib import Path
from unittest.mock import patch

from scripts.session_board.board import reader
from scripts.session_board.board.groups import Conflict, GroupStore
from scripts.session_board.board.server import (
    Board,
    Handler,
    Source,
    ThreadingHTTPServer,
    source_colors,
)


def write_log(path: Path, *rows):
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("w", encoding="utf8") as stream:
        for row in rows:
            stream.write(json.dumps(row, separators=(",", ":")) + "\n")


def rollout(kind, **payload):
    return {"timestamp": "2026-01-01T00:00:00Z", "type": kind, "payload": payload}


class BoardTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.host = self.root / "host"
        self.dev = self.root / "dev"
        self.directory = self.root / "state"
        self.database = self.directory / "board.db"
        self.codex = self.host / ".codex/sessions/2026/01/01/rollout-01.jsonl"
        self.claude = self.dev / ".claude/projects/-workspace/01.jsonl"
        self.meta = rollout(
            "session_meta", id="01", cwd="/workspace", git={"branch": "feature"}
        )
        self.prompt = rollout("event_msg", type="user_message", message="Fix checkout")
        write_log(self.codex, self.meta, self.prompt)
        write_log(
            self.claude,
            {"type": "user", "sessionId": "01", "message": {"content": "Check totals"}},
            {
                "type": "assistant",
                "message": {"content": [{"type": "text", "text": "Done"}]},
            },
        )
        self.sources = [
            Source("host", "local", str(self.host)),
            Source("dev", "mount", str(self.dev)),
        ]
        self.board = Board(self.sources, self.directory)

    def test_environment_colors_stable_across_tools_order_and_palette_overflow(self):
        sources = [Source("宿主机", "local"), Source("rag-dev", "mount")]
        sources.extend(Source(f"dev-{i}", "docker") for i in range(20))
        colors = source_colors(sources)
        self.assertEqual(colors, source_colors(sources[::-1]))
        self.assertEqual(colors["宿主机"], source_colors([Source("local", "local")])["local"])
        for theme in ("light", "dark"):
            self.assertEqual(len({pair[theme] for pair in colors.values()}), len(sources))
            for pair in colors.values():
                self.assertRegex(pair[theme], r"^#[0-9a-f]{6}$")
        snapshot = self.board.snapshot()
        self.assertEqual(
            {s["name"]: s["colors"] for s in snapshot["sources"]},
            source_colors(self.sources),
        )

    def test_native_history_links_follow_provider_and_session_id(self):
        for _ in range(2):
            rows = self.board.snapshot()["sessions"]
            self.assertEqual(
                {r["key"]: r["vscodeUri"] for r in rows},
                {
                    "codex:01": "vscode://openai.chatgpt/local/01",
                    "claude:01": "vscode://anthropic.claude-code/open?session=01",
                },
            )

    def test_missing_or_invalid_id_does_not_become_a_link(self):
        write_log(self.codex, self.prompt)
        write_log(
            self.claude,
            {
                "type": "user",
                "sessionId": "01&prompt=extra",
                "message": {"content": "Test"},
            },
        )
        rows = self.board.snapshot()["sessions"]
        self.assertEqual(len(rows), 2)
        self.assertTrue(all(row["vscodeUri"] is None for row in rows))

    def test_codex_mirrors_tools_and_title_updates(self):
        write_log(
            self.codex,
            self.meta,
            rollout("turn_context", model="gpt-test"),
            rollout(
                "response_item",
                type="message",
                role="user",
                content=[
                    {"type": "input_text", "text": "# AGENTS.md instructions for /app"}
                ],
            ),
            self.prompt,
            rollout(
                "response_item", type="message", role="user", content="Fix checkout"
            ),
            rollout(
                "event_msg",
                type="item_completed",
                item={
                    "type": "AgentMessage",
                    "content": [{"type": "Text", "text": "Updated"}],
                },
            ),
            rollout(
                "response_item", type="message", role="assistant", content="Updated"
            ),
            rollout("response_item", type="reasoning", content="private"),
            rollout("response_item", type="function_call_output", output="private"),
        )
        with self.codex.open("ab") as f:
            f.write(b'{"type":')
        index = self.host / ".codex/session_index.jsonl"
        write_log(index, {"id": "01", "thread_name": "First"})
        host = self.sources[0]
        row = next(iter(host.refresh()[0].values()))
        self.assertEqual(
            (row["title"], row["model"], row["branch"]),
            ("First", "gpt-test", "feature"),
        )
        write_log(index, {"id": "01", "thread_name": "Renamed"})
        with patch.object(
            reader, "read_session", side_effect=AssertionError("read unchanged rollout")
        ):
            row = next(iter(host.refresh()[0].values()))
            self.assertEqual(row["title"], "Renamed")
        snapshot = json.dumps(self.board.snapshot())
        for content in ("Fix checkout", "Updated", "private", "AGENTS.md"):
            self.assertNotIn(content, snapshot)

    def test_response_only_and_ide_context(self):
        write_log(
            self.codex,
            self.meta,
            rollout(
                "response_item", type="message", role="developer", content="private"
            ),
            rollout(
                "response_item",
                type="message",
                role="user",
                content=[
                    {
                        "type": "input_text",
                        "text": "# Context from my IDE setup:\nfiles\n## My request:\nHelp",
                    }
                ],
            ),
            rollout(
                "response_item",
                type="message",
                role="assistant",
                content="First answer",
            ),
        )
        rows = self.board.snapshot()["sessions"]
        self.assertEqual(
            next(r["title"] for r in rows if r["provider"] == "codex"), "Help"
        )
        self.assertNotIn("First answer", json.dumps(rows))

    def test_resumed_session_changes_format_while_appending(self):
        write_log(
            self.codex,
            self.meta,
            rollout("event_msg", type="task_started"),
            rollout(
                "response_item",
                type="message",
                role="user",
                content="Earlier\nAdditional text",
            ),
        )
        self.board.snapshot()
        with self.codex.open("a") as stream:
            for row in [
                rollout("event_msg", type="task_started"),
                self.prompt,
                rollout(
                    "response_item", type="message", role="user", content="Fix checkout"
                ),
            ]:
                stream.write(json.dumps(row, separators=(",", ":")) + "\n")
        summary = next(
            s for s in self.board.snapshot()["sessions"] if s["provider"] == "codex"
        )
        self.assertEqual(summary["title"], "Earlier")
        self.assertEqual(summary["vscodeUri"], "vscode://openai.chatgpt/local/01")
        self.assertNotIn("Additional text", json.dumps(summary))
        self.assertNotIn("Fix checkout", json.dumps(summary))

    def test_claude_roles_and_subagents(self):
        write_log(
            self.claude,
            {
                "type": "user",
                "sessionId": "01",
                "message": {
                    "content": [
                        {
                            "type": "text",
                            "text": "<ide_selection>private</ide_selection>",
                        },
                        {"type": "text", "text": "Test"},
                    ]
                },
            },
            {
                "type": "assistant",
                "message": {
                    "model": "opus",
                    "content": [
                        {"type": "thinking", "thinking": "private"},
                        {"type": "text", "text": "OK"},
                        {"type": "tool_use", "name": "tool"},
                    ],
                },
            },
            {
                "type": "user",
                "message": {"content": [{"type": "tool_result", "content": "private"}]},
            },
            {"type": "user", "isMeta": True, "message": {"content": "private"}},
            {"type": "custom-title", "customTitle": "Review"},
        )
        write_log(
            self.claude.parent / "01/subagents/child.jsonl",
            {"type": "user", "message": {"content": "private"}},
        )
        write_log(
            self.codex, rollout("session_meta", thread_source="subagent"), self.prompt
        )
        rows = self.board.snapshot()["sessions"]
        self.assertEqual([(r["title"], r["model"]) for r in rows], [("Review", "opus")])
        for content in ("private", "Test", "OK"):
            self.assertNotIn(content, json.dumps(rows))

    def test_group_lifecycle_across_sources_and_restart(self):
        before = self.codex.read_bytes(), self.claude.read_bytes()
        keys = [s["key"] for s in self.board.snapshot()["sessions"]]
        self.assertEqual(set(keys), {"codex:01", "claude:01"})
        group = self.board.edit(
            {"revision": 0, "action": "create", "name": "Checkout", "keys": keys}
        )["groups"][0]
        self.assertFalse((self.directory / "groups.json").exists())
        self.assertEqual(self.database.stat().st_mode & 0o077, 0)
        with closing(sqlite3.connect(self.database)) as db:
            dump = "\n".join(db.iterdump())
            self.assertNotIn("Fix checkout", dump)
            self.assertNotIn("Check totals", dump)
            self.assertNotIn("/workspace", dump)
            self.assertNotIn("vscode://", dump)
            self.assertEqual(db.execute("PRAGMA integrity_check").fetchone(), ("ok",))
        self.claude.rename(self.claude.with_suffix(".offline"))
        restarted = Board(self.sources, self.directory)
        self.assertEqual(len(restarted.snapshot()["sessions"]), 1)
        result = restarted.edit(
            {"revision": 1, "action": "rename", "id": group["id"], "name": "Shipping"}
        )
        self.assertEqual(result["groups"][0]["keys"], keys)
        with self.assertRaises(Conflict):
            restarted.edit({"revision": 1, "action": "delete", "id": group["id"]})
        self.claude.with_suffix(".offline").rename(self.claude)
        self.assertEqual(len(restarted.snapshot()["sessions"]), 2)
        moved = restarted.edit(
            {"revision": 2, "action": "create", "name": "New", "keys": ["codex:01"]}
        )
        self.assertEqual(
            [g["keys"] for g in moved["groups"]], [["claude:01"], ["codex:01"]]
        )
        restarted.edit(
            {"revision": 3, "action": "move", "id": None, "keys": ["codex:01"]}
        )
        deleted = restarted.edit({"revision": 4, "action": "delete", "id": group["id"]})
        self.assertEqual(deleted["groups"][0]["keys"], [])
        self.assertEqual((self.codex.read_bytes(), self.claude.read_bytes()), before)

    def test_upgrade_retains_membership_and_notes_follow_the_session(self):
        self.board.snapshot()
        before = self.codex.read_bytes()
        key = "codex:01"
        old = self.board.edit({"action": "create", "name": "A", "keys": [key], "revision": 0})
        # Simulate a database created by the previous release.
        with closing(sqlite3.connect(self.database)) as db, db:
            db.execute("DROP TABLE feature_items")
            db.execute("DROP TABLE session_notes")
        board = Board(self.sources, self.directory)
        self.assertEqual(board.snapshot()["groups"], old["groups"])
        change = {"action": "annotate", "keys": [key]}
        board.edit({**change, "revision": 1, "description": "  权限过滤  "})
        saved = board.edit({**change, "revision": 2, "note": "已合并\n补测试 ✓"})
        self.assertEqual(saved["annotations"], {
            key: {"description": "权限过滤", "note": "已合并\n补测试 ✓"}
        })
        with self.assertRaises(Conflict):
            board.edit({**change, "revision": 2, "note": "旧内容"})
        board.edit({"action": "create", "name": "B", "keys": [key], "revision": 3})
        board.edit({"action": "move", "id": None, "keys": [key], "revision": 4})
        self.assertEqual(Board(self.sources, self.directory).snapshot()["annotations"], saved["annotations"])
        board.edit({**change, "revision": 5, "description": ""})
        cleared = board.edit({**change, "revision": 6, "note": ""})
        self.assertFalse(cleared.get("annotations"))
        self.assertEqual(self.codex.read_bytes(), before)

    def test_items_are_independent_and_scoped_to_their_feature(self):
        first = self.board.edit({"action": "create", "name": "A", "revision": 0})["groups"][0]["id"]
        second = self.board.edit({"action": "create", "name": "B", "revision": 1})["groups"][1]["id"]
        created = self.board.edit({
            "action": "addItem", "id": first, "title": "小陈负责压测", "note": "周五跟进", "revision": 2,
        })
        item = created["groups"][0]["items"][0]
        self.assertFalse(item["done"])
        self.assertEqual(created["groups"][0]["keys"], [])
        change = {"action": "updateItem", "id": first, "itemId": item["id"]}
        for invalid in ({"id": second}, {"done": 1}, {"title": " "}, {"note": []}):
            with self.assertRaises(ValueError):
                self.board.edit({**change, **invalid, "revision": 3})
        with self.assertRaises(ValueError):
            self.board.edit({"action": "delete", "id": first, "revision": 3})
        self.board.edit({**change, "title": "小陈已完成压测", "done": True, "revision": 3})
        restored = GroupStore(self.directory).snapshot()["groups"][0]["items"]
        self.assertEqual(restored, [{**item, "title": "小陈已完成压测", "done": True}])
        self.board.edit({**change, "action": "deleteItem", "revision": 4})
        self.board.edit({"action": "addItem", "id": first, "title": "二次确认", "revision": 5})
        self.board.edit({"action": "delete", "id": first, "deleteItems": True, "revision": 6})
        with closing(sqlite3.connect(self.database)) as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM feature_items").fetchone(), (0,))
            self.assertEqual(db.execute("PRAGMA foreign_key_check").fetchall(), [])

    def test_annotation_validation_is_atomic(self):
        self.board.snapshot()
        for invalid in (
            {"keys": ["codex:unknown"]}, {"keys": ["codex:01", "claude:01"]},
            {"description": "a\nb"}, {"description": "字" * 161},
            {"note": "x" * 32001}, {"note": 5},
        ):
            with self.assertRaises(ValueError):
                self.board.edit({"action": "annotate", "revision": 0, "keys": ["codex:01"],
                                 "note": "example", **invalid})
        self.assertEqual(self.board.store.snapshot(), {"revision": 0, "groups": []})

    def test_invalid_move_does_not_change_state(self):
        self.board.snapshot()
        original = self.board.edit({"revision": 0, "action": "create", "name": "One"})
        for action in (
            {"action": "create", "name": "One"},
            {"action": "create", "name": "  "},
            {"action": "move", "keys": ["unknown"]},
            {"action": "move", "id": "missing", "keys": ["codex:01"]},
        ):
            with self.assertRaises(ValueError):
                self.board.edit({"revision": 1, **action})
        self.assertEqual(GroupStore(self.directory).snapshot(), original)

    def test_first_start_imports_once_with_order_and_offline_members(self):
        directory = self.root / "upgrade"
        directory.mkdir()
        legacy = directory / "groups.json"
        data = {
            "revision": 17,
            "groups": [
                {
                    "id": "z1",
                    "name": "登录",
                    "keys": ["codex:absent", "claude:01", "codex:01"],
                },
                {"id": "a2", "name": "Empty", "keys": []},
            ],
        }
        legacy.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
        before = legacy.read_bytes()
        store = GroupStore(directory)
        self.assertEqual(store.snapshot(), data)
        for revision, target in enumerate(["z1", "a2"], start=17):
            store.edit({"revision": revision, "action": "delete", "id": target}, set())
        self.assertEqual(
            GroupStore(directory).snapshot(), {"revision": 19, "groups": []}
        )
        self.assertEqual(legacy.read_bytes(), before)
        with closing(sqlite3.connect(directory / "board.db")) as db:
            self.assertEqual(
                db.execute("SELECT COUNT(*) FROM feature_sessions").fetchone(), (0,)
            )

    def test_broken_import_rolls_back_and_can_be_retried(self):
        directory = self.root / "broken"
        directory.mkdir()
        legacy = directory / "groups.json"
        data = {
            "revision": 7,
            "groups": [
                {"id": "f1", "name": "One", "keys": ["codex:01"]},
                {"id": "f2", "name": "Two", "keys": ["codex:01"]},
            ],
        }
        for content in ("{", json.dumps(data)):
            legacy.write_text(content, encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "groups.json"):
                GroupStore(directory)
            self.assertEqual(legacy.read_text(encoding="utf-8"), content)
        data["groups"][1]["keys"] = ["claude:01"]
        legacy.write_text(json.dumps(data), encoding="utf-8")
        self.assertEqual(GroupStore(directory).snapshot(), data)

    def test_two_instances_cannot_commit_the_same_revision(self):
        other = Board(self.sources, self.directory)
        ready = threading.Barrier(2)

        def create(board, name):
            ready.wait(timeout=5)
            try:
                return board.edit({"action": "create", "name": name, "revision": 0})
            except Conflict:
                return None

        with ThreadPoolExecutor(max_workers=2) as pool:
            left = pool.submit(create, self.board, "Left")
            right = pool.submit(create, other, "Right")
            results = [left.result(), right.result()]
        self.assertEqual(results.count(None), 1)
        expected = results[0] or results[1]
        self.assertEqual(expected["revision"], 1)
        self.assertEqual(self.board.snapshot()["groups"], expected["groups"])
        self.assertEqual(other.snapshot()["groups"], expected["groups"])

    def test_failed_assignment_rolls_back_created_feature_and_old_membership(self):
        self.board.snapshot()
        change = {
            "action": "create",
            "name": "One",
            "revision": 0,
            "keys": ["codex:01", "claude:01"],
        }
        saved = self.board.edit(change)
        with closing(sqlite3.connect(self.database)) as db:
            db.execute("""CREATE TRIGGER fail_move BEFORE INSERT ON feature_sessions
                       WHEN NEW.session_key='claude:01'
                       BEGIN SELECT RAISE(ABORT, 'interrupted'); END""")
        with self.assertRaises(sqlite3.IntegrityError):
            self.board.edit({**change, "name": "Two", "revision": 1})
        self.assertEqual(GroupStore(self.directory).snapshot(), saved)

    def test_shared_mount_and_file_replacement(self):
        self.sources.append(Source("mirror", "mount", str(self.host)))
        rows = self.board.snapshot()["sessions"]
        self.assertEqual(len(rows), 2)
        self.assertEqual(
            next(r["sources"] for r in rows if r["provider"] == "codex"),
            ["host", "mirror"],
        )
        write_log(self.codex, rollout("session_meta", id="other"), self.prompt)
        keys = [r["key"] for r in self.board.snapshot()["sessions"]]
        self.assertNotIn("codex:01", keys)
        self.assertIn("codex:other", keys)

    def test_container_reader_protocol_and_unavailable_source(self):
        # Run the actual isolated Python command through a local Docker CLI stand-in.
        docker = self.root / "docker"
        docker.write_text(
            '#!/bin/sh\n[ "$1 $2 $3" = "exec -i dev" ] || exit 1\nshift 3\nexec "$@"\n'
        )
        docker.chmod(0o700)
        self.sources[1] = Source("dev", "docker", str(self.dev))
        self.sources.append(Source("offline", "docker"))
        with patch.dict(os.environ, PATH=f"{self.root}:{os.environ['PATH']}"):
            data = self.board.snapshot()
            self.assertEqual(len(data["sessions"]), 2)
            self.assertTrue(data["sources"][2]["warnings"])
            row = next(r for r in data["sessions"] if r["provider"] == "claude")
            self.assertEqual(row["title"], "Check totals")
            self.assertEqual(
                row["vscodeUri"], "vscode://anthropic.claude-code/open?session=01"
            )
            self.assertNotIn("Done", json.dumps(data))
            self.assertEqual(len(self.board.snapshot()["sessions"]), 2)

    def test_http_origin_and_path_boundaries(self):
        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        server.board = self.board
        self.addCleanup(server.server_close)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.shutdown)
        host = f"127.0.0.1:{server.server_port}"

        def request(method, path, **headers):
            with closing(HTTPConnection(host, timeout=3)) as conn:
                conn.request(
                    method,
                    path,
                    body='{"revision":0,"action":"create","name":"Group"}',
                    headers={"Content-Type": "application/json", **headers},
                )
                response = conn.getresponse()
                response.read()
                return response.status

        self.assertEqual(request("GET", "/api/board", Host="example.org"), 403)
        self.assertEqual(request("GET", "/api/board"), 200)
        self.assertEqual(request("GET", "/api/session/codex%3A01"), 404)
        self.assertEqual(request("GET", "/api/session/..%2F..%2F.env"), 404)
        self.assertEqual(
            request("POST", "/api/groups", Origin="https://example.org"), 403
        )
        self.assertEqual(request("POST", "/api/groups"), 403)
        self.assertEqual(self.board.store.snapshot(), {"revision": 0, "groups": []})
        self.assertEqual(request("POST", "/api/groups", Origin="http://" + host), 200)
