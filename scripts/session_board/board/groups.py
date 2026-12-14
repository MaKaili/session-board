"""SQLite storage for the standalone board's local preferences."""

from __future__ import annotations

import json
import re
import sqlite3
from collections.abc import Iterable
from contextlib import closing, contextmanager
from pathlib import Path
from uuid import uuid4


class Conflict(Exception):
    """A different tab or process committed a newer grouping."""


def feature_name(value: object) -> str:
    if not isinstance(value, str) or not 1 <= len(value.strip()) <= 60:
        raise ValueError("请输入 1 到 60 个字符的功能名称")
    return value.strip()


def short_text(value: object, *, optional=False) -> str:
    if not isinstance(value, str) or any(c in value for c in "\n\r\0"):
        raise ValueError("请填写单行文字")
    value = value.strip()
    if len(value) > 160 or not (optional or value):
        raise ValueError("请输入 1 到 160 个字符的事项或子功能描述")
    return value


def note_text(value: object) -> str:
    if not isinstance(value, str) or "\0" in value or len(value) > 32000:
        raise ValueError("备注需为不超过 32000 个字符的文字")
    return value


class GroupStore:
    """Keep feature membership independent of the currently reachable sources."""

    def __init__(self, directory: Path):
        directory.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.path = directory / "board.db"
        if not self.path.exists():
            self.path.touch(mode=0o600)
        with self._transaction(write=True) as db:
            # The singleton row marks a completed initialization, including an
            # empty initial board. A failed legacy import must leave it absent.
            db.execute("""CREATE TABLE IF NOT EXISTS board_state (
                    id INTEGER PRIMARY KEY CHECK (id = 1),
                    revision INTEGER NOT NULL CHECK (revision >= 0)
                )""")
            # Apply these additions to existing boards too. Notes follow the
            # transcript, even when it moves or a mounted source is offline.
            db.execute("""CREATE TABLE IF NOT EXISTS session_notes (
                    session_key TEXT PRIMARY KEY NOT NULL,
                    description TEXT NOT NULL,
                    note TEXT NOT NULL
                )""")
            db.execute("""CREATE TABLE IF NOT EXISTS feature_items (
                    id TEXT PRIMARY KEY NOT NULL,
                    feature_id TEXT NOT NULL REFERENCES features(id) ON DELETE CASCADE,
                    title TEXT NOT NULL,
                    note TEXT NOT NULL,
                    done INTEGER NOT NULL DEFAULT 0 CHECK (done IN (0, 1))
                )""")
            if db.execute("SELECT 1 FROM board_state WHERE id = 1").fetchone():
                return
            db.execute("""CREATE TABLE features (
                    id TEXT PRIMARY KEY NOT NULL,
                    name TEXT NOT NULL UNIQUE,
                    sort_order INTEGER NOT NULL UNIQUE
                )""")
            # session_key is provider:session_id. Its uniqueness enforces one
            # feature per session even when a source is temporarily offline.
            db.execute("""CREATE TABLE feature_sessions (
                    session_key TEXT PRIMARY KEY NOT NULL,
                    feature_id TEXT NOT NULL REFERENCES features(id) ON DELETE CASCADE,
                    sort_order INTEGER NOT NULL,
                    UNIQUE (feature_id, sort_order)
                )""")
            legacy = directory / "groups.json"
            revision = self._import_legacy(db, legacy) if legacy.exists() else 0
            db.execute(
                "INSERT INTO board_state (id, revision) VALUES (1, ?)", (revision,)
            )

    @contextmanager
    def _transaction(self, *, write=False):
        # Each HTTP thread owns its connection. Acquire the write lock before
        # checking revision so another board process cannot pass the same check.
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute("PRAGMA foreign_keys = ON")
            db.execute("BEGIN IMMEDIATE" if write else "BEGIN")
            yield db

    @staticmethod
    def _import_legacy(db: sqlite3.Connection, path: Path) -> int:
        """Import the former JSON file once, without editing or deleting it."""
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
            revision, groups = data["revision"], data["groups"]
            if (
                type(revision) is not int
                or revision < 0
                or not isinstance(groups, list)
            ):
                raise ValueError("分组或版本号格式错误")
            for position, group in enumerate(groups):
                target, keys = group["id"], group["keys"]
                if not re.fullmatch(r"[A-Za-z0-9_-]+", target) or target in (
                    "all",
                    "inbox",
                ):
                    raise ValueError("功能 ID 格式错误")
                if not isinstance(keys, list) or any(
                    not isinstance(key, str)
                    or not key.startswith(("codex:", "claude:"))
                    for key in keys
                ):
                    raise ValueError("会话标识格式错误")
                db.execute(
                    "INSERT INTO features (id, name, sort_order) VALUES (?, ?, ?)",
                    (target, feature_name(group["name"]), position),
                )
                GroupStore._add_members(db, target, keys)
            return revision
        except (
            KeyError,
            TypeError,
            ValueError,
            OverflowError,
            sqlite3.IntegrityError,
        ) as exc:
            raise ValueError(
                f"无法导入 {path}，请检查文件格式、分组名称和重复归属。原文件已保留。"
            ) from exc

    @staticmethod
    def _add_members(db: sqlite3.Connection, target: str, keys: Iterable[str]) -> None:
        start = db.execute(
            """SELECT COALESCE(MAX(sort_order), -1) + 1
               FROM feature_sessions WHERE feature_id = ?""",
            (target,),
        ).fetchone()[0]
        db.executemany(
            """INSERT INTO feature_sessions (session_key, feature_id, sort_order)
               VALUES (?, ?, ?)""",
            ((key, target, pos) for pos, key in enumerate(keys, start)),
        )

    @staticmethod
    def _snapshot(db: sqlite3.Connection) -> dict:
        revision = db.execute(
            "SELECT revision FROM board_state WHERE id = 1"
        ).fetchone()[0]
        groups = {
            key: {"id": key, "name": name, "keys": []}
            for key, name in db.execute(
                "SELECT id, name FROM features ORDER BY sort_order"
            )
        }
        for feature, key in db.execute(
            "SELECT feature_id, session_key FROM feature_sessions ORDER BY feature_id, sort_order"
        ):
            groups[feature]["keys"].append(key)
        for feature, item, title, note, done in db.execute(
            "SELECT feature_id, id, title, note, done FROM feature_items ORDER BY done, rowid"
        ):
            groups[feature].setdefault("items", []).append(
                {"id": item, "title": title, "note": note, "done": bool(done)}
            )
        result = {"revision": revision, "groups": list(groups.values())}
        annotations = {
            key: {"description": description, "note": note}
            for key, description, note in db.execute(
                "SELECT session_key, description, note FROM session_notes"
            )
        }
        if annotations:
            result["annotations"] = annotations
        return result

    @staticmethod
    def _annotate(db: sqlite3.Connection, key: str, data: dict) -> None:
        if "description" not in data and "note" not in data:
            raise ValueError("请填写子功能描述或备注")
        description, note = db.execute(
            "SELECT description, note FROM session_notes WHERE session_key = ?", (key,)
        ).fetchone() or ("", "")
        description = short_text(data.get("description", description), optional=True)
        note = note_text(data.get("note", note))
        if not description and not note:
            db.execute("DELETE FROM session_notes WHERE session_key = ?", (key,))
        else:
            db.execute(
                """INSERT INTO session_notes (session_key, description, note) VALUES (?, ?, ?)
                   ON CONFLICT(session_key) DO UPDATE SET
                       description = excluded.description, note = excluded.note""",
                (key, description, note),
            )

    @staticmethod
    def _edit_item(db: sqlite3.Connection, target: str, data: dict) -> None:
        if data["action"] == "addItem":
            db.execute(
                "INSERT INTO feature_items (id, feature_id, title, note) VALUES (?, ?, ?, ?)",
                (uuid4().hex, target, short_text(data.get("title")), note_text(data.get("note", ""))),
            )
            return
        item = data.get("itemId")
        if not isinstance(item, str):
            raise ValueError("找不到该事项")
        row = db.execute(
            "SELECT title, note, done FROM feature_items WHERE id = ? AND feature_id = ?",
            (item, target),
        ).fetchone()
        if not row:
            raise ValueError("找不到该事项")
        if data["action"] == "deleteItem":
            db.execute("DELETE FROM feature_items WHERE id = ?", (item,))
            return
        title = short_text(data.get("title", row[0]))
        note = note_text(data.get("note", row[1]))
        done = data.get("done", bool(row[2]))
        if not isinstance(done, bool):
            raise ValueError("事项的完成状态无效")
        db.execute(
            "UPDATE feature_items SET title = ?, note = ?, done = ? WHERE id = ?",
            (title, note, done, item),
        )

    def snapshot(self) -> dict:
        with self._transaction() as db:
            return self._snapshot(db)

    def edit(self, data: dict, available: set[str]) -> dict:
        """Commit a single edit and its revision together, or roll both back."""
        with self._transaction(write=True) as db:
            revision = db.execute(
                "SELECT revision FROM board_state WHERE id = 1"
            ).fetchone()[0]
            if data.get("revision") != revision:
                raise Conflict()
            action, target, keys = (
                data.get("action"),
                data.get("id"),
                data.get("keys", []),
            )
            if not isinstance(keys, list) or any(
                not isinstance(k, str) or k not in available for k in keys
            ):
                raise ValueError("所选会话已变化，请刷新")
            if action == "annotate":
                if len(keys) != 1:
                    raise ValueError("请选择一条会话")
            elif action == "create":
                target = uuid4().hex
            elif not (action == "move" and target is None) and (
                not isinstance(target, str)
                or not db.execute(
                    "SELECT 1 FROM features WHERE id = ?", (target,)
                ).fetchone()
            ):
                raise ValueError("找不到该功能")

            if action == "annotate":
                self._annotate(db, keys[0], data)
            elif action in ("addItem", "updateItem", "deleteItem"):
                self._edit_item(db, target, data)
            elif action in ("create", "rename"):
                name = feature_name(data.get("name"))
                if db.execute(
                    "SELECT 1 FROM features WHERE name = ? AND id <> ?", (name, target)
                ).fetchone():
                    raise ValueError("已有同名功能")
                if action == "create":
                    db.execute(
                        """INSERT INTO features (id, name, sort_order)
                           SELECT ?, ?, COALESCE(MAX(sort_order), -1) + 1 FROM features""",
                        (target, name),
                    )
                else:
                    db.execute(
                        "UPDATE features SET name = ? WHERE id = ?", (name, target)
                    )
            elif action == "delete":
                if data.get("deleteItems") is not True and db.execute(
                    "SELECT 1 FROM feature_items WHERE feature_id = ?", (target,)
                ).fetchone():
                    raise ValueError("该功能还有事项，请先确认删除事项")
                db.execute("DELETE FROM features WHERE id = ?", (target,))
            elif action != "move" or not keys:
                raise ValueError("请选择要移动的会话")

            if keys and action in ("create", "move"):
                moving = dict.fromkeys(keys)
                db.executemany(
                    "DELETE FROM feature_sessions WHERE session_key = ?",
                    ((k,) for k in moving),
                )
                if target is not None:
                    self._add_members(db, target, moving)
            db.execute("UPDATE board_state SET revision = revision + 1 WHERE id = 1")
            return self._snapshot(db)
