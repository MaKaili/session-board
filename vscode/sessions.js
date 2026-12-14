"use strict";

const { execFile, spawn } = require("node:child_process");
const path = require("node:path");
const readline = require("node:readline");
const { promisify } = require("node:util");

async function findPython(configured) {
  // Some servers have an old /usr/bin/python3 alongside a current interpreter.
  const candidates = configured ? [configured] : ["python3.11", "python3", "python"];
  for (const exe of candidates) {
    try {
      await promisify(execFile)(exe, ["-I", "-c",
        "import sqlite3, sys; sys.exit(sys.version_info < (3, 9))"], { timeout: 5000 });
      return exe;
    } catch { /* Try the next system interpreter. */ }
  }
  throw new Error("找不到可用的 Python 3.9+，请在远程设置中指定 sessionBoard.pythonPath。");
}

// The worker processes requests in order and retains the reader's file cache.
// Each window gets a private pipe, with SQLite handling edits across windows.
class Backend {
  constructor(pythonPath, homes = {}) {
    this.pythonPath = pythonPath;
    this.homes = homes;
    this.pending = [];
  }

  async start() {
    const python = await findPython(this.pythonPath);
    if (this.closed) throw new Error("会话看板已关闭");
    const args = ["-I", "-B", path.join(__dirname, "board.pyz")];
    for (const [label, home] of Object.entries(this.homes)) {
      if (!label.trim() || label === "当前环境" || /[=\r\n\0]/.test(label) ||
          typeof home !== "string" || home.includes("\0") || !(path.isAbsolute(home) || home.startsWith("~/"))) {
        throw new Error("请检查 sessionBoard.homes。来源名需唯一且不能包含等号，目录需使用绝对路径或 ~/ 路径。");
      }
      args.push("--home=" + label + "=" + home);
    }
    const child = spawn(python, args, {
      stdio: ["pipe", "pipe", "ignore"], windowsHide: true,
    });
    this.child = child;
    const stop = () => {
      if (this.child !== child) return;
      this.child = undefined;
      this.starting = undefined;
      child.kill();
      for (const {reject} of this.pending.splice(0)) {
        reject(new Error("会话读取进程已退出。请检查 Python 和分组数据库，点击刷新重试。"));
      }
    };
    child.once("error", stop);
    child.once("close", stop);
    child.stdin.once("error", stop);
    const lines = readline.createInterface({input: child.stdout, crlfDelay: Infinity});
    lines.on("line", line => {
      if (this.child !== child) return;
      let reply;
      try { reply = JSON.parse(line); } catch { stop(); return; }
      const request = this.pending.shift();
      if (!request) return;
      if (reply.error) request.reject(new Error(reply.error));
      else request.resolve(reply.data);
    });
    return child;
  }

  async request(message) {
    if (this.closed) throw new Error("会话看板已关闭");
    this.starting ??= this.start().catch(error => {
      this.starting = undefined;
      throw error;
    });
    const child = await this.starting;
    if (!child.stdin.writable) throw new Error("会话读取进程不可用，请刷新重试。");
    return new Promise((resolve, reject) => {
      this.pending.push({resolve, reject});
      child.stdin.write(JSON.stringify(message) + "\n");
    });
  }

  dispose() {
    this.closed = true;
    this.child?.kill();
  }
}

function groupSessions({groups, sessions, inboxTotal}) {
  const folders = groups.map(({id, name, items = []}) => ({
    id, name, rows: [], items: items.map(item => ({...item, groupId: id})),
  }));
  const membership = new Map();
  groups.forEach(({keys}, index) => {
    for (const key of keys) membership.set(key, folders[index]);
  });
  const inbox = {id: "inbox", name: "未分组", rows: []};
  for (const row of sessions) (membership.get(row.key) ?? inbox).rows.push(row);
  inbox.total = inboxTotal ?? inbox.rows.length;
  // Order by latest visible activity, leaving unassigned sessions at the end.
  folders.sort((a, b) => (b.rows[0]?.updated ?? 0) - (a.rows[0]?.updated ?? 0));
  return [...folders, inbox];
}

function folderChildren(folder) {
  if (folder.items?.length) {
    return [...folder.items.filter(i => !i.done), ...folder.rows, ...folder.items.filter(i => i.done)];
  }
  if (folder.id !== "inbox" || folder.rows.length >= folder.total) return folder.rows;
  return [...folder.rows, {loadMore: true, offset: folder.rows.length, remaining: folder.total - folder.rows.length}];
}

const providerNames = {codex: "Codex", claude: "Claude Code"};

/** 找到当前环境中负责对话的扩展，供侧栏和分屏共用。 */
function providerExtension(vscode, provider) {
  if (!Object.hasOwn(providerNames, provider)) throw new Error("不支持此会话来源。");
  const extensionId = provider === "codex" ? "openai.chatgpt" : "anthropic.claude-code";
  const extension = vscode.extensions.getExtension(extensionId);
  if (!extension) {
    throw new Error("请在当前环境中安装并启用 " + providerNames[provider] + " 扩展。");
  }
  return extension;
}

/** 跳转前检查原生 ID，禁止把标题、备注或链接中的参数传给对话扩展。 */
function checkSession(session) {
  if (!session?.vscodeUri || typeof session.id !== "string" || !/^[A-Za-z0-9_-]+$/.test(session.id)) {
    throw new Error("这条记录缺少有效的原生会话 ID，仍可移动分组。");
  }
}

/** 按看板的单击操作打开原会话。 */
async function openSession(vscode, session) {
  checkSession(session);
  const {provider, id} = session;
  const extension = providerExtension(vscode, provider);
  if (provider === "codex") {
    // Codex's URI handler focuses its sidebar and queues the route until ready.
    // Its openSidebar command alone cannot select a conversation.
    const extensionId = "openai.chatgpt";
    const route = vscode.Uri.from({scheme: vscode.env.uriScheme, authority: extensionId, path: "/local/" + id});
    // On desktop, bind the callback to this window (including Remote SSH).
    // Web workbenches handle the original app URI directly in the current tab.
    const target = vscode.env.uiKind === vscode.UIKind.Desktop
      ? await vscode.env.asExternalUri(route) : route;
    if (target.scheme !== route.scheme || target.authority !== extensionId || target.path !== route.path) {
      throw new Error("当前窗口不支持跳转到 Codex 侧栏。");
    }
    // Supplying an editor column or options would bypass the URI handler.
    return vscode.commands.executeCommand("vscode.open", target);
  }

  // Claude handles tab reuse itself. Pass a single session ID, never a prompt.
  const contributions = extension.packageJSON.contributes;
  const command = ["claude-vscode.primaryEditor.open", "claude-vscode.editor.open"]
    .find(id => contributions?.commands?.some(c => c.command === id));
  if (!command) throw new Error("当前 Claude Code 版本未提供会话编辑器。");
  return vscode.commands.executeCommand(command, id);
}

module.exports = {Backend, groupSessions, folderChildren, openSession, providerNames, providerExtension, checkSession};
