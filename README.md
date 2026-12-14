# 本地会话看板

在浏览器里整理 Codex 和 Claude Code 会话，点击会话直接在 VS Code 中查看历史。看板是独立的 Python 3.9+ 工具，使用标准库中的 sqlite3，无需启动业务服务或单独的数据库服务。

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

## 在 VS Code 里看聊天记录

在 VS Code 桌面版打开对应项目，确保目标环境已安装并启用 Codex 或 Claude Code 扩展。**点击会话行**，直接跳转到对应扩展的聊天历史。会话行右侧的三个图标分别用于复制 VS Code 链接、复制会话 ID 和移动到功能。多选模式下点击会话只切换选中状态。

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
| `board_state` | 分组数据版本号 |

## 数据范围

- 读取 `~/.codex/sessions/**/*.jsonl`、可用的 `~/.codex/session_index.jsonl` 和 `~/.claude/projects/*/*.jsonl`。看板只展示主会话的标题和元数据，不提供消息正文接口。缺少标题时，使用首条用户消息的第一行作为标题，最长 160 个字符。已归档的 Codex 会话不在扫描范围内。
- 页面可见时约每 10 秒检查一次。时间基于日志文件的最后修改时间。相同工具和会话 ID 在多个来源出现时合并显示，以最近修改的副本为准。
- 看板仅在内存中缓存会话列表、标题、项目路径、分支、来源和模型等信息，不将它们或对话正文写入 SQLite。
- 仅监听 `127.0.0.1`，没有登录验证。同机可访问该端口的其他进程也能读取会话列表。请在可信的个人环境使用，避免公开转发端口。看板不修改原日志，不调用模型，不加载外部网页资源。

## 验证与打包

在仓库根目录运行以下命令。打包生成的单文件可以复制到宿主机的任意目录。

```bash
python3 -m unittest scripts.tests.test_session_board
python3 -m zipapp scripts/session_board -c -o /tmp/session-board.pyz
python3 /tmp/session-board.pyz
```
