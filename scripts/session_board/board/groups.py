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
        return {"revision": revision, "groups": list(groups.values())}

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
            if action == "create":
                target = uuid4().hex
            elif not (action == "move" and target is None) and (
                not isinstance(target, str)
                or not db.execute(
                    "SELECT 1 FROM features WHERE id = ?", (target,)
                ).fetchone()
            ):
                raise ValueError("找不到该功能")

            if action in ("create", "rename"):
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
