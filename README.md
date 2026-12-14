# 本地会话看板

在 VS Code 原生侧栏或浏览器里整理 Codex 和 Claude Code 会话。VS Code 还可以在同一屏幕上同时操作多个独立对话。两个入口复用 Python 3.9+ 读取程序和同一用户的默认 SQLite 分组库，无需单独的数据库服务。

「未分组」按会话的最近更新时间倒序排列。默认显示 20 条，点击列表末尾的「加载更多」每次再显示 20 条，直至全部显示。其他功能分组不分页。搜索覆盖全部匹配的会话，包括尚未显示的记录。首次启动仍会扫描全部日志以建立内存索引。

## 在 VS Code 侧栏使用

在目标 VS Code 窗口的集成终端执行 `code --install-extension "$HOME/session-board/dist/session-board.vsix"`。使用 Remote SSH 时，请先连接服务器，再在远程终端安装。也可以在扩展面板选择“从 VSIX 安装”。从源码构建安装包的命令见文末。

1. 在受信任的工作区点击活动栏的“会话看板”，展开功能，单击 Codex 会话会切换到当前窗口的 Codex 侧栏，Claude Code 会话在编辑区打开。需要在对应环境安装并启用 Codex 或 Claude Code 扩展。
2. 侧栏和搜索结果中的图标颜色表示环境，宿主机为蓝色，各容器自动分配不同颜色。终端图标表示 Codex，星形图标表示 Claude Code。网页版的环境图标使用相同配色。
3. 点击搜索图标查找会话，按 Enter 打开。使用新建功能按钮创建分组，选中一条或多条会话，右键选择“移动到功能…”。右键功能可改名或删除。
4. 悬停在功能分组上，点击右侧的「＋」或右键选择「新建 Codex 会话」。在当前窗口的 Codex 侧栏输入描述并发送，首条消息保存后会话自动加入该功能。点击状态栏的「自动归组」可取消。
5. 扩展按需启动 Python 子进程，通过标准输入输出传递会话元数据和分组操作。无需常驻服务、浏览器或端口转发。解释器查找失败时，在当前机器的设置里填写 `sessionBoard.pythonPath`。

原生侧栏默认读取当前环境。要一并显示挂载目录的会话，在 VS Code 远程设置里添加 `"sessionBoard.homes": { "web-dev": "~/mnt/web-dev" }`，相当于网页版的 `--home web-dev=~/mnt/web-dev`。可按来源名搜索。挂载目录只用于读取和整理会话，跳转时不会自动切换项目或容器。更多说明见[侧栏文档](vscode/README.md)。

### 在一个屏幕上同时对话

点击看板标题栏的分屏图标，或从命令面板运行「会话看板: 分屏对话…」。可以直接新建左右两格、上下两格、左一右二或四宫格。每格都是独立的 Codex 或 Claude Code 对话，可分别输入、发送和关闭。

想继续之前的工作，选择「选择已有会话…」，勾选 1 至 4 条记录后按 Enter。也可以在会话树里多选，右键点「分屏打开会话」。两个工具可以混选。拖动分隔线可以调整大小。更多用法和自动归组规则见[分屏说明](vscode/README.md#分屏对话)。

### 记录子功能和分工

在会话行点击铅笔填写子功能描述，点击便笺在 Markdown 编辑器写多行备注，按 Ctrl+S 或 ⌘S 保存。看板显示自定义描述和备注首行，悬停可查看原始标题及备注全文。清空描述会恢复原标题。这些内容跟随会话移动。

在功能分组右侧点击清单图标，添加「小陈负责压测，周五跟进」等独立事项。单击事项可写备注，勾选可标记完成。删除功能会一并删除组内事项及其备注，操作前会提示。搜索覆盖描述、备注和事项。看板只记录文字，不会发送任务或通知。

## 在宿主机上运行

在仓库根目录执行以下命令，打开 [本地看板](http://127.0.0.1:8765)。按 Ctrl+C 退出。

```bash
python3 scripts/session_board
```

如果使用下载的单文件版，把下列命令里的 `scripts/session_board` 换成 `session-board.pyz` 即可。端口被占用时可加 `--port 8766`。

### 同时读取 Docker 容器

在**宿主机**的终端运行 `docker ps --format '{{.Names}}'` 查看容器名。假设有两个容器 `api-dev` 和 `web-dev`，其中第二个容器的会话保存在用户 `vscode` 的主目录中，可以这样启动。

```bash
python3 scripts/session_board --docker api-dev --docker web-dev=/home/vscode
```

- 当前用户的会话始终包含在内。每个 `--docker` 只读一个指定的运行中容器。使用本机 Docker 上下文，容器需要有 `python3` 3.9+。
- 默认读取 Docker 执行用户的主目录，支持 `CODEX_HOME` 和 `CLAUDE_CONFIG_DIR`。如果 IDE 使用另一个用户，可以像例子中那样指定主目录。Docker 执行用户需要有读取权限。
- 看板用 `docker exec -i` 在容器中运行同一份只读解析程序，无需往容器里安装看板或复制日志。只连接你信任的容器。
- 容器未运行或缺少 Python 时，点右上角“数据源”可以看到提示。来源恢复后，下次刷新会重新载入会话。

### 读取挂载目录

如果日志已经以目录形式挂载到运行看板的环境，可直接指定包含 `.codex` 或 `.claude` 的主目录。支持多个 `--home`，可与 `--docker` 混用。

```bash
python3 scripts/session_board --home web-dev=/mnt/web-dev
```

如果看板本身运行在开发容器内，只能直接看到容器内可读的文件。通过 IDE 将容器内的 8765 端口转发到本机回环地址即可浏览。要读取宿主机日志，可将其会话目录只读挂载到上述目录结构，或直接在宿主机运行单文件版。

## 从浏览器跳转到 VS Code

在 VS Code 桌面版打开对应项目，确保目标环境已安装并启用 Codex 或 Claude Code 扩展。**点击会话行**，直接跳转到对应扩展的聊天历史。会话行右侧的图标用于编辑子功能描述和备注、复制 VS Code 链接、复制会话 ID 和移动到功能。选择左侧功能后，在列表顶部点击「添加事项」，点击已有事项可修改文字和备注。多选模式下点击会话只切换选中状态。

宿主机和开发容器各有自己的会话目录。若同时打开多个窗口，先聚焦目标项目的 VS Code 窗口，再回到浏览器点击链接。查看容器内的会话时，先连接到对应的 Dev Container。[VS Code 的链接处理机制](https://code.visualstudio.com/api/references/vscode-api#window.registerUriHandler)会把链接交给最上层的 VS Code 窗口。链接本身不会连接 Docker 或切换工作区。

链接仅携带扩展路由和原生会话 ID。Codex 使用 `vscode://openai.chatgpt/local/<id>`，Claude Code 使用 `vscode://anthropic.claude-code/open?session=<id>`。如果浏览器拦截外部协议，可复制链接并在本机终端执行 `code --open-url '粘贴链接到这里'`。缺少可用原生 ID 的记录标为“无有效 ID”，仍可归组。

## 按功能整理

1. 点击“多选”，在不同工具、环境或搜索结果中勾选相关会话。
2. 点击“移动到”，选择已有功能或“新建功能并移入”。也可把一条或多条会话拖到左侧功能名上。
3. 在“全部会话”里点击“按功能”切换功能分组和时间排序。点击分组标题可折叠，点击侧栏功能可只看该功能。搜索支持标题、项目路径、分支、模型、来源和会话 ID。
4. 点击会话行右侧的文件夹图标可更换归属，选“未分组”即可移出。左侧功能名旁的“…”可改名或删除功能。每条会话只属于一个功能，删除功能后原对话仍保留。

## SQLite 分组存储

默认数据库是运行看板用户目录下的 `~/.local/share/session-board/board.db`。使用 `--data-dir` 可以更换目录。在容器里运行时，请将这个目录挂载到宿主机或持久卷，以便重建容器后继续使用分组。

- 第一次初始化时，若同目录有旧版 `groups.json`，看板会一次性导入分组、顺序、会话归属和版本号，保留原文件。请先退出旧版再升级，后续修改只写入 SQLite。
- 导入遇到格式错误或重复归属时，看板会停止启动并回滚本次导入。修复旧文件后可重新启动。已初始化的数据库即使清空所有分组，也不会再次导入旧文件。
- 多个窗口或进程可以共享同一个本地数据库。若有其他窗口先保存了修改，当前操作会提示版本冲突，刷新后可重试。
- 备份或迁移时，请先退出使用该目录的所有看板进程，再复制 `board.db`。迁移到新环境时，将文件放到目标数据目录后启动看板。

数据库仅存储以下信息。

| 表 | 内容 |
| --- | --- |
| `features` | 功能 ID、名称、显示顺序 |
| `feature_sessions` | 会话标识（工具名和会话 ID）、所属功能 ID、组内顺序 |
| `session_notes` | 会话标识、自定义子功能描述和备注 |
| `feature_items` | 独立事项 ID、功能 ID、文字、备注、完成状态 |
| `board_state` | 分组数据版本号 |

## 网页版数据范围

- 读取 `~/.codex/sessions/**/*.jsonl`、可用的 `~/.codex/session_index.jsonl` 和 `~/.claude/projects/*/*.jsonl`。看板只展示主会话的标题和元数据，不提供消息正文接口。缺少标题时，使用首条用户消息的第一行作为标题，最长 160 个字符。已归档的 Codex 会话不在扫描范围内。
- 页面可见时约每 10 秒检查一次。时间基于日志文件的最后修改时间。相同工具和会话 ID 在多个来源出现时合并显示，以最近修改的副本为准。
- 看板仅在内存中缓存会话列表、标题、项目路径、分支、来源和模型等信息，不将它们或对话正文写入 SQLite。
- 仅监听 `127.0.0.1`，没有登录验证。同机可访问该端口的其他进程也能读取会话列表、备注和事项。请在可信的个人环境使用，避免公开转发端口。看板不修改原日志，不调用模型，不加载外部网页资源。

## 验证与打包

在仓库根目录运行以下命令。打包生成的单文件可以复制到宿主机的任意目录。

```bash
python3 -m unittest scripts.tests.test_session_board
python3 -m zipapp scripts/session_board -c -o /tmp/session-board.pyz
python3 /tmp/session-board.pyz
```

### 构建并验证 VS Code 扩展

在仓库根目录执行以下命令。打包时使用 Node.js 24、npm 和 Python 3.9+。生成的 VSIX 自带读取程序，运行时使用 VS Code 自带的 Node.js 和当前环境的 Python。

```bash
python3.11 vscode/build.py
node --test vscode/*.test.js
mkdir -p dist
cd vscode
npx --yes --ignore-scripts --package=@vscode/vsce@4.1.1 vsce package \
  --no-dependencies --allow-missing-repository --skip-license \
  --out ../dist/session-board.vsix
```
