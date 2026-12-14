"use strict";

const {randomUUID} = require("node:crypto");
const {focusedLayout, needsResize} = require("./layout");
const {checkSession, providerExtension, providerNames} = require("./sessions");

const codexEditor = "chatgpt.conversationEditor";
const newCodexPath = "/extension/panel/new";
const claudeCommand = "claude-vscode.editor.open";
const autoLockedChats = new WeakMap();
const layoutChanged = "分栏位置已变化，请重试。";

/** VS Code 会保留最后一个空栏及其锁。仅在对应对话关闭时还原看板锁过的空栏。 */
function releaseEmptyChatGroup(vscode, {closed}) {
  if (!closed.length) return;
  const groups = vscode.window.tabGroups;
  const group = groups.activeTabGroup;
  if (groups.all.length !== 1 || group.tabs.length || !closed.includes(autoLockedChats.get(group))) return;
  autoLockedChats.delete(group);
  return vscode.commands.executeCommand("workbench.action.unlockEditorGroup");
}

/** 新建页发出首条消息后资源地址仍可能不变，直到关闭该页都无法可靠区分消息来源。 */
function hasNewCodexPanel(groups) {
  return groups.all.some(group => group.tabs.some(({input}) =>
    input?.viewType === codexEditor && input.uri?.path === newCodexPath));
}

/** 在一个菜单里选择已有对话，或按指定布局新建一组空白对话。 */
async function chooseSplit(vscode, pickSessions) {
  const choices = [{label: "$(history) 选择已有会话…", description: "可混选 Codex 和 Claude Code"}];
  for (const [provider, name] of Object.entries(providerNames)) {
    choices.push(
      {label: "新建 " + name, kind: vscode.QuickPickItemKind.Separator},
      {label: "$(split-horizontal) 左右两格", provider, count: 2},
      {label: "$(split-vertical) 上下两格", provider, count: 2, below: true},
      {label: "$(layout-sidebar-left) 左一右二", provider, count: 3},
      {label: "$(layout) 四宫格", provider, count: 4},
      {label: "$(arrow-right) 在右侧加一格", description: "把当前格左右平分", provider, count: 1},
      {label: "$(arrow-down) 在下方加一格", description: "把当前格上下平分", provider, count: 1, below: true},
    );
  }
  const pick = await vscode.window.showQuickPick(choices, {title: "分屏对话", placeHolder: "选择已有会话，或新建独立对话"});
  if (!pick) return;
  if (!pick.provider) {
    const sessions = await pickSessions();
    if (sessions?.length) return {sessions};
    return;
  }
  return {provider: pick.provider, count: pick.count, below: pick.below};
}

/** 只接受当前环境可以接续的会话，同一工具的同一会话在一次操作中只开一次。 */
function chatTargets({sessions, provider, count}) {
  let targets;
  if (sessions) {
    const unique = new Map();
    for (const row of sessions) {
      checkSession(row);
      if (!row.sources.includes("当前环境")) throw new Error("挂载目录仅供读取，请在会话所在的环境中分屏。");
      unique.set(row.provider + ":" + row.id, {provider: row.provider, id: row.id});
    }
    targets = [...unique.values()];
  } else {
    targets = Array.from({length: count}, () => ({provider}));
  }
  if (!targets.length || targets.length > 4) throw new Error("一次请选择 1 到 4 条会话，还可继续向右或向下分屏。");
  return targets;
}

/** 创建分栏前检查全部扩展，避免缺少某个工具时只打开一半。 */
async function prepareEditors(vscode, targets) {
  for (const provider of new Set(targets.map(t => t.provider))) {
    const extension = providerExtension(vscode, provider);
    const contributions = extension.packageJSON.contributes;
    if (provider === "codex" && !contributions?.customEditors?.some(e => e.viewType === codexEditor)) {
      throw new Error("当前 Codex 版本未提供会话编辑器，请更新扩展后重试。");
    }
    if (provider === "claude" && !contributions?.commands?.some(c => c.command === claudeCommand)) {
      throw new Error("当前 Claude Code 版本未提供分屏命令，请更新扩展后重试。");
    }
    await extension.activate();
  }
}

/** 仅拆分当前编辑区，保留周围分栏、已打开的文件和未保存的编辑。 */
async function splitGroups(vscode, count, below, created) {
  const groups = vscode.window.tabGroups;
  const first = groups.activeTabGroup;

  /** 用分栏对象跟踪位置，插入新分栏后 VS Code 会重新编号。 */
  async function add(down) {
    const before = groups.all;
    const source = groups.activeTabGroup;
    const column = source.viewColumn;
    const planned = before.length > 1 && focusedLayout(
      await vscode.commands.executeCommand("vscode.getEditorLayout"), before.length, column, !!down);
    if (source !== groups.activeTabGroup || source.viewColumn !== column || groups.all.length !== before.length) {
      throw new Error(layoutChanged);
    }

    // 先让 VS Code 在焦点旁插入新栏，保留右侧和下方已有的标签页及锁定状态。
    await vscode.commands.executeCommand(down ? "workbench.action.newGroupBelow" : "workbench.action.newGroupRight");
    const next = groups.activeTabGroup;
    if (before.includes(next) || next.tabs.length) throw new Error("未能创建空白分栏，请检查编辑区布局。");
    created.push(next);
    if (planned) {
      const actual = await vscode.commands.executeCommand("vscode.getEditorLayout");
      if (groups.all.length !== before.length + 1 || groups.activeTabGroup !== next ||
          source.viewColumn !== column || next.viewColumn !== column + 1 || next.tabs.length) {
        throw new Error(layoutChanged);
      }
      if (needsResize(planned, actual)) await vscode.commands.executeCommand("vscode.setEditorLayout", planned);
    }
    return next;
  }

  if (count === 1) return [first.tabs.length ? await add(below) : first];
  const right = await add(below);
  if (count === 2) return [first, right];
  const bottomRight = await add(true);
  if (count === 3) return [first, right, bottomRight];
  await vscode.commands.executeCommand("workbench.action.focusLeftGroup");
  if (groups.activeTabGroup !== first) throw new Error(layoutChanged);
  const bottomLeft = await add(true);
  return [first, right, bottomLeft, bottomRight];
}

/** Claude 的标签页和所在分栏分两次激活，锁定前要等到焦点切换完成。 */
function waitForClaude(groups, group) {
  const opened = () => groups.all.includes(group) && group.activeTab?.input?.viewType?.endsWith("claudeVSCodePanel");
  const ready = () => groups.activeTabGroup === group && opened();
  if (ready()) return;
  return new Promise((resolve, reject) => {
    const check = () => { if (ready()) finish(); };
    const tabs = groups.onDidChangeTabs(check);
    const panes = groups.onDidChangeTabGroups(check);
    const timer = setTimeout(finish, 3000);
    /** 若用户已切到其他栏，保留已打开的对话，不强行夺回焦点。 */
    function finish() {
      clearTimeout(timer);
      tabs.dispose();
      panes.dispose();
      if (opened()) resolve();
      else reject(new Error("Claude Code 未在目标分栏打开。若会话已在侧栏或其他标签页中打开，请先关闭原会话再试。"));
    }
  });
}

/** 直接交给原生对话编辑器，输入、发送、暂停和历史都由各自的扩展管理。 */
async function openEditor(vscode, group, {provider, id}) {
  const groups = vscode.window.tabGroups;
  if (!groups.all.includes(group)) throw new Error("分栏已关闭，请重新选择会话。");
  const wasEmpty = group.tabs.length === 0;
  if (provider === "codex") {
    // 新建页没有会话 ID。不同的资源地址可防止 VS Code 合并尚未发送的草稿。
    const uri = vscode.Uri.from({
      scheme: "openai-codex", authority: "route",
      path: id ? "/local/" + id : newCodexPath,
      query: id ? "" : "sessionBoard=" + randomUUID(),
    });
    await vscode.commands.executeCommand("vscode.openWith", uri, codexEditor, {
      viewColumn: group.viewColumn, preview: false, preserveFocus: false,
    });
    const input = group.activeTab?.input;
    if (input?.viewType !== codexEditor || input.uri?.toString() !== uri.toString()) return;
  } else {
    // 第二个参数是首条消息，必须留空。第三个指定分栏，第五个要求完整编辑器。
    await vscode.commands.executeCommand(claudeCommand, id, undefined, group.viewColumn, undefined, true);
    await waitForClaude(groups, group);
  }

  // 锁定命令只作用于当前栏。仅在空栏首次打开独立对话时执行，尊重之后的手动解锁。
  if (wasEmpty && group.tabs.length === 1 && groups.activeTabGroup === group) {
    autoLockedChats.set(group, group.activeTab);
    await vscode.commands.executeCommand("workbench.action.lockEditorGroup");
  }
}

/** 历史会话已有独立分栏时原地复用。同栏中的其他会话仍需分开。 */
function placeChats(groups, targets) {
  const reuse = new Map(), pending = [];
  for (const target of targets) {
    const group = target.provider === "codex" && target.id && groups.all.find(g => g.tabs.some(({input}) =>
      input?.viewType === codexEditor && input.uri?.scheme === "openai-codex" &&
      input.uri.authority === "route" && input.uri.path === "/local/" + target.id));
    if (group && !reuse.has(group)) reuse.set(group, target);
    else pending.push(target);
  }
  // 新布局占用当前栏，先为当前栏已打开的会话留出第一格。
  const active = groups.activeTabGroup;
  if (pending.length && reuse.has(active)) {
    pending.unshift(reuse.get(active));
    reuse.delete(active);
  }
  return {reuse, pending};
}

/** 分屏失败时只回收本次新建且仍为空的格子，不关闭已打开的对话。 */
async function openSplit(vscode, request) {
  const targets = chatTargets(request);
  const groups = vscode.window.tabGroups;
  const source = groups.activeTabGroup;
  await prepareEditors(vscode, targets);
  if (groups.activeTabGroup !== source) throw new Error(layoutChanged);
  const {reuse, pending} = placeChats(groups, targets);
  const created = [];
  try {
    if (pending.length) {
      const panes = await splitGroups(vscode, pending.length, request.below, created);
      for (const [i, target] of pending.entries()) await openEditor(vscode, panes[i], target);
    }
    for (const [group, target] of reuse) await openEditor(vscode, group, target);
  } finally {
    for (const group of created.reverse()) {
      if (groups.all.includes(group) && !group.tabs.length) await groups.close(group, true);
    }
  }
}

module.exports = {chooseSplit, openSplit, hasNewCodexPanel, releaseEmptyChatGroup};
