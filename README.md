<h1 align="center">📦 dsh-scratch-workspace</h1>

<p align="center">
  DeepSeek Harness (DSH) 会话级工作目录隔离与空目录自动清理插件
</p>

<p align="center">
  <img alt="DSH Plugin" src="https://img.shields.io/badge/DSH-Plugin-4c6ef5?style=flat-square" />
  <img alt="Node.js 22+" src="https://img.shields.io/badge/Node.js-22%2B-339933?style=flat-square&logo=node.js&logoColor=white" />
  <img alt="Cordis" src="https://img.shields.io/badge/Cordis-Ready-blueviolet?style=flat-square" />
  <a href="LICENSE"><img alt="MIT License" src="https://img.shields.io/badge/License-MIT-yellow?style=flat-square" /></a>
</p>

<p align="center">
  <strong>简体中文</strong> · <a href="README_EN.md">English</a>
</p>

> [!IMPORTANT]
> **本插件为隔离工作区中的每个新会话分配独立的 `session-<id>` 工作目录，让并行会话不再互相覆盖文件，同时保持会话在侧边栏归属原工作区，并自动回收空的废弃目录。**
>
> 在 DSH 默认的「工作区写入」（`workspace-write`）权限下，这个工作目录同时就是会话的写入边界（详见[与 DSH 沙箱的关系](#与-dsh-沙箱的关系)）。

---

## 插件用途

在 DeepSeek Harness 中同时运行多个会话、或在默认工作区即兴提问时，常见三类问题：

1. **文件相互覆盖**：同一工作区的所有会话共享同一个工作目录，并行运行的 Agent 会覆盖彼此产出的代码或临时脚本。
2. **旧补丁随 DSH 升级失效**：早期方案（如 `dsh-session-isolation`）依赖 DSH 0.1.x 的内部函数 `sessionPath`，升级到 0.2.x 后会报错。
3. **空目录残留**：每个即兴会话都会留下目录，没有回收机制。

### 方案对比

| 评估维度 | 原生 DSH | 早期补丁 (`dsh-session-isolation`) | dsh-scratch-workspace (本插件) |
| :--- | :--- | :--- | :--- |
| **会话工作目录** | 同一工作区共享一个目录 | 独立 `session-<id>` 子目录 | **独立 `session-<id>` 子目录；`workspace-write` 下即写入边界** |
| **DSH 版本兼容** | — | 依赖 0.1.x 的 `sessionPath` | **适配与验证目标为 DSH desktop 0.4.0-rc.2（environment 目录模型）；旧版 `candidateMatches` / `sessionPath` 回退保留但不受支持、未回归验证** |
| **侧边栏** | — | 校验失效时退化为未分组 | **会话归属原工作区** |
| **磁盘清理** | 无 | 无 | **删除/归档时回收空目录 + 定期回收空的废弃目录；含文件的目录永不删除** |
| **默认工作区** | 共享目录 | 需手动放置 `.dsh-isolate` | **默认自动隔离，可用 `/scratch disable` 关闭** |

---

## 效果一览

- 🚀 **并行会话互不覆盖**：多个会话同时在同一项目中工作，各自的产物落在自己的目录里。
- 📂 **侧边栏保持归组**：会话仍显示在所属工作区下。
- 🧹 **空目录自动回收**：没有产生任何文件的废弃会话目录会被清理；有内容的目录只会记录日志，绝不删除。

| 侧边栏原生聚合 (DSH 界面) | 目录隔离 (Finder 真实目录) |
| :---: | :---: |
| <img src="https://raw.githubusercontent.com/MDX-Tom/dsh-scratch-workspace/main/assets/02-sidebar-workspace-grouping.png" width="280" alt="侧边栏工作区归集效果" /> | <img src="https://raw.githubusercontent.com/MDX-Tom/dsh-scratch-workspace/main/assets/01-finder-isolated-folders.png" width="280" alt="Finder 目录隔离效果" /> |
| **侧边栏归组**：会话完整归属原工作区 | **目录隔离**：每个会话一个 `session-<标题>-<ID>` 子目录，标题确定后自动改名（可关闭） |

| 交互式斜杠指令 (Slash Command) | 状态卡片 (/scratch) |
| :---: | :---: |
| <img src="https://raw.githubusercontent.com/MDX-Tom/dsh-scratch-workspace/main/assets/03-slash-command-menu.png" width="240" alt="斜杠指令菜单" /><br/><br/><img src="https://raw.githubusercontent.com/MDX-Tom/dsh-scratch-workspace/main/assets/04-slash-command-args.png" width="240" alt="子命令提示" /> | <img src="https://raw.githubusercontent.com/MDX-Tom/dsh-scratch-workspace/main/assets/05-scratch-status-card.png" width="580" alt="状态卡片" /> |
| 输入 `/scratch` 自动补全，支持 `status`、`enable`、`disable` 与 `gc` | 显示所属工作区、隔离状态与当前会话目录 |

---

## 与 DSH 沙箱的关系

本插件本身**不拦截**任何文件读写，它做的是把会话的**工作目录**换成独立子目录。是否真正限制写入，由 DSH 自带的沙箱决定。以下内容基于 DSH 0.4.0-rc.2 安装包内置的 `@deepseek-ai/dsh-fs-sandbox`、`@deepseek-ai/dsh-sandbox-policy` 和 `@deepseek-ai/dsh-base` 组合：

- DSH 默认组合包含 `dsh-sandbox-policy`（默认模式 `workspace-write`，可用环境变量 `DSH_PERMISSION_MODE` 覆盖）、`dsh-fs-sandbox`（文件工具）和 `dsh-bash-sandbox`（macOS 上用 Seatbelt）。
- 沙箱的「工作区根」就是**会话的工作目录**（由 working-directory 服务给出），工作目录移动时边界随之移动。
- 各权限模式下的效果：

| 权限模式 | 写入范围 | 读取 | 本插件的效果 |
| :--- | :--- | :--- | :--- |
| `workspace-write`（默认） | 只能写入会话工作目录、平台临时目录（`/tmp`、`os.tmpdir()`）和显式授权的额外可写目录 | 不受限 | **子目录就是写入边界**：母工作区的文件可读但不可写，越界写入返回 `FS_SANDBOX_DENIED`，模型会收到同轮次申请提权的提示 |
| `read-only` | 不能写入 | 不受限 | 只改变工作目录 |
| `danger-full-access`（完全访问） | 不限制 | 不受限 | **只改变工作目录**，不提供写入隔离 |

> [!NOTE]
> DSH 文档说明，文件沙箱是「可信代码对模型路径做的策略检查，而非内核边界」；进程的内核级隔离由 bash 沙箱负责。另外，用户一旦批准提权，单次调用可以写到工作目录之外。

---

## 架构与技术原理

```mermaid
flowchart LR
    Create["新建会话"] --> Check{"工作区是否隔离?"}
    Check -- 否 --> Native["原生创建流程"]
    Check -- 是 --> Alloc["分配 session-xxx 子目录"]
    Alloc --> Redirect["以 cwd 创建会话后按 id attach<br/>(不覆盖 environment / Workspace 路径)"] --> Compat["注册表适配<br/>会话归属原工作区"]
    Compat --> Ready["会话在子目录中工作"] -. 删除/归档/定期 .-> GC["回收空目录"]
```

### 核心机制

1. **会话工作目录**：在隔离工作区中为新会话创建 `session-<shortId>` 子目录。DSH 0.4 下通过公开的 `cwd` 分支创建会话（`sessionController.create({ cwd, sessionId, ... })`，不传 `workspaceId`），随后调用 `workspace.attachSession(sessionId)` 按 id 归属到原工作区；全程不覆盖 `environments.mainDirectory()`、不改写 Workspace 路径或持久化 environment 记录。空白会话复用时如遇目录冲突，改为生成新的会话 ID。
2. **注册表适配**：
   - DSH 0.4：会话归属按 id 记录，不再依赖目录索引；包装 `archiveSession`、`archiveAllSessions`、`deleteSession`，在归档/删除后回收空会话目录。
   - DSH 0.2–0.3：保留 `candidateMatches(id, path)` 目录映射回退；DSH 0.1 的 `sessionPath(id)` / `rememberSessionPath(id, path)` 回退同样保留。
3. **磁盘清理**：
   - **删除/归档时**：只回收该会话**为空**的 `session-…` 目录，且该目录必须严格位于隔离工作区内部；工作区根目录本身永远不会被删除。
   - **定期（启动 10 秒后，之后每 30 分钟）**：回收超过 5 分钟宽限期的空目录；含文件的孤儿目录（超过 24 小时）只记录 warn 日志，**不删除**。
   - **改名残留合并**：标题改名后旧路径如被重新创建，其内容会合并进新目录；同名文件以 `.conflict-<时间戳>` 名并存，**绝不覆盖或丢弃**，旧目录只有真正清空后才会删除。
4. **目录归属保护**：每个会话目录在内存中只绑定一个属主会话；标题改名、路径改写、GC 与归档清理都会先校验归属，不会移动或删除其他会话的目录。子代理继承父会话目录，但不能改名或删除它。
5. **DSH 兼容与旧会话恢复**：
   - 通过工作区默认环境的不可变记录读取主目录：`workspaceRegistry.environments.get(defaultEnvironmentId).resources[0].path`，回退到 `mainDirectory()`（0.4 已移除 `Workspace.path`）。
   - 使用 `ctx[Symbol.for('cordis.root')]` 解析根上下文（Cordis 4 中读取 `ctx.root` 会抛错）。
- 按宿主能力选择目录事件：0.3+ 记录 `workspace-root/change`，更早版本记录 `working-directory/change`。
- 旧会话按「会话日志 → 目录名短 ID → 父会话目录 → 新建目录」顺序找回目录。
- DSH 0.4.0-rc.2 的会话环境面板读取会话列表快照中的创建目录。客户端会监听 DSH 会话列表中的任何标题变化（首次自动命名、手动改名与连续多次改名），并在启动时做一次列表对账；标题变化后刷新列表，并延迟再拉取一次，以覆盖改名刚完成的竞争窗口。HTTP/HTTPS 浏览器部署下，插件还会通过 `/scratch-workspace/events`（SSE）发出 `session-renamed` 事件立即触发这次刷新。刷新后列表投影返回真实的新目录，避免把仍存在的会话目录误标为“不可用”。桌面版通过 `dsh-app://` 加载界面且不桥接 `EventSource`，因此以会话列表监听路径为准；该路径不依赖目录名模式，多次改名不会漏检。
6. **有效状态与文案**：设置页/命令区分“已写入标记”“已启用（等待新会话验证）”“已开启·已验证”。只有插件 hook 就绪、roots 命中且最近一次隔离会话创建经实际 `workingDirectory.get`/header cwd 校验通过，才把工作区记为“已验证”；slash 命令不再仅凭磁盘 marker 报成功。

> [!WARNING]
> **已知限制**：插件依赖 DSH 的多个内部/半公开结构（`workspaceRegistry.environments`、会话生命周期方法、`sessionController.create` 的 `cwd` 分支、`webServer.exact` 等）。0.4 下不再覆盖 environment/Workspace 路径，但实现仍可能随 DSH 大版本升级而需要调整；旧版（0.1–0.3）回退路径保留但不受支持且未回归验证。`scan()` 在 redirect 窗口内有代际校验，窗口结束后会重扫；若宿主外部直接改写注册表而不触发本插件可见的 `domain/changed`，状态可能延迟到下次扫描/刷新。

---

## 安装与使用

### 方式一：从 npm 安装（推荐）

```bash
dsh plugin add dsh-scratch-workspace
# 或者通过 pnpm
pnpm add dsh-scratch-workspace
```

### 方式二：通过 Git URL 安装

```bash
dsh plugin --profile desktop add https://github.com/MDX-Tom/dsh-scratch-workspace.git
```

### 方式三：从本地源码链接安装（开发调试）

在 DeepSeek Harness 所在配置 Profile 中添加本插件依赖（例如 `~/.dsh/profiles/desktop`）：

```bash
# 1. 链接到你的 DSH Profile
cd ~/.dsh/profiles/desktop
pnpm add "link:/path/to/dsh-scratch-workspace"

# 2. 将 "dsh-scratch-workspace" 添加到 package.json 中的 dsh.profile.bundles 列表

# 3. 重启 DeepSeek Harness
```

### 配置项

在 Profile 的 `cordis.patch.yml` 中可以为插件传入配置：

```yaml
- id: scratch-workspace
  name: dsh-scratch-workspace
  config:
    renameByTitle: false   # 默认 true：会话获得标题后把目录改名为 session-<标题>-<ID>
```

> [!TIP]
> 标题改名会移动**正在运行**的会话目录（插件会同步工作目录并合并改名期间写入旧路径的文件）。如果你的工作流对绝对路径敏感，建议设为 `false`。

---

## 开启与控制隔离

1. **对话内 Slash 命令（新对话与已有对话均可用）**：
   在聊天输入框（含空白新对话 Hero 页）键入 `/scratch` 或别名 `/isolate`：
   - 直接点选 `/scratch` 或敲 `/scratch` 回车：弹出选择框，可查看状态、切换**当前**工作区隔离或执行清理（无法识别当前工作区时只列出全部工作区，不会猜测）
   - `/scratch status`：查看所属工作区、隔离状态与当前会话目录（空白新对话会在输入框上方显示回显卡片）
   - `/scratch enable`：为当前工作区开启隔离（写入 `.dsh-isolate` 标记；目录必须已存在）
   - `/scratch disable`：关闭隔离。默认工作区会写入 `.dsh-isolate-off` 来关闭自动隔离
   - `/scratch gc`：立即回收空的废弃会话目录
2. **目录标记文件**：
   - **普通工作区**：根目录下的 `.dsh-isolate` 文件即开关，随目录与代码仓库移动。
   - **默认工作区 (`default-workspace`)**：无需标记即自动隔离；存在 `.dsh-isolate-off` 时关闭。
3. **Agent 工具 (`session_isolation`)**：
   - `action: "status"`：查看目录隔离状态（默认工作区的自动隔离也会如实报告）
   - `action: "enable"` / `"disable"`：**只接受已注册的工作区目录**，不会创建任何目录
   - `action: "list"`：列出已隔离目录
   - `action: "gc"`：回收空的废弃会话目录
   - 相对路径按调用会话的工作目录解析
4. **设置页**：**设置 → 插件 → 工作区隔离与清理** 对应插件行的配置页（DSH 0.4 的 `plugins.row.config` 入口），可逐个工作区开关隔离并手动清理（窗口重新获得焦点时刷新，不轮询）。

---

## 运行自动化测试

本插件使用 Node.js 原生 `node:test`，零第三方依赖：

```bash
cd dsh-scratch-workspace
npm test
```

版本变更见 [CHANGELOG.md](CHANGELOG.md)。

---

## License

[MIT](LICENSE)
