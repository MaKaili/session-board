"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");
const {setTimeout: delay} = require("node:timers/promises");

const noMatch = "无法确认本窗口的新 Codex 会话，已停止自动归组。可在看板中手动移动会话。";
const prefix = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d+ \[info\] \[extension-app-server-manager\] (Conversation created|thread_stream_view_activity_changed) (.+)$/;
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

// newChat opens an empty composer and returns no ID. Codex logs creation
// and activation to the extension host of this window when the user sends.
// Match both events, never a timestamp or the newest file in a shared home.
class ChatEvents {
  constructor(previous) {
    this.previous = previous;
  }

  read(lines) {
    for (const line of lines.split(/\r?\n/)) {
      const match = prefix.exec(line);
      if (!match) continue;
      const fields = Object.fromEntries(match[2].split(" ").map(pair => pair.split("=")));
      const id = fields.conversationId;
      if (match[1] === "Conversation created") {
        if (!uuid.test(id) || fields.threadId !== id || fields.vmEvent !== "thread_created" ||
            fields.threadStartKind !== "default" || this.previous.has(id) || this.created) {
          throw new Error(noMatch);
        }
        this.created = id;
      } else if (fields.active === "true") {
        if (this.previous.has(id)) throw new Error("已切换到原有会话，已取消自动归组。");
        if (this.active && this.active !== id) throw new Error(noMatch);
        this.active = id;
      }
    }
    if (this.created && this.active === this.created) return this.created;
    if (this.created || this.active) {
      this.firstEvent ??= Date.now();
      if (Date.now() - this.firstEvent > 5000) throw new Error(noMatch);
    }
  }
}

// Consume only complete new lines. A missing log at activation is normal.
// Stop on rotation or excessive output instead of replaying older records.
async function readEvents(file, cursor) {
  const handle = await fs.open(file, "r").catch(error => {
    if (error.code !== "ENOENT" || cursor.ino !== undefined) throw new Error(noMatch);
  });
  if (!handle) return "";
  try {
    const {size, ino} = await handle.stat();
    cursor.ino ??= ino;
    const length = size - cursor.offset;
    if (ino !== cursor.ino || length < 0 || length > 1024 * 1024) throw new Error(noMatch);
    if (!length) return "";
    const buffer = Buffer.alloc(length);
    const {bytesRead} = await handle.read(buffer, 0, length, cursor.offset);
    const end = buffer.subarray(0, bytesRead).lastIndexOf(10) + 1;
    cursor.offset += end;
    return buffer.toString("utf8", 0, end);
  } finally {
    await handle.close();
  }
}

async function createCodexChat(vscode, logDir, previous, signal) {
  const extension = vscode.extensions.getExtension("openai.chatgpt");
  if (!extension) throw new Error("请在当前环境中安装并启用 Codex 扩展。");
  await extension.activate();
  const file = path.join(logDir, "..", "openai.chatgpt", "Codex.log");
  const initial = await fs.stat(file).catch(error => {
    if (error.code !== "ENOENT") throw new Error(noMatch);
  });
  const cursor = {ino: initial?.ino, offset: initial?.size ?? 0};
  const events = new ChatEvents(previous);
  signal.throwIfAborted();
  await vscode.commands.executeCommand("chatgpt.newChat");
  const start = Date.now();
  while (Date.now() - start < 10 * 60 * 1000) {
    await delay(750, undefined, {signal});
    const id = events.read(await readEvents(file, cursor));
    if (id) return id;
    if (cursor.ino === undefined && Date.now() - start > 15000) throw new Error(noMatch);
  }
  throw new Error("等待新会话已超过 10 分钟，已取消自动归组。");
}

module.exports = {createCodexChat, ChatEvents};
