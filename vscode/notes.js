"use strict";

// VS Code handles multiline editing, undo, dirty tabs and Save. The resource
// name is for display only. The query identifies the exact session or item.
const scheme = "session-board-note";
function noteTarget(data, key) {
  if (key.startsWith("item:")) {
    for (const group of data.groups) {
      const item = group.items?.find(i => i.id === key.slice(5));
      if (item) return {text: item.note, change: {action: "updateItem", id: group.id, itemId: item.id}};
    }
  } else if (/^(codex|claude):.+/.test(key)) {
    return {text: data.annotations?.[key]?.note ?? "", change: {action: "annotate", keys: [key]}};
  }
}

function registerNotes(vscode, context, getData, edit) {
  const {workspace, window, FileSystemError, FileType, FileChangeType} = vscode;
  const changes = new vscode.EventEmitter();
  const files = new Map();
  const keyOf = uri => Buffer.from(uri.query, "base64url").toString();
  const missing = () => { throw FileSystemError.FileNotFound("找不到这条备注，事项可能已被删除。"); };
  const unsupported = () => { throw FileSystemError.NoPermissions("请在会话看板中管理备注。"); };

  async function lookup(uri) {
    const data = await getData();
    const key = keyOf(uri);
    const target = noteTarget(data, key);
    if (!target) missing();
    return {...target, revision: data.revision, key};
  }

  const provider = {
    onDidChangeFile: changes.event,
    watch: () => new vscode.Disposable(() => {}),
    async stat(uri) {
      if (uri.path.split("/").length < 3) return {type: FileType.Directory, size: 0, ctime: 0, mtime: 0};
      const {text} = await lookup(uri);
      return {type: FileType.File, size: Buffer.byteLength(text), ctime: 0, mtime: files.get(uri.toString())?.mtime ?? 0};
    },
    async readFile(uri) {
      const {text, key} = await lookup(uri);
      const file = files.get(uri.toString());
      // An external read (e.g. a diff) must not reset a dirty editor's base.
      if (!file || !workspace.textDocuments.some(d => d.uri.toString() === uri.toString() && d.isDirty)) {
        files.set(uri.toString(), {key, uri, base: text, mtime: file?.mtime ?? Date.now()});
      }
      return Buffer.from(text);
    },
    async writeFile(uri, content) {
      const file = files.get(uri.toString());
      if (!file) unsupported();
      const {text, change, revision} = await lookup(uri);
      const note = Buffer.from(content).toString("utf8");
      if (note === text) {
        file.base = text;
        return;
      }
      if (file.base !== text) {
        throw FileSystemError.NoPermissions("这条备注已在其他窗口修改。请先复制当前内容，再还原文件并合并修改。");
      }
      file.saving = true;
      try {
        await edit(revision, {...change, note});
        file.base = note;
        file.mtime = Date.now();
      } finally {
        file.saving = false;
      }
    },
    readDirectory: () => [],
    createDirectory: unsupported, rename: unsupported, delete: unsupported,
  };

  context.subscriptions.push(changes,
    workspace.registerFileSystemProvider(scheme, provider, {isCaseSensitive: true}),
    workspace.onDidCloseTextDocument(doc => {
      if (doc.uri.scheme === scheme) files.delete(doc.uri.toString());
    }));

  return {
    async open(key, label) {
      const query = Buffer.from(key).toString("base64url");
      const prefix = key.startsWith("item:") ? "/文字事项/" : "/会话/";
      const current = workspace.textDocuments.find(d => d.uri.scheme === scheme && d.uri.query === query);
      const title = [...label.replace(/[\\/:*?"<>|\x00-\x1f]/g, " ")].slice(0, 44).join("");
      const uri = vscode.Uri.from({scheme, path: prefix + title + " · 备注.md", query});
      const doc = current ?? await workspace.openTextDocument(uri);
      await window.showTextDocument(doc, {preview: false});
    },
    update(data) {
      const events = [];
      for (const file of files.values()) {
        if (file.saving) continue;
        const target = noteTarget(data, file.key);
        if (target?.text === file.base) continue;
        file.mtime = Date.now();
        events.push({uri: file.uri, type: target ? FileChangeType.Changed : FileChangeType.Deleted});
      }
      if (events.length) changes.fire(events);
    },
  };
}

module.exports = {registerNotes, noteTarget};
