"use strict";

const assert = require("node:assert/strict");
const {test} = require("node:test");
const {chooseSplit, openSplit, hasNewCodexPanel, releaseEmptyChatGroup} = require("./split");

/** 示例中故意保留标题和备注，确保传给对话扩展的只有会话编号。 */
function row(id, provider = "codex") {
  return {provider, id, sources: ["当前环境"], vscodeUri: "unused", title: "私有标题", note: "私有备注"};
}

/** 模拟插入分栏后重新编号，以及 Claude 命令返回后才发布的标签页事件。 */
function workbench() {
  const first = {tabs: []};
  const columns = [first], calls = [], listeners = new Set(), groupListeners = new Set();
  const groups = {
    activeTabGroup: first,
    get all() { return [...columns]; },
    onDidChangeTabs(callback) {
      listeners.add(callback);
      return {dispose: () => listeners.delete(callback)};
    },
    onDidChangeTabGroups(callback) {
      groupListeners.add(callback);
      return {dispose: () => groupListeners.delete(callback)};
    },
    async close(group, preserveFocus) {
      assert.equal(preserveFocus, true);
      assert.deepEqual(group.tabs, []);
      columns.splice(columns.indexOf(group), 1);
      if (groups.activeTabGroup === group) groups.activeTabGroup = first;
    },
  };
  const providers = new Map([
    ["openai.chatgpt", {customEditors: [{viewType: "chatgpt.conversationEditor"}]}],
    ["anthropic.claude-code", {commands: [{command: "claude-vscode.editor.open"}]}],
  ]);
  const api = {
    window: {tabGroups: groups}, Uri: {from: parts => ({...parts, toString: () => JSON.stringify(parts)})},
    extensions: {getExtension(name) {
      const contributes = providers.get(name);
      if (contributes) return {packageJSON: {contributes}, async activate() {}};
    }},
    commands: {async executeCommand(command, ...args) {
      // 模拟 VS Code 默认将同一排的等宽分栏一起平分。
      if (command === "vscode.getEditorLayout") {
        return {orientation: 0, groups: columns.map(() => ({size: 1200 / columns.length}))};
      }
      calls.push([command, ...args]);
      if (command === "vscode.setEditorLayout") {
        assert.equal(args[0].groups.length, columns.length);
      } else if (command === "workbench.action.focusLeftGroup") {
        groups.activeTabGroup = first;
      } else if (["workbench.action.newGroupRight", "workbench.action.newGroupBelow"].includes(command)) {
        const next = {tabs: []};
        columns.splice(columns.indexOf(groups.activeTabGroup) + 1, 0, next);
        groups.activeTabGroup = next;
      } else if (command === "workbench.action.lockEditorGroup") {
        groups.activeTabGroup.locked = true;
      } else if (command === "workbench.action.unlockEditorGroup") {
        groups.activeTabGroup.locked = false;
      } else if (command === "vscode.openWith") {
        const [uri, viewType, options] = args;
        const group = columns[options.viewColumn - 1];
        const existing = group.tabs.find(t => t.input.uri?.path === uri.path && t.input.uri.query === uri.query);
        group.activeTab = existing ?? {input: {uri, viewType}};
        if (!existing) group.tabs.push(group.activeTab);
        groups.activeTabGroup = group;
      } else if (command === "claude-vscode.editor.open") {
        const group = columns[args[2] - 1];
        setImmediate(() => {
          group.activeTab = {input: {viewType: "mainThreadWebview-claudeVSCodePanel"}};
          group.tabs.push(group.activeTab);
          for (const listener of listeners) listener();
          // 真实 VS Code 先激活标签，再将焦点切到它所在的栏。
          setImmediate(() => {
            groups.activeTabGroup = group;
            for (const listener of groupListeners) listener();
          });
        });
      } else assert.fail(command);
      columns.forEach((column, i) => { column.viewColumn = i + 1; });
    }},
  };
  first.viewColumn = 1;
  return {api, groups, columns, providers, calls, listeners, groupListeners};
}

test("四个新建页使用不同的地址，按行排列，保留未保存文件", async () => {
  const {api, columns, groups, calls} = workbench();
  const dirty = {isDirty: true, input: {}};
  columns[0].tabs.push(dirty);
  assert.equal(hasNewCodexPanel(groups), false);
  await openSplit(api, {provider: "codex", count: 4});
  assert.equal(columns.length, 4);
  assert.equal(columns[0].tabs[0], dirty);
  assert.deepEqual(columns.map(g => !!g.locked), [false, true, true, true]);
  const opened = calls.filter(([command]) => command === "vscode.openWith");
  assert.equal(new Set(opened.map(([, uri]) => uri.query)).size, 4);
  assert.deepEqual(opened.map(([, , , options]) => options.viewColumn), [1, 3, 2, 4]);
  for (const [, uri, editor, options] of opened) {
    assert.equal(uri.scheme, "openai-codex");
    assert.equal(uri.authority, "route");
    assert.equal(uri.path, "/extension/panel/new");
    assert.equal(editor, "chatgpt.conversationEditor");
    assert.equal(options.preview, false);
  }
  assert.equal(hasNewCodexPanel(groups), true);
});

test("三个历史会话可以混选，两种工具即使编号相同也互相独立", async () => {
  const {api, groups, calls, columns, listeners} = workbench();
  await openSplit(api, {sessions: [row("a"), row("a", "claude"), row("a"), row("b")]});
  assert.equal(columns.length, 3);
  assert.deepEqual(calls[0], ["workbench.action.newGroupRight"]);
  assert.deepEqual(calls[1], ["workbench.action.newGroupBelow"]);
  assert.deepEqual(calls.find(([name]) => name === "claude-vscode.editor.open"),
    ["claude-vscode.editor.open", "a", undefined, 2, undefined, true]);
  assert.ok(columns.every(g => g.locked));
  assert.deepEqual([columns[0], columns[2]].map(g => g.activeTab.input.uri.path), ["/local/a", "/local/b"]);
  assert.equal(hasNewCodexPanel(groups), false);
  assert.ok(!JSON.stringify(calls).includes("私有"));
  assert.equal(listeners.size, 0);
});

test("追加、重复打开和批量复用会话都不会挤走其他格子的内容", async () => {
  const {api, columns, calls} = workbench();
  await openSplit(api, {sessions: [row("one")]});
  assert.equal(columns.length, 1);
  await openSplit(api, {sessions: [row("two")], below: true});
  assert.ok(calls.some(([name]) => name === "workbench.action.newGroupBelow"));
  await openSplit(api, {sessions: [row("one")]});
  await openSplit(api, {sessions: [row("two"), row("one")]});
  await openSplit(api, {sessions: [row("two"), row("three"), row("one")]});
  assert.equal(columns.length, 3);
  assert.deepEqual(new Set(columns.map(g => g.activeTab.input.uri.path)), new Set(["/local/one", "/local/two", "/local/three"]));
  assert.ok(columns.every(g => g.tabs.length === 1));
});

test("从菜单新建上下两格 Claude Code 时不发送首条消息，取消菜单不会分栏", async () => {
  const {api, calls, listeners, groupListeners, columns} = workbench();
  api.QuickPickItemKind = {Separator: -1};
  api.window.showQuickPick = choices => choices.find(c => c.provider === "claude" && c.count === 2 && c.below);
  await openSplit(api, await chooseSplit(api, assert.fail));
  assert.deepEqual(calls, [
    ["workbench.action.newGroupBelow"],
    ["claude-vscode.editor.open", undefined, undefined, 1, undefined, true],
    ["workbench.action.lockEditorGroup"],
    ["claude-vscode.editor.open", undefined, undefined, 2, undefined, true],
    ["workbench.action.lockEditorGroup"],
  ]);
  assert.ok(columns.every(g => g.activeTab && g.locked));
  assert.equal(groupListeners.size, 0);
  assert.equal(listeners.size, 0);
  api.window.showQuickPick = () => undefined;
  assert.equal(await chooseSplit(api, assert.fail), undefined);
  api.window.showQuickPick = choices => choices[0];
  assert.equal(await chooseSplit(api, () => []), undefined);
  assert.deepEqual(await chooseSplit(api, () => [row("id")]), {sessions: [row("id")]});
});

test("手动解锁后，重新打开同一对话或在旁边加一格都不重新锁定原栏", async () => {
  const {api, columns, calls} = workbench();
  await openSplit(api, {sessions: [row("one"), row("two")]});
  assert.ok(columns.every(g => g.locked));
  columns[0].locked = false;
  calls.length = 0;
  await openSplit(api, {sessions: [row("one")]});
  await openSplit(api, {sessions: [row("one"), row("three")]});
  assert.equal(columns[0].locked, false);
  assert.equal(columns[1].locked, true);
  assert.equal(calls.filter(([name]) => name === "workbench.action.lockEditorGroup").length, 1);
});

test("在中间对话右侧插入一格，只有选中的对话让出一半宽度", async () => {
  const {api, groups, columns, calls} = workbench();
  columns[0].tabs.push({input: {}, isDirty: true});
  await openSplit(api, {sessions: [row("one")]});
  await openSplit(api, {sessions: [row("two")]});
  const [code, first, second] = columns;
  groups.activeTabGroup = first;
  calls.length = 0;
  await openSplit(api, {sessions: [row("three")]});
  assert.equal(columns[0], code);
  assert.equal(columns[1], first);
  assert.equal(columns[3], second);
  assert.equal(columns[2].activeTab.input.uri.path, "/local/three");
  assert.ok(columns[2].locked);
  assert.deepEqual(calls.find(([name]) => name === "vscode.setEditorLayout")[1],
    {orientation: 0, groups: [1 / 3, 1 / 6, 1 / 6, 1 / 3].map(size => ({size}))});
});

test("扩展启动或读取布局期间焦点切换，取消操作并保留原来的两栏", async () => {
  for (const stage of ["activate", "before", "after"]) {
    const {api, groups, columns, calls} = workbench();
    await openSplit(api, {provider: "codex", count: 2});
    const original = [...columns];
    const extension = api.extensions.getExtension("openai.chatgpt");
    api.extensions.getExtension = () => ({...extension, async activate() {
      if (stage === "activate") groups.activeTabGroup = columns[0];
    }});
    const execute = api.commands.executeCommand;
    api.commands.executeCommand = async (command, ...args) => {
      const result = await execute(command, ...args);
      if (command === "vscode.getEditorLayout" && stage === (columns.length === 2 ? "before" : "after")) {
        groups.activeTabGroup = columns[0];
      }
      return result;
    };
    await assert.rejects(openSplit(api, {provider: "codex", count: 1}), /分栏位置已变化/);
    assert.deepEqual(columns, original);
    assert.ok(!calls.some(([name]) => name === "vscode.setEditorLayout"));
  }
});

test("关闭最后一个对话会释放空栏，其他标签关闭或用户自己加的锁不受影响", async () => {
  const {api, columns} = workbench();
  const group = columns[0];
  await openSplit(api, {provider: "codex", count: 1});
  const chat = group.tabs.pop();
  group.activeTab = undefined;
  await releaseEmptyChatGroup(api, {closed: [{input: {}}]});
  assert.equal(group.locked, true);
  await releaseEmptyChatGroup(api, {closed: [chat]});
  assert.equal(group.locked, false);
  group.locked = true;
  await releaseEmptyChatGroup(api, {closed: [{input: {}}]});
  assert.equal(group.locked, true);
});

test("对话打开期间焦点切回代码栏时，不能把代码锁住", async () => {
  const {api, columns, groups, calls} = workbench();
  columns[0].tabs.push({input: {}});
  const execute = api.commands.executeCommand;
  api.commands.executeCommand = async (command, ...args) => {
    await execute(command, ...args);
    if (command === "vscode.openWith") groups.activeTabGroup = columns[0];
  };
  await openSplit(api, {provider: "codex", count: 1});
  assert.equal(columns.length, 2);
  assert.ok(!calls.some(([name]) => name === "workbench.action.lockEditorGroup"));
});

test("空栏中途出现其他文件或换成别的会话时不加锁", async () => {
  for (const replace of [false, true]) {
    const {api, groups} = workbench();
    const execute = api.commands.executeCommand;
    api.commands.executeCommand = async (command, ...args) => {
      await execute(command, ...args);
      if (command !== "vscode.openWith") return;
      const group = groups.activeTabGroup;
      if (replace) group.activeTab.input.uri = api.Uri.from({...args[0], path: "/local/other"});
      else group.tabs.push({input: {}});
    };
    await openSplit(api, {sessions: [row("one")]});
    assert.ok(!groups.activeTabGroup.locked);
  }
});

test("在调整布局之前拦截无效编号、仅挂载记录、过量选择和缺少的扩展", async () => {
  const {api, providers, calls} = workbench();
  for (const sessions of [
    [], [row("x?prompt=foo")], [{...row("id"), sources: ["容器"]}],
    Array.from({length: 5}, (_, n) => row(String(n))),
  ]) await assert.rejects(openSplit(api, {sessions}));
  providers.delete("anthropic.claude-code");
  await assert.rejects(openSplit(api, {sessions: [row("1"), row("2", "claude")]}), /安装/);
  providers.set("openai.chatgpt", {});
  await assert.rejects(openSplit(api, {provider: "codex", count: 2}), /编辑器/);
  assert.deepEqual(calls, []);
});

test("打开途中出错只回收新建空栏，保留已打开的对话和原有空栏", async () => {
  const {api, columns, groups} = workbench();
  const original = columns[0];
  await api.commands.executeCommand("workbench.action.newGroupRight");
  const execute = api.commands.executeCommand;
  api.commands.executeCommand = async (command, ...args) => {
    if (command === "vscode.openWith" && args[0].path === "/local/b") throw new Error("打开失败");
    return execute(command, ...args);
  };
  await assert.rejects(openSplit(api, {sessions: [row("a"), row("b"), row("c")]}), /打开失败/);
  assert.equal(groups.all.length, 2);
  assert.equal(columns[0], original);
  assert.equal(columns[1].activeTab.input.uri.path, "/local/a");
});
