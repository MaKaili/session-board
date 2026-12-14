"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { Backend, groupSessions, folderChildren, openSession } = require("./sessions");

function isolatedHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "session-board-test-"));
  const env = {HOME: home, USERPROFILE: home, CODEX_HOME: path.join(home, ".codex"),
    CLAUDE_CONFIG_DIR: path.join(home, ".claude")};
  const previous = {...process.env};
  Object.assign(process.env, env);
  t.after(() => {
    for (const key of Object.keys(env)) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
    fs.rmSync(home, {recursive: true, force: true});
  });
  return env;
}

test("the bundled worker shares SQLite groups across windows, without exporting messages", async t => {
  const env = isolatedHome(t);
  const first = new Backend(), second = new Backend();
  t.after(() => { first.dispose(); second.dispose(); });

  const folder = path.join(env.CLAUDE_CONFIG_DIR, "projects", "example");
  fs.mkdirSync(folder, {recursive: true});
  fs.writeFileSync(path.join(folder, "chat.jsonl"),
    JSON.stringify({type: "user", sessionId: "abc", message: {content: "标题\n正文不返回"}}));
  const snapshot = {action: "snapshot"};
  const [a, b] = await Promise.all([first.request(snapshot), second.request(snapshot)]);
  assert.deepEqual(a, b);
  assert.equal(a.sessions.length, 1);
  assert.equal(a.sessions[0].title, "标题");
  assert.ok(!JSON.stringify(a).includes("正文不返回"));

  const create = {action: "create", name: "购物车", revision: 0, keys: ["claude:abc"]};
  const [saved, updated] = await Promise.all([first.request(create), first.request(snapshot)]);
  assert.equal(saved.revision, 1);
  assert.equal(updated.groups[0].name, "购物车");
  await assert.rejects(second.request(create), /其他窗口/);
  assert.deepEqual(await second.request(snapshot), updated);
  first.dispose();
  await assert.rejects(first.request(snapshot), /已关闭/);
});

test("a mounted home recovers after startup, merges duplicates and keeps local sessions", async t => {
  const env = isolatedHome(t);
  const backend = new Backend(undefined, {"rag-dev": "~/mnt/rag dev=1"});
  t.after(() => backend.dispose());
  const snapshot = () => backend.request({action: "snapshot"});
  const mount = path.join(env.HOME, "mnt", "rag dev=1");
  function add(home, id) {
    const folder = path.join(home, ".claude", "projects", "demo");
    fs.mkdirSync(folder, {recursive: true});
    fs.writeFileSync(path.join(folder, id + ".jsonl"),
      JSON.stringify({type: "user", sessionId: id, message: {content: "test " + id}}));
  }
  add(env.HOME, "local");
  const before = await snapshot();
  assert.equal(before.sessions.length, 1);
  assert.ok(before.sources[1].warnings.length);
  add(mount, "local");
  add(mount, "remote");
  const after = await snapshot();
  const {colors, ...status} = after.sources[1];
  assert.deepEqual(status, {name: "rag-dev", kind: "mount", warnings: []});
  assert.deepEqual(colors, before.sources[1].colors);
  for (const theme of ["light", "dark"]) {
    assert.match(colors[theme], /^#[0-9a-f]{6}$/);
    assert.notEqual(colors[theme], after.sources[0].colors[theme]);
  }
  assert.equal(after.sessions.length, 2);
  assert.deepEqual(after.sessions.find(s => s.id === "local").sources, ["当前环境", "rag-dev"]);
  assert.deepEqual(after.sessions.find(s => s.id === "remote").sources, ["rag-dev"]);
  const saved = await backend.request({action: "create", revision: 0, name: "功能", keys: ["claude:remote"]});
  assert.deepEqual(saved.groups[0].keys, ["claude:remote"]);
});

test("bad mount labels and relative homes are rejected", async () => {
  for (const homes of [{"当前环境": "/tmp"}, {"a=b": "/tmp"}, {demo: "relative"}]) {
    const backend = new Backend(undefined, homes);
    await assert.rejects(backend.request({action: "snapshot"}), /sessionBoard.homes/);
  }
});

test("native folders follow recent activity and keep offline members out of the list", () => {
  const folders = groupSessions({
    groups: [{id: "a", name: "A", keys: ["offline"]}, {id: "b", name: "B", keys: ["codex:x"]}],
    sessions: [{key: "claude:x", updated: 12}, {key: "codex:x", updated: 7}],
  });
  assert.deepEqual(folders.map(g => [g.id, g.rows.map(r => r.key)]),
    [["b", ["codex:x"]], ["a", []], ["inbox", ["claude:x"]]]);
});

test("only ungrouped sessions page by time, and search, edits and refresh preserve the page", async t => {
  const env = isolatedHome(t);
  const mount = path.join(env.HOME, "mnt", "test");
  const backend = new Backend(undefined, {"rag-dev": mount});
  t.after(() => backend.dispose());
  const add = (i, stamp) => {
    const dir = path.join(i % 2 ? env.HOME : mount, ".claude", "projects", "demo");
    fs.mkdirSync(dir, {recursive: true});
    const file = path.join(dir, i + ".jsonl");
    fs.writeFileSync(file, JSON.stringify({type: "user", sessionId: String(i), message: {content: "Session " + i}}));
    fs.utimesSync(file, stamp, stamp);
  };
  for (let i = 1; i <= 68; i++) add(i, 1700000000 + i);
  const assigned = Array.from({length: 21}, (_, i) => "claude:" + (48 + i));
  const dir = path.join(env.HOME, ".local", "share", "session-board");
  fs.mkdirSync(dir, {recursive: true});
  fs.writeFileSync(path.join(dir, "groups.json"),
    JSON.stringify({revision: 1, groups: [{id: "work", name: "项目", keys: assigned}]}));
  const snapshot = () => backend.request({action: "snapshot"});
  const more = offset => backend.request({action: "loadMore", offset});
  const initial = await snapshot();
  assert.equal(initial.sessions.length, 21 + 20);
  const [feature, inbox] = groupSessions(initial);
  assert.equal(folderChildren(feature).length, 21);
  assert.equal(inbox.total, 47);
  assert.deepEqual(inbox.rows.map(r => r.id), Array.from({length: 20}, (_, i) => String(47 - i)));
  assert.deepEqual(folderChildren(inbox).at(-1), {loadMore: true, offset: 20, remaining: 27});
  const search = await backend.request({action: "search"});
  assert.equal(search.sessions.length, 68);
  assert.equal(search.sessions.at(-1).id, "1");
  assert.deepEqual(await snapshot(), initial);
  const page = await more(20);
  assert.deepEqual(page.append.map(r => r.id), Array.from({length: 20}, (_, i) => String(27 - i)));
  const refreshed = await snapshot();
  assert.equal(refreshed.sessions.length, 21 + 40);
  assert.deepEqual(await more(20), refreshed); // Duplicate click.
  const last = await more(40);
  assert.equal(last.append.length, 7);
  const all = groupSessions(await snapshot()).at(-1);
  assert.equal(folderChildren(all).length, 47);
  assert.equal(new Set(all.rows.map(r => r.key)).size, 47);
  assert.equal(all.rows.at(-1).id, "1");
  const moved = await backend.request({action: "move", revision: 1, id: "work", keys: ["claude:1"]});
  assert.equal(moved.inboxTotal, 46);
  assert.equal(groupSessions(moved)[0].rows.length, 22);
  add(69, 1700000100);
  const updated = groupSessions(await snapshot()).at(-1);
  assert.equal(updated.rows[0].id, "69");
  assert.equal(updated.rows.length, 47);
});

test("empty and exact inbox pages don't have a load-more row", () => {
  for (const total of [0, 1, 19, 20, 40]) {
    const rows = Array.from({length: total}, (_, i) => ({key: "codex:" + i}));
    assert.deepEqual(folderChildren({id: "inbox", rows, total}), rows);
  }
});

function editor() {
  const calls = [];
  const contributes = {commands: [{command: "claude-vscode.primaryEditor.open"}]};
  return {
    calls,
    extensions: {getExtension: () => ({packageJSON: {contributes}})},
    commands: {executeCommand: (...args) => calls.push(args)},
    Uri: {from: parts => parts},
    UIKind: {Desktop: 1, Web: 2},
    env: {
      uriScheme: "vscode-insiders", uiKind: 1,
      asExternalUri: async uri => ({...uri, query: "windowId=5"}),
    },
  };
}

test("Codex goes to the sidebar in the originating desktop window without editor options", async () => {
  const api = editor();
  const session = {id: "abc", provider: "codex", title: "private", vscodeUri: "unused"};
  await openSession(api, session);
  await openSession(api, {...session, id: "def"});
  assert.deepEqual(api.calls, ["abc", "def"].map(id => [
    "vscode.open", {scheme: "vscode-insiders", authority: "openai.chatgpt", path: "/local/" + id, query: "windowId=5"},
  ]));
});

test("the web workbench receives the app URI directly, without opening an external callback", async () => {
  const api = editor();
  api.env.uiKind = api.UIKind.Web;
  api.env.uriScheme = "vscode";
  api.env.asExternalUri = () => assert.fail("should not create a browser callback");
  await openSession(api, {provider: "codex", id: "abc", vscodeUri: "unused"});
  assert.deepEqual(api.calls, [
    ["vscode.open", {scheme: "vscode", authority: "openai.chatgpt", path: "/local/abc"}],
  ]);
});

test("an unsupported callback never falls back to an editor or browser", async () => {
  const api = editor();
  api.env.asExternalUri = async uri => ({...uri, scheme: "https"});
  await assert.rejects(openSession(api, {provider: "codex", id: "abc", vscodeUri: "unused"}), /侧栏/);
  assert.deepEqual(api.calls, []);
});

test("Claude still receives only the native ID in its editor command", async () => {
  const api = editor();
  await openSession(api, {provider: "claude", id: "abc", title: "private", vscodeUri: "unused"});
  assert.deepEqual(api.calls, [["claude-vscode.primaryEditor.open", "abc"]]);
});

test("invalid IDs and missing providers never navigate", async () => {
  const api = editor();
  await assert.rejects(openSession(api, {provider: "codex", id: "x?prompt=foo", vscodeUri: "invalid"}), /ID/);
  await assert.rejects(openSession(api, {provider: "claude", id: "fallback", vscodeUri: null}), /ID/);
  api.extensions.getExtension = () => undefined;
  await assert.rejects(openSession(api, {provider: "codex", id: "abc", vscodeUri: "unused"}), /安装/);
  assert.equal(api.calls.length, 0);
});

const {createCodexChat, ChatEvents} = require("./new-chat");
const newId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const oldId = "11111111-2222-3333-4444-555555555555";
const logger = "2026-12-14 08:12:22.345 [info] [extension-app-server-manager] ";
const active = id => logger + "thread_stream_view_activity_changed active=true conversationId=" + id + " historyAttached=true resumeState=resumed\n";
const created = id => logger + "Conversation created beforeConversationAddedDurationMs=91 conversationId=" + id +
  ' environmentIds=["local"] mode=default threadId=' + id + " threadStartKind=default vmEvent=thread_created\n";

test("only a newly created, active Codex conversation qualifies for automatic grouping", () => {
  const events = new ChatEvents(new Set([oldId]));
  assert.equal(events.read(active(oldId).replace("active=true", "active=false")), undefined);
  assert.equal(events.read("unrelated output " + created(newId)), undefined);
  assert.equal(events.read(active(newId)), undefined);
  assert.equal(events.read(created(newId)), newId);
  const reversed = new ChatEvents(new Set());
  assert.equal(reversed.read(created(newId)), undefined);
  assert.equal(reversed.read(active(newId)), newId);
  for (const lines of [
    active(oldId), created(oldId), active(newId) + created(newId) + created(oldId),
    created(newId).replace("threadStartKind=default", "threadStartKind=fork"),
    created(newId).replace("threadId=" + newId, "threadId=" + oldId),
    active("broken") + created("broken"),
  ]) {
    assert.throws(() => new ChatEvents(new Set([oldId])).read(lines), /归组/);
  }
});

test("newChat opens a blank sidebar and reads only new events in the originating window", async t => {
  const {HOME} = isolatedHome(t);
  const host = path.join(HOME, "exthost1");
  const file = path.join(host, "openai.chatgpt", "Codex.log");
  const other = path.join(HOME, "exthost2", "openai.chatgpt", "Codex.log");
  for (const log of [file, other]) fs.mkdirSync(path.dirname(log), {recursive: true});
  fs.writeFileSync(file, active(oldId) + created(oldId));
  const api = editor();
  api.extensions.getExtension = name => {
    assert.equal(name, "openai.chatgpt");
    return {activate: async () => {}};
  };
  api.commands.executeCommand = (...args) => {
    assert.deepEqual(args, ["chatgpt.newChat"]);
    fs.writeFileSync(other, active(oldId) + created(oldId));
    fs.appendFileSync(file, active(newId) + created(newId).trimEnd());
    // Incomplete log lines cannot authorize a move.
    const timer = setTimeout(() => fs.appendFileSync(file, "\n"), 950);
    t.after(() => clearTimeout(timer));
  };
  const start = () => createCodexChat(api, path.join(host, "local-session-board.session-board"),
    new Set([oldId]), AbortSignal.timeout(6000));
  assert.equal(await start(), newId);
  api.extensions.getExtension = () => undefined;
  await assert.rejects(start(), /安装/);
});

test("a cancelled new chat cannot consume later creation events", async t => {
  const {HOME} = isolatedHome(t);
  const api = editor();
  const abort = new AbortController();
  api.extensions.getExtension = () => ({activate: async () => {}});
  api.commands.executeCommand = () => abort.abort();
  await assert.rejects(createCodexChat(api, path.join(HOME, "board"), new Set(), abort.signal),
    {name: "AbortError"});
});

test("local Codex IDs include hidden pages and exclude drafts, mounted sessions and subagents", async t => {
  const env = isolatedHome(t);
  const mount = path.join(env.HOME, "mnt");
  const backend = new Backend(undefined, {"rag-dev": mount});
  t.after(() => backend.dispose());
  const add = (home, id, source = "user", draft = false) => {
    const folder = path.join(home, ".codex", "sessions");
    fs.mkdirSync(folder, {recursive: true});
    const rows = [{type: "session_meta", payload: {id, thread_source: source}}];
    if (!draft) rows.push({type: "event_msg", payload: {type: "user_message", message: "example"}});
    fs.writeFileSync(path.join(folder, id + ".jsonl"), rows.map(r => JSON.stringify(r)).join("\n"));
  };
  const first = Array.from({length: 25}, (_, i) => "existing-" + i);
  for (const id of first) add(env.HOME, id);
  add(env.HOME, "agent", "subagent");
  add(env.HOME, newId, "user", true);
  add(mount, "other");
  const ids = () => backend.request({action: "localCodexIds"});
  const snapshot = () => backend.request({action: "snapshot"});
  assert.equal((await snapshot()).sessions.length, 20);
  assert.deepEqual(new Set(await ids()), new Set(first));
  add(env.HOME, newId);
  await snapshot();
  assert.deepEqual(new Set(await ids()), new Set([...first, newId]));
});

const {registerNotes, noteTarget} = require("./notes");

test("a feature can mix items and sessions without changing the inbox or original title", async t => {
  const env = isolatedHome(t);
  const worker = new Backend();
  t.after(() => worker.dispose());
  const folder = path.join(env.CLAUDE_CONFIG_DIR, "projects", "project");
  fs.mkdirSync(folder, {recursive: true});
  fs.writeFileSync(path.join(folder, "a.jsonl"), JSON.stringify({
    type: "user", sessionId: "a", message: {content: "原始标题"},
  }));
  const key = "claude:a";
  const send = change => worker.request(change);
  const created = await send({action: "create", name: "检索", revision: 0, keys: [key]});
  const id = created.groups[0].id;
  const annotated = {action: "annotate", keys: [key], description: "权限过滤", note: "已提交\n待验收"};
  await send({...annotated, revision: 1});
  await send({action: "addItem", id, title: "待讨论", revision: 2});
  const both = await send({action: "addItem", id, title: "分派给其他人", note: "下周确认", revision: 3});
  const itemId = both.groups[0].items[1].id;
  const result = await send({action: "updateItem", id, itemId, done: true, revision: 4});
  const [feature, inbox] = groupSessions(result);
  assert.equal(inbox.total, 0);
  assert.deepEqual(folderChildren(feature).map(r => r.title), ["待讨论", "原始标题", "分派给其他人"]);
  const index = await send({action: "search"});
  assert.equal(index.annotations[key].description, "权限过滤");
  assert.equal(noteTarget(index, key).text, annotated.note);
  assert.deepEqual(noteTarget(index, "item:" + itemId), {
    text: "下周确认", change: {action: "updateItem", id, itemId},
  });
  assert.equal(noteTarget(index, "item:missing"), undefined);
  const empty = await send({...annotated, description: "", note: "", revision: 5});
  assert.equal(noteTarget(empty, key).text, "");
  assert.equal(noteTarget(await send({action: "search"}), key).text, "");
});

test("Markdown notes use stable keys and reject stale saves even if the board refreshed", async () => {
  const data = {revision: 4, annotations: {"codex:a": {note: "first"}}, groups: []};
  let provider;
  const docs = [];
  const api = {
    EventEmitter: class { fire() {} },
    FileSystemError: {NoPermissions: message => new Error(message)},
    FileChangeType: {Changed: 1}, Uri: {from: parts => ({...parts, toString: () => JSON.stringify(parts)})},
    workspace: {
      textDocuments: docs, registerFileSystemProvider: (_, impl) => { provider = impl; },
      onDidCloseTextDocument() {},
      async openTextDocument(uri) {
        const text = (await provider.readFile(uri)).toString();
        const doc = {uri, text, isDirty: true};
        docs.push(doc);
        return doc;
      },
    },
    window: {showTextDocument() {}},
  };
  const edits = [];
  const notes = registerNotes(api, {subscriptions: []}, async () => data, async (revision, change) => {
    edits.push({revision, ...change});
    data.annotations[change.keys[0]] = {note: change.note};
    data.revision++;
  });
  await notes.open("codex:a", "同名标题");
  await notes.open("codex:b", "同名标题");
  await notes.open("codex:b", "改名后复用标签页");
  assert.equal(docs.length, 2);
  assert.equal(docs[0].text, "first");
  assert.notEqual(docs[0].uri.query, docs[1].uri.query);
  await provider.writeFile(docs[1].uri, Buffer.from("一\n二"));
  assert.deepEqual(edits, [{revision: 4, action: "annotate", keys: ["codex:b"], note: "一\n二"}]);
  data.annotations["codex:a"].note = "other window";
  notes.update(data);
  await provider.readFile(docs[0].uri);
  await assert.rejects(provider.writeFile(docs[0].uri, Buffer.from("stale")), /其他窗口/);
  assert.equal(edits.length, 1);
});
