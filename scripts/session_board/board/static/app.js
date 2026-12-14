"use strict";

const $ = id => document.getElementById(id);
const paths = {
  external: "M14 3h7v7m0-7L10 14M10 5H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-5",
  layers: "M12 3 2 8l10 5 10-5z M2 12l10 5 10-5 M2 16l10 5 10-5",
  menu: "M3 6h18 M3 12h18 M3 18h18", plus: "M5 12h14 M12 5v14",
  close: "m6 6 12 12 M18 6 6 18", check: "m4 12 5 5L20 6",
  checks: "M10 5h11M10 12h11M10 19h11 M2 4l2 2 3-3 M2 11l2 2 3-3 M2 18l2 2 3-3",
  link: "M10 13a5 5 0 0 0 7 0l3-3a5 5 0 0 0-7-7l-2 2m3 6a5 5 0 0 0-7 0l-3 3a5 5 0 0 0 7 7l2-2",
  chevron: "m6 9 6 6 6-6",
  refresh: "M20 10A8 8 0 0 0 5 8L3 11m0-6v6h6 M4 14a8 8 0 0 0 15 2l2-3m0 6v-6h-6",
  search: "M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0Zm-2 5 6 6",
  server: "M3 4h18v6H3zM3 14h18v6H3zM6 7h1m-1 10h1",
  folder: "M2 6a2 2 0 0 1 2-2h5l2 2h9a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2z",
  inbox: "M3 13 6 5h12l3 8v6H3zM3 13h5l2 3h4l2-3h5",
  chat: "M4 4h16a1 1 0 0 1 1 1v11a1 1 0 0 1-1 1H9l-6 4V5a1 1 0 0 1 1-1zM7 9h10M7 13h6",
  more: "M5 12h.2 M12 12h.2 M19 12h.2",
  local: "M3 4h18v13H3zM8 21h8m-4 0v-4",
  docker: "M12 2 3 7v10l9 5 9-5V7zM3 7l9 5 9-5m-9 5v10m-4-17 9 5",
  mount: "M3 13 6 5h12l3 8v6H3zM3 13h18m-14 3h.5m3 0h.5",
  shield: "M12 2 4 5v6c0 5 4 9 8 11 4-2 8-6 8-11V5zM8 12l3 3 5-6",
  branch: "M6 3v12m0 0a3 3 0 1 0 0 6 3 3 0 0 0 0-6Zm12-6a3 3 0 1 0 0-6 3 3 0 0 0 0 6Zm0 0q0 9-9 9",
  copy: "M8 8h13v13H8zM15 5V3H3v12h2",
  edit: "m4 16 12-12 4 4-12 12H4z M14 6l4 4",
};
const providerName = {codex: "Codex", claude: "Claude Code"};

function icon(name, color = "", stroke = "currentColor") {
  let drawing = `<path d="${paths[name]}"/>`;
  if (name === "claude") {
    drawing = Array.from({length: 14}, (_, i) =>
      `<path transform="rotate(${i*360/14} 12 12)" stroke-width="2" d="M12 12 11.6 ${[1, 3, 1.5, 2][i%4]}"/>`).join("");
  }
  if (name === "codex") {
    drawing = Array.from({length: 6}, (_, i) =>
      `<path transform="rotate(${i*60} 12 12)" stroke-width="1.65" d="M8.54 14V7.1l4.71-2.72A6 6 0 0 1 21.7 12"/>`).join("");
  }
  return `<svg class="i-${name} ${color}" viewBox="0 0 24 24" fill="none" stroke="${stroke}"
      stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${drawing}</svg>`;
}
for (const el of document.querySelectorAll("[data-icon]")) el.insertAdjacentHTML("afterbegin", icon(el.dataset.icon));

// Session metadata and user-defined labels are untrusted text.
const escapeHTML = value => String(value).replace(/[&<>"']/g, c =>
  ({"&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;", "'":"&#39;"})[c]);
const label = text => `<span class="truncate" title="${escapeHTML(text)}">${escapeHTML(text)}</span>`;
const clock = date => date.toLocaleTimeString("zh-CN", {hour:"2-digit", minute:"2-digit", hour12:false});
const project = s => s.cwd.split(/[\\/]/).filter(Boolean).pop() || "";
function day(date) {
  const today = new Date();
  if (today.toDateString() === date.toDateString()) return "今天";
  today.setDate(today.getDate()-1);
  if (today.toDateString() === date.toDateString()) return "昨天";
  return date.toLocaleDateString("zh-CN", {year:"numeric", month:"short", day:"numeric"});
}

let board = {sessions: [], groups: [], sources: []};
let groups = new Map(), membership = new Map(), visible = [];
const inboxPageSize = 20;
let inboxLimit = inboxPageSize, inboxRemaining = 0;
let view = "all", environment = "", provider = "", multi = false;
let byFeature = true;
const collapsed = new Set();
const checked = new Set();
let dragKeys = [];
let busy = false, syncing = false, toastTimer;
const groupIcon = id => icon("folder", "color" + (board.groups.findIndex(g => g.id === id) % 5));
function envIcon(name) {
  const source = board.sources.find(s => s.name === name);
  const color = source?.colors?.dark;
  return icon(source?.kind || "local", "env-icon", /^#[0-9a-f]{6}$/i.test(color) ? color : "currentColor");
}
const groupOf = s => membership.get(s.key) || "inbox";
const inEnv = s => !environment || s.sources.includes(environment);

function toast(text) {
  $("toast").textContent = text;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $("toast").textContent = "", 2700);
}
async function api(path, options) {
  const response = await fetch(path, options);
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || "请求失败");
  return data;
}
async function sync(force = false) {
  if (syncing || busy) return;
  syncing = true;
  $("refresh").disabled = true;
  try {
    const data = await api("/api/board");
    if (busy || $("modal").open || data.revision < board.revision) return;
    const warn = data.sources.some(s => s.warnings.length);
    $("sync").classList.toggle("warn", warn);
    $("sync").textContent = warn ? "请检查数据源" : "同步于 " + clock(new Date());
    if (force || JSON.stringify(data) !== JSON.stringify(board)) {
      board = data;
      render();
    }
  } catch {
    $("sync").textContent = "同步失败";
    $("sync").classList.add("warn");
    toast("无法同步，请检查本地看板服务");
  } finally {
    syncing = false;
    $("refresh").disabled = false;
  }
}

function navButton(key, name, glyph, count, active, type = "view") {
  return `<button class="navitem ${active ? "active" : ""}" data-${type}="${escapeHTML(key)}"
    aria-pressed="${active}">${glyph}${label(name)}<span class="count">${count}</span></button>`;
}
function renderNav() {
  const sessions = board.sessions.filter(inEnv);
  const count = id => sessions.filter(s => groupOf(s) === id).length;
  $("views").innerHTML = navButton("all", "全部会话", icon("chat"), sessions.length, view === "all")
    + navButton("inbox", "未分组", icon("inbox"), count("inbox"), view === "inbox");
  $("groups").innerHTML = board.groups.map(g =>
    `<div class="group ${view === g.id ? "active" : ""}">${navButton(g.id, g.name, groupIcon(g.id), count(g.id), view === g.id)}
      <button class="iconbtn more" data-edit="${g.id}" aria-label="管理 ${escapeHTML(g.name)}">${icon("more")}</button></div>`
  ).join("") || '<div class="hint">新建功能后，可将相关会话拖到这里，或通过多选批量归组。</div>';
  $("environments").innerHTML = board.sources.map(s =>
    navButton(s.name, s.name, envIcon(s.name), board.sessions.filter(r => r.sources.includes(s.name)).length,
      environment === s.name, "env")).join("");
  $("resetSource").hidden = !environment;
}
function render(reset = false) {
  groups = new Map(board.groups.map(g => [g.id, g]));
  membership = new Map(board.groups.flatMap(g => g.keys.map(key => [key, g.id])));
  if (view !== "all" && view !== "inbox" && !groups.has(view)) view = "all";
  if (!board.sources.some(s => s.name === environment)) environment = "";
  const available = new Set(board.sessions.map(s => s.key));
  for (const key of checked) if (!available.has(key)) checked.delete(key);
  renderNav();
  filter(reset);
}
function filter(reset) {
  $("listTitle").textContent = groups.get(view)?.name || (view === "inbox" ? "未分组" : "全部会话");
  const q = $("query").value.trim().toLowerCase();
  if (q) collapsed.clear();
  visible = board.sessions.filter(s => inEnv(s) && (view === "all" || view === groupOf(s)) &&
    (!provider || provider === s.provider) && (!q || [s.title, s.cwd, s.branch, s.id, s.model, ...s.sources,
      ...Object.values(board.annotations?.[s.key] ?? {})]
      .some(value => value.toLowerCase().includes(q))));
  $("layout").hidden = view !== "all" || !board.groups.length;
  $("layout").setAttribute("aria-pressed", byFeature);
  $("layout").title = byFeature ? "切换为按时间排列" : "将同一功能的会话排在一起";
  if (grouped()) {
    // Feature order follows the most recently updated member. Keep the inbox last.
    const order = new Map();
    for (const s of visible) if (!order.has(groupOf(s))) order.set(groupOf(s), order.size);
    order.set("inbox", order.size);
    visible.sort((a, b) => order.get(groupOf(a)) - order.get(groupOf(b)));
  }

  if (reset) {
    inboxLimit = inboxPageSize;
    $("sessions").scrollTop = 0;
  }
  // Filter the full index first. The grouped layout always puts the inbox last.
  inboxRemaining = 0;
  if (view === "inbox" || grouped() || !board.groups.length) {
    const inboxCount = visible.filter(s => groupOf(s) === "inbox").length;
    inboxRemaining = Math.max(0, inboxCount - inboxLimit);
    if (inboxRemaining) visible.length -= inboxRemaining;
  }
  drawList();
}
function grouped() {
  return byFeature && !$("layout").hidden;
}
function featureHeader(id, items = []) {
  const group = groups.get(id);
  let count = visible.filter(s => groupOf(s) === id).length + (id === "inbox" ? inboxRemaining : 0);
  if (items.length) count += " 会话 · " + items.filter(i => i.done).length + "/" + items.length + " 事项";
  return `<button class="feature-header" data-fold="${id}" aria-expanded="${!collapsed.has(id)}">
    ${icon("chevron")}${group ? groupIcon(id) : icon("inbox")}${label(group?.name || "未分组")}<span class="count">${count}</span></button>`;
}
function sessionRow(s, index) {
  const group = groups.get(groupOf(s));
  const {description, note} = board.annotations?.[s.key] ?? {};
  const source = environment || s.sources.join(" / ");
  const date = new Date(s.updated);
  const stamp = grouped() && day(date) !== "今天" ?
    date.toLocaleDateString("zh-CN", {month:"numeric",day:"numeric"}) : clock(date);
  const active = multi && checked.has(s.key);
  const check = multi ? `<span class="check">${active ? icon("check") : ""}</span>` : "";
  const hint = [note, s.title, `在 VS Code 中打开 ${providerName[s.provider]} 会话 · ${source} · ${s.cwd}`].filter(Boolean).join("\n");
  const attributes = `class="session" draggable="true" data-index="${index}"`;
  const content = `${check}${icon(s.provider)}
    <span class="session-name">
      <span class="session-title">${label(description || s.title)}${s.vscodeUri && !multi ? icon("external") : ""}</span>
      <span class="subline">
        ${note ? icon("edit") + label(note) : description ? label(s.title) : ""}
        ${project(s) ? icon("folder") + label(project(s)) : ""}
        ${s.branch ? icon("branch") + label(s.branch) : ""}
        ${group && !grouped() ? groupIcon(group.id) + label(group.name) : ""}
      </span>
    </span>
    <span class="origin">
      <span>${(environment ? [environment] : s.sources).map(envIcon).join("")}${label(source)}</span>
      <span class="model">${label(s.model || providerName[s.provider])}</span>
    </span>
    <time title="${date.toLocaleString()}">${stamp}</time>`;
  // Keep actions outside the anchor. Selection mode has no navigation targets.
  if (multi) return `<div class="session-row ${active ? "active" : ""}">
    <button ${attributes} aria-pressed="${active}">${content}</button></div>`;
  const entry = s.vscodeUri ?
    `<a ${attributes} href="${escapeHTML(s.vscodeUri)}" title="${escapeHTML(hint)}"
        aria-label="在 VS Code 中打开 ${escapeHTML(description || s.title)}" referrerpolicy="no-referrer">${content}</a>` :
    `<div ${attributes} aria-disabled="true">${content}<span class="missing-id">无有效 ID</span></div>`;
  const action = (key, glyph, text) => `<button class="iconbtn" data-action="${key}" data-index="${index}"
    title="${text}" aria-label="${text}">${icon(glyph)}</button>`;
  return `<div class="session-row">${entry}
    <div class="row-actions">
      ${action("annotate", "edit", "编辑子功能描述与备注")}
      ${s.vscodeUri ? action("link", "link", "复制 VS Code 链接") : ""}
      ${action("id", "copy", "复制会话 ID")}
      ${action("assign", "folder", "移动到功能")}
    </div></div>`;
}

function itemRow(groupId, item) {
  return `<div class="session-row task" data-group="${groupId}" data-item="${item.id}">
      <button class="iconbtn" data-action="toggle" role="checkbox" aria-checked="${item.done}"
        aria-label="完成 ${escapeHTML(item.title)}"><span class="check">${item.done ? icon("check") : ""}</span></button>
      <button class="task-title" data-action="editItem">
        ${label(item.title)}${item.note ? '<span class="subline">' + label(item.note) + '</span>' : ""}
      </button>
    </div>`;
}
function drawList() {
  const query = $("query").value.trim().toLowerCase();
  const tasks = new Map();
  for (const group of board.groups) {
    if (multi || provider || environment || !group.items) continue;
    if (group.id !== view && !(view === "all" && (grouped() || query))) continue;
    const items = group.items.filter(item => [item.title, item.note].some(value => value.toLowerCase().includes(query)));
    if (items.length) tasks.set(group.id, items);
  }
  $("addItem").hidden = !groups.has(view) || multi;
  $("resultCount").textContent = inboxRemaining
    ? visible.length + " / " + (visible.length + inboxRemaining) : visible.length;
  $("sessions").classList.toggle("multi", multi);
  function section(id, sessions = "") {
    const items = tasks.get(id) || [];
    const header = view === id ? "" : featureHeader(id, items);
    if (header && collapsed.has(id)) return header;
    const rows = done => items.filter(i => i.done === done).map(i => itemRow(id, i)).join("");
    return header + rows(false) + sessions + rows(true);
  }
  let contents;
  if (grouped()) {
    const sections = new Map();
    visible.forEach((s, index) => {
      const id = groupOf(s);
      if (!sections.has(id)) sections.set(id, []);
      if (!collapsed.has(id)) sections.get(id).push(sessionRow(s, index));
    });
    for (const id of tasks.keys()) if (!sections.has(id)) sections.set(id, []);
    const ids = [...sections.keys()].filter(id => id !== "inbox");
    if (sections.has("inbox")) ids.push("inbox");
    contents = ids.map(id => section(id, sections.get(id).join(""))).join("");
  } else {
    let previous = "";
    const sessions = visible.map((s, index) => {
      const heading = day(new Date(s.updated));
      const separator = previous === heading ? "" : `<div class="day">${heading}</div>`;
      previous = heading;
      return separator + sessionRow(s, index);
    }).join("");
    contents = groups.has(view) ? section(view, sessions) : [...tasks.keys()].map(id => section(id)).join("") + sessions;
  }
  $("sessions").innerHTML = contents || `<div class="empty">${icon("inbox")}
    ${!board.sessions.length ? '未找到会话<button class="border" id="showSources">检查数据源</button>' :
      groups.has(view) && !membershipHas(view) ? '还没有会话<button class="border" id="addSessions">从全部会话中选择</button>' :
      '没有符合条件的会话<button class="border" id="clear">清除筛选</button>'}</div>`;
  if (inboxRemaining && !(grouped() && collapsed.has("inbox"))) {
    $("sessions").insertAdjacentHTML("beforeend", `<button class="border" id="loadMore">
      ${icon("chevron")}加载更多<span>剩余 ${inboxRemaining} 条</span></button>`);
  }
  $("multi").innerHTML = icon(multi ? "close" : "checks") + (multi ? "取消" : "多选");
  $("batch").hidden = !multi;
  $("selection").textContent = "已选 " + checked.size + " 条";
  $("selectAll").textContent = visible.length && visible.every(s => checked.has(s.key)) ? "取消全选" : "全选";
  $("move").disabled = !checked.size;
}
function membershipHas(id) {
  return board.sessions.some(s => groupOf(s) === id);
}

async function copy(value) {
  try { await navigator.clipboard.writeText(value); toast("已复制"); }
  catch { toast("复制失败，请检查剪贴板权限"); }
}

function modal(title, html) {
  $("modalTitle").textContent = title;
  $("body").innerHTML = html;
  $("error").textContent = "";
  if (!$("modal").open) $("modal").showModal();
}
function sourceDialog() {
  modal("数据源", board.sources.map(s => `<div class="navitem">${envIcon(s.name)}${label(s.name)}
    <span class="dot ${s.warnings.length ? "warn" : ""}"></span>
    ${board.sessions.filter(row => row.sources.includes(s.name)).length} 条会话</div>
    ${s.warnings.map(w => "<p>" + escapeHTML(w) + "</p>").join("")}`).join("") +
    `<p>每 10 秒检查一次本地日志。点击会话会直接打开 VS Code。请先聚焦对应项目或开发容器的窗口。</p>
    <strong>接入 Docker 容器</strong>
    <p>在宿主机启动看板时指定容器名。容器需要 Python 3.9 或更高版本，可重复使用 --docker。</p>
    <pre>python3 scripts/session_board --docker dev</pre>
    <strong>接入已挂载的主目录</strong>
    <p>指定包含 .codex 或 .claude 的目录，支持只读挂载。</p>
    <pre>python3 scripts/session_board --home dev=/mnt/dev</pre>
    <p>使用单文件版时，将命令中的 scripts/session_board 换成 session-board.pyz。</p>`);
}
function groupDialog(group = null, keys = []) {
  modal(group ? "管理功能" : "新建功能", `<form id="groupForm">
    <label>功能名称<input id="name" required maxlength="60" placeholder="例如，优化结账流程" autocomplete="off"
        value="${escapeHTML(group?.name || "")}"></label>
    ${keys.length ? `<p>将所选的 ${keys.length} 条会话移到此功能下。</p>` : ""}
    <div class="line">${group ? '<button class="danger" type="button" id="removeGroup">删除功能</button>' : "<span></span>"}
      <button type="submit" class="primary">${group ? "保存" : "创建功能"}</button></div>
    </form>`);
  $("name").focus();
  $("name").select();
  $("groupForm").onsubmit = event => {
    event.preventDefault();
    save({action: group ? "rename" : "create", id: group?.id, name: $("name").value, keys});
  };
  if (group) $("removeGroup").onclick = () => {
    modal("删除功能", `<p>删除「${escapeHTML(group.name)}」后，相关会话会回到未分组，子功能描述和会话备注会保留。
      ${group.items?.length ? group.items.length + " 条事项及其备注将一并删除。" : ""}</p>
      <div class="line"><button id="cancel">取消</button><button class="border danger" id="confirm">确认删除</button></div>`);
    $("cancel").onclick = () => $("modal").close();
    $("confirm").onclick = () => save({action: "delete", id: group.id, deleteItems: !!group.items?.length});
  };
}

function noteDialog({session, group, item}) {
  const annotation = board.annotations?.[session?.key];
  const title = session ? annotation?.description : item?.title;
  const note = session ? annotation?.note : item?.note;
  modal(session ? "子功能描述与备注" : item ? "编辑事项" : "添加文字事项", `
    <p>${escapeHTML(session?.title ?? group.name)}</p>
    <form id="noteForm">
      <label>${session ? "子功能描述" : "事项"}<input id="subject" maxlength="160" autocomplete="off"
        ${session ? "" : "required"} placeholder="${session ? "留空显示原始标题" : "例如，小陈负责压测，周五跟进"}"
        value="${escapeHTML(title ?? "")}"></label>
      <label>备注<textarea id="note" rows="6" maxlength="32000" placeholder="进展、待确认的问题、下一步…"></textarea></label>
      <div class="line">${item ? '<button class="danger" type="button" id="removeItem">删除事项</button>' : "<span></span>"}
        <button type="submit" class="primary">保存</button></div>
    </form>`);
  $("note").value = note ?? "";
  $("subject").focus();
  $("noteForm").onsubmit = event => {
    event.preventDefault();
    const subject = $("subject").value;
    const text = $("note").value;
    if (session) return save({action: "annotate", keys: [session.key], description: subject, note: text});
    save({action: item ? "updateItem" : "addItem", id: group.id, itemId: item?.id, title: subject, note: text});
  };
  if (item) $("removeItem").onclick = () => {
    if (confirm("删除事项「" + item.title + "」及其备注？")) {
      save({action: "deleteItem", id: group.id, itemId: item.id});
    }
  };
}
function moveDialog(keys) {
  const destination = (id, name, glyph) => `<button class="navitem" data-dest="${id}">${glyph}${label(name)}
    ${keys.every(key => (membership.get(key) || "") === id) ? icon("check") : ""}</button>`;
  modal("移动到功能", `<p>已选 ${keys.length} 条会话。每条会话可归入一个功能。</p>
    <div class="scroll" id="destinations">${board.groups.map(g => destination(g.id, g.name, groupIcon(g.id))).join("")}
    ${destination("", "未分组", icon("inbox"))}</div>
    <button class="navitem" id="createMove">${icon("plus")}新建功能并移入</button>`);
  $("destinations").onclick = event => {
    const button = event.target.closest("[data-dest]");
    if (button) save({action: "move", id: button.dataset.dest || null, keys});
  };
  $("createMove").onclick = () => groupDialog(null, keys);
}
async function save(change) {
  if (busy) return;
  busy = true;
  try {
    const result = await api("/api/groups", {
      method: "POST", headers: {"Content-Type":"application/json"},
      body: JSON.stringify({...change, revision: board.revision}),
    });
    Object.assign(board, {annotations: {}}, result);
    if (change.action === "addItem") {
      environment = provider = $("query").value = "";
      document.querySelectorAll("[data-provider]").forEach(b => b.classList.toggle("active", !b.dataset.provider));
      $("sessions").scrollTop = 0;
    }
    $("modal").close();
    multi = false;
    checked.clear();
    document.body.classList.remove("nav-open");
    render();
    toast(change.action === "move" ? "已移动 " + change.keys.length + " 条会话" :
      ({create:"功能已创建", delete:"功能已删除", rename:"功能已重命名", annotate:"子功能描述与备注已保存",
        addItem:"已添加事项", updateItem:"事项已更新", deleteItem:"事项已删除"})[change.action]);
  } catch (err) {
    if ($("modal").open) $("error").textContent = err.message;
    else toast(err.message);
  } finally { busy = false; }
}

function resetFilters() {
  view = "all";
  environment = provider = $("query").value = "";
  document.querySelectorAll("[data-provider]").forEach(b => b.classList.toggle("active", !b.dataset.provider));
  render(true);
}
$("nav").onclick = event => {
  const b = event.target.closest("button");
  if (!b) return;
  const data = b.dataset;
  if (data.edit) return groupDialog(groups.get(data.edit));
  if (data.view) view = data.view;
  else if (data.env) environment = environment === data.env ? "" : data.env;
  else if (b.id === "resetSource") environment = "";
  else return;
  document.body.classList.remove("nav-open");
  render(true);
};
$("tabs").onclick = event => {
  const tab = event.target.closest("[data-provider]");
  if (!tab) return;
  provider = tab.dataset.provider;
  document.querySelectorAll("[data-provider]").forEach(b => b.classList.toggle("active", b === tab));
  filter(true);
};
$("sessions").onclick = event => {
  const b = event.target.closest("button");
  if (!b) return;
  if (b.id === "loadMore") {
    const firstNew = visible.length;
    inboxLimit += inboxPageSize;
    filter(false);
    $("sessions").querySelector(`.session[data-index="${firstNew}"]`)?.focus({preventScroll: true});
    return;
  }
  if (b.hasAttribute("data-fold")) {
    const id = b.dataset.fold;
    if (collapsed.has(id)) collapsed.delete(id);
    else collapsed.add(id);
    drawList();
    return;
  }
  if (b.id === "clear") return resetFilters();
  const task = b.closest("[data-item]");
  if (task) {
    const group = groups.get(task.dataset.group);
    const item = group.items.find(i => i.id === task.dataset.item);
    if (b.dataset.action === "toggle") {
      return save({action: "updateItem", id: group.id, itemId: item.id, done: !item.done});
    }
    return noteDialog({group, item});
  }
  if (b.id === "showSources") return sourceDialog();
  if (b.id === "addSessions") {
    multi = true;
    resetFilters();
    toast("选择会话后，点击「移动到」");
    return;
  }
  const s = visible[b.dataset.index];
  if (b.dataset.action === "annotate") return noteDialog({session: s});
  if (b.dataset.action === "assign") return moveDialog([s.key]);
  if (b.dataset.action === "link") return copy(s.vscodeUri);
  if (b.dataset.action === "id") return copy(s.id);
  if (!multi) return;
  if (checked.has(s.key)) checked.delete(s.key);
  else checked.add(s.key);
  drawList();
};
$("sessions").ondragstart = event => {
  const b = event.target.closest(".session");
  if (!b) return;
  const key = visible[b.dataset.index].key;
  dragKeys = checked.has(key) ? [...checked] : [key];
  event.dataTransfer.clearData();
  event.dataTransfer.effectAllowed = "move";
  event.dataTransfer.setData("text/plain", "会话");
};
$("sessions").ondragend = () => {
  dragKeys = [];
  document.querySelector(".drop")?.classList.remove("drop");
};
$("nav").ondragover = event => {
  const target = event.target.closest("[data-view]");
  document.querySelector(".drop")?.classList.remove("drop");
  if (!dragKeys.length || !target || target.dataset.view === "all") return;
  event.preventDefault();
  target.classList.add("drop");
};
$("nav").ondrop = event => {
  event.preventDefault();
  const id = event.target.closest("[data-view]")?.dataset.view;
  if (id && id !== "all" && dragKeys.length) save({action:"move", id: id === "inbox" ? null : id, keys:dragKeys});
};
$("layout").onclick = () => { byFeature = !byFeature; filter(false); $("sessions").scrollTop = 0; };
$("multi").onclick = () => { multi = !multi; checked.clear(); drawList(); };
$("selectAll").onclick = () => {
  const allChecked = visible.every(s => checked.has(s.key));
  for (const s of visible) {
    if (allChecked) checked.delete(s.key);
    else checked.add(s.key);
  }
  drawList();
};
$("move").onclick = () => moveDialog([...checked]);
$("query").oninput = () => filter(true);
$("newGroup").onclick = $("create").onclick = () => groupDialog();
$("addItem").onclick = () => noteDialog({group: groups.get(view)});
$("close").onclick = () => $("modal").close();
$("sources").onclick = sourceDialog;
$("refresh").onclick = () => sync(true);
$("openNav").onclick = () => document.body.classList.add("nav-open");
$("shade").onclick = () => document.body.classList.remove("nav-open");
document.addEventListener("keydown", event => {
  if ($("modal").open || event.target.tagName === "INPUT") return;
  if (event.key === "/") {
    event.preventDefault();
    $("query").focus();
  }
  if (event.key === "Escape") document.body.classList.remove("nav-open");
});
document.addEventListener("visibilitychange", () => { if (!document.hidden) sync(); });
setInterval(() => {
  if (!document.hidden && !dragKeys.length && !$("modal").open) sync();
}, 10000);
sync();
