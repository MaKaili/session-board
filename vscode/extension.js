"use strict";

const vscode = require("vscode");
const {setTimeout: delay} = require("node:timers/promises");
const { Backend, groupSessions, folderChildren, openSession, providerNames } = require("./sessions");
const {createCodexChat} = require("./new-chat");
const {chooseSplit, openSplit, hasNewCodexPanel, releaseEmptyChatGroup} = require("./split");
const {registerNotes} = require("./notes");
const { window, commands, workspace } = vscode;
const project = row => row.cwd.split(/[\\/]/).filter(Boolean).pop() || "";
const clean = text => text.replace(/[\r\n\t]/g, " ");
const preview = note => note?.trim().split(/\r?\n/, 1)[0].slice(0, 80);
const localName = ["dev-container", "attached-container"].includes(vscode.env.remoteName)
  ? "当前容器" : "宿主机";
const sourceNames = row => row.sources.map(name => name === "当前环境" ? localName : name).join(" / ");

// Quick Pick drops ThemeIcon colors. Use the same small SVGs in both views.
function sessionIcons(sources) {
  const icons = new Map();
  for (const {name, colors} of sources) {
    const providers = {};
    for (const provider of Object.keys(providerNames)) {
      const icon = theme => {
        const color = colors[theme];
        const glyph = provider === "codex"
          ? `<rect x=".5" y="1.5" width="15" height="13" rx="2.5" fill="${color}"/>
             <path d="m4 5.5 2.6 2.4L4 10.4M8.5 10.5H12" fill="none" stroke="${theme === "dark" ? "#142131" : "#fff"}" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>`
          : `<path fill="${color}" d="M6.5 1c.9 4.9 1.8 6.2 6.3 7.4-4.5 1.1-5.4 2.4-6.3 7.3C5.5 10.8 4.6 9.5.1 8.4 4.6 7.2 5.5 5.9 6.5 1ZM13 0q.5 2.6 3 3.2-2.5.5-3 3.2-.6-2.7-3-3.2Q12.4 2.6 13 0Z"/>`;
        const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16">${glyph}</svg>`;
        return vscode.Uri.parse("data:image/svg+xml;base64," + Buffer.from(svg).toString("base64"));
      };
      providers[provider] = {dark: icon("dark"), light: icon("light")};
    }
    icons.set(name, providers);
  }
  return icons;
}

function treeItem(node, icons, annotations = {}) {
  const state = vscode.TreeItemCollapsibleState;
  if (node.loadMore) {
    const item = new vscode.TreeItem("加载更多", state.None);
    item.id = "more:" + node.offset;
    item.iconPath = new vscode.ThemeIcon("chevron-down");
    item.description = "剩余 " + node.remaining + " 条";
    item.command = {command: "sessionBoard.loadMore", title: "加载更多", arguments: [node.offset]};
    return item;
  }
  if (node.rows) {
    const inbox = node.id === "inbox";
    const count = node.items?.length || 0;
    const item = new vscode.TreeItem(clean(node.name), node.rows.length || count ? state.Expanded : state.Collapsed);
    item.id = "group:" + node.id;
    item.contextValue = inbox ? "inbox" : "feature";
    item.iconPath = new vscode.ThemeIcon(inbox ? "inbox" : "folder");
    item.description = inbox && node.rows.length < node.total
      ? node.rows.length + " / " + node.total : String(node.rows.length);
    if (count) {
      item.description += " 会话 · " + node.items.filter(i => i.done).length + "/" + count + " 事项";
    }
    return item;
  }
  if (node.groupId) {
    const item = new vscode.TreeItem(node.title, state.None);
    item.id = "item:" + node.id;
    item.contextValue = "item";
    item.checkboxState = node.done ? vscode.TreeItemCheckboxState.Checked : vscode.TreeItemCheckboxState.Unchecked;
    item.description = [node.done && "已完成", preview(node.note)].filter(Boolean).join(" · ");
    item.tooltip = [node.title, node.note, "单击编辑备注"].filter(Boolean).join("\n\n");
    item.command = {command: "sessionBoard.note", title: "编辑备注", arguments: [node]};
    return item;
  }

  const provider = providerNames[node.provider];
  const {description, note} = annotations[node.key] ?? {};
  const item = new vscode.TreeItem(clean(description || node.title), state.None);
  item.id = "session:" + node.key;
  item.contextValue = "session";
  item.iconPath = icons.get(node.sources[0])[node.provider];
  item.description = [preview(note), sourceNames(node), provider, project(node)].filter(Boolean).join(" · ");
  item.tooltip = [description, note && note + "\n", node.title, sourceNames(node), [provider, node.model].filter(Boolean).join(" · "), node.cwd,
    node.branch, new Date(node.updated).toLocaleString(), !node.vscodeUri && "缺少原生会话 ID"]
    .filter(Boolean).join("\n");
  if (node.vscodeUri) {
    item.command = {command: "sessionBoard.open", title: "打开会话", arguments: [node.key]};
  }
  return item;
}

/** 注册会话树、编辑操作和独立对话分屏。 */
function activate(context) {
  const makeBackend = () => {
    const config = workspace.getConfiguration("sessionBoard");
    return new Backend(config.get("pythonPath"), config.get("homes", {}));
  };
  let backend = makeBackend();
  const changes = new vscode.EventEmitter();
  const status = window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  status.command = "sessionBoard.cancelNewChat";
  status.tooltip = "在 Codex 侧栏发送首条消息后自动归组。点击此处取消归组，保留草稿。";
  let pending, revealKey;
  let data, folders = [], icons, loading, disposed = false;
  const notes = registerNotes(vscode, context, async () => {
    if (!data) await refresh();
    if (!data) throw new Error(view.message);
    return data;
  }, edit);
  const view = window.createTreeView("sessionBoard.sessions", {
    treeDataProvider: {
      onDidChangeTreeData: changes.event,
      getTreeItem: node => treeItem(node, icons, data.annotations),
      getChildren: node => node ? folderChildren(node) : folders,
      getParent: node => node.rows ? undefined : folders.find(f => f.id === node.groupId || f.rows.includes(node)),
    },
    showCollapseAll: true,
    canSelectMany: true,
    manageCheckboxStateManually: true,
  });

  function revealNewChat() {
    // reveal() can reopen a hidden sidebar. Leave the composer in front.
    if (!view.visible || !revealKey) return;
    const row = data.sessions.find(s => s.key === revealKey);
    revealKey = undefined;
    if (row) view.reveal(row, {focus: false, select: true}).then(undefined, () => {});
  }

  function cancelNewChat() {
    if (!pending) return;
    pending.controller.abort();
    pending = undefined;
    status.hide();
    commands.executeCommand("setContext", "sessionBoard.waitingForChat", false);
  }

  function showTarget(group) {
    status.text = "$(close) 自动归组 · " + clean(group.name).replaceAll("$(", "\\$(");
    status.show();
  }

  function render(next) {
    const warnings = next.sources.flatMap(source => source.warnings.map(w => source.name + " · " + w));
    view.message = warnings.join("\n") || (!next.sessions.length && !next.groups.length ? "当前环境还没有会话。" : undefined);
    if (data && JSON.stringify(next) === JSON.stringify(data)) return;
    data = next;
    notes.update(data);
    icons = sessionIcons(data.sources);
    folders = groupSessions(data);
    if (pending) {
      const group = data.groups.find(g => g.id === pending.groupId);
      if (group) showTarget(group);
      else cancelNewChat();
    }
    changes.fire(undefined);
  }

  function refresh() {
    if (loading || disposed) return loading;
    if (!data) view.message = "正在读取会话…";
    const current = backend;
    loading = current.request({action: "snapshot"}).then(next => {
      if (!disposed && current === backend && (!data || next.revision >= data.revision)) render(next);
    }).catch(error => {
      if (!disposed && current === backend) view.message = error.message;
    }).finally(() => {
      if (current === backend) loading = undefined;
    });
    return loading;
  }

  async function edit(revision, action) {
    try {
      const result = await backend.request({...action, revision});
      if (!disposed && result.revision >= data.revision) render(result);
    } catch (error) {
      await refresh();
      throw error;
    }
  }

  // Capture the revision before a dialog, so a concurrent edit cannot be overwritten.
  async function nameGroup(revision, group, keys = []) {
    const name = await window.showInputBox({
      title: group ? "重命名功能" : "新建功能", value: group?.name,
      prompt: "输入功能名称",
      validateInput(value) {
        if (!value.trim() || [...value.trim()].length > 60) return "请输入 1 到 60 个字符";
        if (data.groups.some(g => g.name === value.trim() && g.id !== group?.id)) return "已有同名功能";
      },
    });
    if (name) await edit(revision, {action: group ? "rename" : "create", id: group?.id, name, keys});
  }

  const opening = new Set();
  async function open(row) {
    if (!row) throw new Error("会话已变化，请刷新重试。");
    if (row.provider === "codex") cancelNewChat();
    const key = row.key;
    if (opening.has(key)) return;
    opening.add(key);
    try {
      await openSession(vscode, row);
    } catch (error) {
      const copy = "复制原版链接";
      const choice = await window.showWarningMessage("无法打开会话。" + error.message, copy);
      if (choice === copy && row.vscodeUri) await vscode.env.clipboard.writeText(row.vscodeUri);
    } finally { opening.delete(key); }
  }

  /** Codex 日志只标记窗口，同时有新建页时无法确定是哪一格发送的首条消息。 */
  function stopAmbiguousGrouping() {
    if (!pending || !hasNewCodexPanel(window.tabGroups)) return;
    cancelNewChat();
    window.showInformationMessage("已打开 Codex 新建页，侧栏自动归组已取消。草稿仍在，发送后可在看板手动归组。");
  }

  /** 从功能分组新建侧栏对话，只有能确认归属时才自动移动。 */
  async function newChat(group) {
    const target = data.groups.find(g => g.id === group?.id);
    if (!target) throw new Error("请从功能分组新建会话。");
    cancelNewChat();
    if (hasNewCodexPanel(window.tabGroups)) {
      await commands.executeCommand("chatgpt.newChat");
      window.showInformationMessage("另有 Codex 新建页，无法确定哪一格会先发送。请在发送后手动归组。");
      return;
    }
    const controller = new AbortController();
    const {signal} = controller;
    pending = {groupId: target.id, controller};
    showTarget(target);
    commands.executeCommand("setContext", "sessionBoard.waitingForChat", true);
    const localIds = () => backend.request({action: "localCodexIds"});
    try {
      const previous = new Set(await localIds());
      signal.throwIfAborted();
      const id = await createCodexChat(vscode, context.logUri.fsPath, previous, signal);
      const key = "codex:" + id;
      // The creation event can precede the first persisted message. Only
      // refresh the board once an exact ID is known, even if the tree is hidden.
      for (let attempt = 0; attempt < 10; attempt++) {
        await delay(attempt ? 2000 : 500, undefined, {signal});
        await refresh();
        signal.throwIfAborted();
        if (!(await localIds()).includes(id)) continue;
        signal.throwIfAborted();
        if (data.groups.some(g => g.keys.includes(key))) return;
        await edit(data.revision, {action: "move", id: target.id, keys: [key]});
        if (!disposed) {
          revealKey = key;
          revealNewChat();
          const name = data.groups.find(g => g.id === target.id)?.name ?? target.name;
          window.setStatusBarMessage("$(check) 新会话已加入「" + clean(name) + "」", 4000);
        }
        return;
      }
      throw new Error("未读到新会话的首条消息，请刷新看板后手动归组。");
    } catch (error) {
      if (!signal.aborted) window.showWarningMessage(error.message);
    } finally {
      if (pending?.controller === controller) cancelNewChat();
    }
  }

  function register(name, run) {
    context.subscriptions.push(commands.registerCommand("sessionBoard." + name, async (...args) => {
      try {
        if (!data) await refresh();
        if (!data) throw new Error(view.message);
        await run(...args);
      } catch (error) {
        if (!disposed) window.showErrorMessage(error.message);
      }
    }));
  }

  function openNote(row) {
    if (row.groupId) return notes.open("item:" + row.id, row.title);
    return notes.open(row.key, data.annotations?.[row.key]?.description || row.title);
  }

  async function editLabel(groupId, row) {
    const revision = data.revision;
    const current = groupId ? row?.title : data.annotations?.[row.key]?.description;
    const value = await window.showInputBox({
      title: groupId ? (row ? "编辑事项" : "添加文字事项") : "编辑子功能描述",
      value: current ?? "",
      prompt: groupId ? "输入事项，保存后可单击它补充备注" : "显示在会话行，清空可恢复原始标题",
      placeHolder: groupId ? "例如，已交给小陈做回归测试，周五确认" : "例如，补齐检索结果的权限过滤",
      validateInput: text => {
        if (groupId && !text.trim()) return "请输入事项";
        if ([...text.trim()].length > 160 || /[\r\n]/.test(text)) return "请输入不超过 160 个字符的单行文字";
      },
    });
    if (value === undefined || value.trim() === (current ?? "")) return;
    if (!groupId) return edit(revision, {action: "annotate", keys: [row.key], description: value});
    if (row) return edit(revision, {action: "updateItem", id: groupId, itemId: row.id, title: value});
    const previous = new Set(folders.find(f => f.id === groupId)?.items.map(i => i.id));
    await edit(revision, {action: "addItem", id: groupId, title: value});
    const added = folders.find(f => f.id === groupId)?.items.find(i => !previous.has(i.id));
    if (added && view.visible) await view.reveal(added, {focus: false, select: true});
  }

  register("describe", row => editLabel(null, row));
  register("note", openNote);
  register("addItem", group => editLabel(group.id));
  register("editItem", row => editLabel(row.groupId, row));
  register("deleteItem", async row => {
    const revision = data.revision;
    const choice = await window.showWarningMessage(
      "删除事项「" + row.title + "」及其备注？", {modal: true}, "删除事项");
    if (choice === "删除事项") await edit(revision, {action: "deleteItem", id: row.groupId, itemId: row.id});
  });

  register("open", key => open(data.sessions.find(s => s.key === key)));
  let paging = false;
  register("loadMore", async offset => {
    if (paging) return;
    paging = true;
    const current = backend;
    try {
      const page = await current.request({action: "loadMore", offset});
      if (disposed || backend !== current) return;
      if (!page.append) return render(page);
      const inbox = folders.find(f => f.id === "inbox");
      if (inbox.rows.length !== offset) return refresh();
      data.sessions.push(...page.append);
      inbox.rows.push(...page.append);
      changes.fire(inbox);
    } finally {
      paging = false;
    }
  });
  /** 搜索共用完整索引，分屏只列出当前环境可打开的对话。 */
  async function sessionChoices(split) {
    const all = await backend.request({action: "search"});
    const groupNames = new Map(all.groups.flatMap(g => g.keys.map(key => [key, g.name])));
    const items = all.sessions.filter(s => s.vscodeUri && (!split || s.sources.includes("当前环境"))).map(row => {
      const {description, note} = all.annotations?.[row.key] ?? {};
      return {
        label: clean(description || row.title), row,
        iconPath: icons.get(row.sources[0])[row.provider],
        description: [sourceNames(row), providerNames[row.provider], groupNames.get(row.key) ?? "未分组", project(row)].filter(Boolean).join(" · "),
        detail: clean([note, description && row.title, row.cwd, row.branch, row.model, row.id].filter(Boolean).join(" · ")),
      };
    });
    if (split) return items;
    for (const group of all.groups) {
      for (const item of group.items ?? []) items.push({
        label: item.title, row: {...item, groupId: group.id},
        iconPath: new vscode.ThemeIcon(item.done ? "pass" : "checklist"),
        description: (item.done ? "已完成" : "事项") + " · " + group.name,
        detail: clean(item.note),
      });
    }
    return items;
  }

  register("search", async () => {
    const pick = await window.showQuickPick(await sessionChoices(false), {
      placeHolder: "搜索会话、子功能、备注、事项、来源、项目、分支或 ID", matchOnDescription: true, matchOnDetail: true,
    });
    if (pick) await (pick.row.groupId ? openNote(pick.row) : open(pick.row));
  });
  /** 跨分页多选历史对话，不把文字事项和远端挂载记录交给聊天扩展。 */
  async function pickSessions() {
    const items = await sessionChoices(true);
    if (!items.length) throw new Error("当前环境还没有可分屏的历史会话，可从分屏菜单新建。");
    const picked = await window.showQuickPick(items, {
      title: "分屏打开已有会话", placeHolder: "勾选 1 至 4 条会话，按 Enter 打开",
      canPickMany: true, matchOnDescription: true, matchOnDetail: true,
    });
    return picked?.map(item => item.row);
  }

  let splitting = false;
  /** 一次只调整一组分栏，防止连续点击时两个布局争用当前焦点。 */
  async function split(request) {
    if (!request || splitting) return;
    splitting = true;
    try {
      await openSplit(vscode, request);
    } finally {
      splitting = false;
    }
  }

  register("split", async () => split(await chooseSplit(vscode, pickSessions)));
  register("splitSelected", (row, selected) => {
    const rows = selected?.some(s => s.key === row.key) ? selected : [row];
    return split({sessions: rows.filter(s => s.key)});
  });
  register("splitBelow", row => split({sessions: [row], below: true}));
  register("create", () => nameGroup(data.revision));
  register("newChat", newChat);
  register("rename", group => nameGroup(data.revision, group));
  register("delete", async group => {
    const revision = data.revision;
    const count = data.groups.find(g => g.id === group.id)?.items?.length;
    const choice = await window.showWarningMessage(
      "删除功能「" + group.name + "」？" + (count ? count + " 条事项及其备注将一并删除。" : "") +
        "会话将移到未分组，子功能描述和会话备注会保留。",
      {modal: true}, "删除功能");
    if (choice === "删除功能") await edit(revision, {action: "delete", id: group.id, deleteItems: !!count});
  });
  register("move", async (row, selected) => {
    const revision = data.revision;
    const keys = (selected?.some(s => s.key === row.key) ? selected : [row]).map(s => s.key).filter(Boolean);
    const options = [
      {label: "$(new-folder) 新建功能并移入…", create: true},
      {label: "$(inbox) 未分组", id: null},
      ...data.groups.map(g => ({label: "$(folder) " + clean(g.name), id: g.id})),
    ];
    const pick = await window.showQuickPick(options, {placeHolder: "将 " + keys.length + " 条会话移动到…"});
    if (pick?.create) await nameGroup(revision, undefined, keys);
    else if (pick) await edit(revision, {action: "move", id: pick.id, keys});
  });
  register("copy", row => vscode.env.clipboard.writeText(row.id));

  const timer = setInterval(() => { if (view.visible) refresh(); }, 10000);
  context.subscriptions.push(
    commands.registerCommand("sessionBoard.refresh", refresh),
    commands.registerCommand("sessionBoard.cancelNewChat", cancelNewChat),
    window.tabGroups.onDidChangeTabs(stopAmbiguousGrouping),
    window.tabGroups.onDidChangeTabs(event => releaseEmptyChatGroup(vscode, event)),
    view.onDidChangeCheckboxState(async event => {
      try {
        for (const [row, state] of event.items) {
          if (!row.groupId) continue;
          await edit(data.revision, {action: "updateItem", id: row.groupId, itemId: row.id,
            done: state === vscode.TreeItemCheckboxState.Checked});
        }
      } catch (error) {
        changes.fire(undefined);
        window.showErrorMessage(error.message);
      }
    }),
    view.onDidChangeVisibility(() => {
      if (view.visible) {
        revealNewChat();
        refresh();
      }
    }),
    workspace.onDidChangeConfiguration(event => {
      if (!event.affectsConfiguration("sessionBoard.pythonPath") && !event.affectsConfiguration("sessionBoard.homes")) return;
      cancelNewChat();
      backend.dispose();
      backend = makeBackend();
      loading = undefined;
      refresh();
    }),
    {dispose() { disposed = true; cancelNewChat(); clearInterval(timer); backend.dispose(); }},
    changes, view, status
  );
  if (view.visible) refresh();
}

module.exports = {activate};
