"""Read CLI transcripts locally or via Docker stdin. Keep this module standalone."""

from __future__ import annotations

import json
import os
import re
import sys
from pathlib import Path


def roots(home: str) -> dict[str, Path]:
    base = Path(home).expanduser() if home else Path.home()
    codex, claude = base / ".codex", base / ".claude"
    if not home:
        codex = Path(os.environ.get("CODEX_HOME") or codex).expanduser()
        claude = Path(os.environ.get("CLAUDE_CONFIG_DIR") or claude).expanduser()
    return {"codex": codex / "sessions", "claude": claude / "projects"}


# Skip common, large tool/usage records before decoding JSON. Unfamiliar layouts
# still go through the parser, which owns the actual role and content checks.
ROLLOUT = re.compile(
    rb'^\{"timestamp":"[^"]+"(?:,"ordinal":\d+)?,"type":"([^"]+)","payload":\{"type":"([^"]+)"'
)


def records(path: Path):
    with path.open("rb") as stream:
        for line in stream:
            match = ROLLOUT.match(line)
            if match:
                kind, event = match.groups()
                if kind == b"response_item" and event != b"message":
                    continue
                if kind == b"event_msg":
                    if event == b"item_completed":
                        if b"UserMessage" not in line and b"AgentMessage" not in line:
                            continue
                    elif event not in (
                        b"user_message",
                        b"agent_message",
                    ):
                        continue
            if line.startswith(
                (
                    b'{"type":"api-request',
                    b'{"type":"data-flow-',
                    b'{"type":"file-history-',
                )
            ):
                continue
            try:
                row = json.loads(line)
            except (ValueError, UnicodeError):
                # A writer may still be appending the last JSONL record.
                continue
            if isinstance(row, dict):
                yield row


def message_text(content, user: bool) -> str:
    if isinstance(content, str):
        content = [{"type": "text", "text": content}]
    if not isinstance(content, list):
        return ""
    parts = []
    for block in content:
        if not isinstance(block, dict):
            continue
        kind = str(block.get("type", "")).lower()
        if kind in ("image", "input_image"):
            parts.append("[图片]")
            continue
        if kind not in ("text", "input_text", "output_text"):
            continue
        text = block.get("text")
        if not isinstance(text, str):
            continue
        text = text.strip()
        if user:
            if text.startswith(
                (
                    "# Context from my IDE setup:",
                    "# Files mentioned by the user",
                    "# Files pasted by the user",
                )
            ):
                text = re.split(r"(?m)^## My request(?: for Codex)?:\s*", text)[-1]
            if text.startswith(
                (
                    "# AGENTS.md instructions",
                    "<environment_context>",
                    "<permissions instructions>",
                    "<subagent_notification>",
                    "<external_codex_apps_",
                    "<system-reminder>",
                    "<task-notification>",
                    "<command-name>",
                    "<local-command-",
                    "<ide_opened_file>",
                    "<ide_selection>",
                    "<turn_aborted>",
                    "<skills_instructions>",
                )
            ):
                continue
        if text:
            parts.append(text)
    return "\n".join(parts)


def codex_events(payload: dict):
    kind = payload.get("type")
    if kind in ("user_message", "agent_message"):
        return (
            "user" if kind == "user_message" else "assistant",
            payload.get("message"),
        )
    if kind == "item_completed":
        item = payload.get("item")
        if isinstance(item, dict) and item.get("type") in (
            "UserMessage",
            "AgentMessage",
        ):
            return (
                "user" if item["type"] == "UserMessage" else "assistant",
                item.get("content"),
            )
    return None


def read_session(provider: str, path: Path) -> dict:
    """Collect metadata only. The first user line is a fallback for untitled sessions."""
    session_id = cwd = branch = model = title = ai_title = first = ""
    has_message = False
    for row in records(path):
        kind = row.get("type")
        if provider == "codex":
            payload = row.get("payload")
            if not isinstance(payload, dict):
                continue
            if kind == "session_meta":
                source = payload.get("source")
                if payload.get("thread_source") == "subagent" or (
                    isinstance(source, dict) and "subagent" in source
                ):
                    return {}
                session_id = payload.get("id") or payload.get("session_id")
                cwd = payload.get("cwd")
                branch = (payload.get("git") or {}).get("branch")
                continue
            if kind == "turn_context":
                model = payload.get("model") or model
                cwd = payload.get("cwd") or cwd
                continue
            if kind == "event_msg":
                event = codex_events(payload)
                if not event:
                    continue
                role, content = event
            elif kind == "response_item" and payload.get("type") == "message":
                role, content = payload.get("role"), payload.get("content")
            else:
                continue
        else:
            if row.get("isSidechain") or row.get("isMeta"):
                continue
            if kind == "custom-title":
                title = row.get("customTitle")
            if kind == "ai-title":
                ai_title = row.get("aiTitle")
            payload = row.get("message")
            if kind not in ("user", "assistant") or not isinstance(payload, dict):
                continue
            session_id = row.get("sessionId") or session_id
            cwd = row.get("cwd") or cwd
            branch = row.get("gitBranch") or branch
            if payload.get("model") and payload["model"] != "<synthetic>":
                model = payload["model"]
            role, content = kind, payload.get("content")
        if (
            first
            or role not in ("user", "assistant")
            or (role == "assistant" and has_message)
        ):
            continue
        text = message_text(content, role == "user")
        if text:
            has_message = True
            if role == "user":
                first = text.split("\n", 1)[0][:160]

    if not has_message:
        return {}
    if session_id and not isinstance(session_id, str):
        raise ValueError("Invalid session ID")
    return {
        "provider": provider,
        "id": session_id or path.stem,
        # A filename fallback is sufficient for grouping but not for IDE navigation.
        "nativeId": bool(session_id),
        "title": " ".join((title or ai_title or first or "未命名会话").split())[:160],
        "cwd": cwd if isinstance(cwd, str) else "",
        "branch": branch if isinstance(branch, str) else "",
        "model": model if isinstance(model, str) else "",
    }


def scan(home: str, known: dict[str, str]) -> dict:
    """Return changed summaries and a complete manifest, never full chats."""
    directories = roots(home)
    changes, stamps, titles, warnings = {}, {}, {}, []
    for provider, root in directories.items():
        if not root.is_dir():
            continue
        if provider == "codex":
            index = root.parent / "session_index.jsonl"
            if index.is_file():
                try:
                    for row in records(index):
                        if isinstance(row.get("id"), str) and isinstance(
                            row.get("thread_name"), str
                        ):
                            titles[row["id"]] = row["thread_name"][:160]
                except OSError:
                    warnings.append("Codex 会话标题索引无法读取")
        # Claude stores child agents under <session>/subagents/. The main
        # session already captures the user's interaction with the agent.
        paths = root.rglob("*.jsonl") if provider == "codex" else root.glob("*/*.jsonl")
        for path in paths:
            if path.is_symlink() or not path.is_file():
                continue
            key = f"{provider}/{path.relative_to(root).as_posix()}"
            try:
                info = path.stat()
                stamp = f"{info.st_mtime_ns}:{info.st_size}"
                if known.get(key) != stamp:
                    summary = read_session(provider, path)
                    if summary:
                        summary["updated"] = int(info.st_mtime * 1000)
                    changes[key] = summary
                stamps[key] = stamp
            except FileNotFoundError:
                continue
            except (OSError, TypeError, AttributeError, ValueError):
                warnings.append(f"无法解析 {path.name}")
    if not any(d.is_dir() for d in directories.values()):
        warnings.append("未找到 .codex/sessions 或 .claude/projects")
    return {
        "stamps": stamps,
        "changes": changes,
        "titles": titles,
        "warnings": warnings,
    }


if __name__ == "__main__":
    request = json.load(sys.stdin)
    print(json.dumps(scan(request["home"], request["known"]), ensure_ascii=True))
