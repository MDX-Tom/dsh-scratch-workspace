### 插件行为与核心机制

**dsh-scratch-workspace** 为 DeepSeek Harness (DSH) 中的每个新会话提供独立工作目录，并自动回收空的废弃目录：

- **会话工作目录**：在已开启隔离的工作区（或默认工作区）中，每个新会话都在专属的 `session-<id>` 子目录中工作。在 DSH 默认的 `workspace-write` 权限下，DSH 沙箱把写入限制在会话工作目录内，因此该子目录同时是写入边界：母工作区文件可读不可写。切换到「完全访问」（`danger-full-access`）时，插件只改变工作目录，不提供写入隔离。
- **侧边栏归组**：会话在侧边栏中仍归属于原工作区。
- **兼容层**：DSH 0.4 通过工作区默认环境的不可变记录解析主目录；创建会话时先走公开 `cwd` 分支，再按 id `workspace.attachSession()`，不覆盖 environment 或 Workspace 路径。适配与验证目标为 DSH desktop 0.4.0-rc.2；0.2+ `candidateMatches` 与 0.1 `sessionPath` 回退保留但不受支持、未回归验证。0.4.0-rc.2 的会话环境面板读取会话列表快照中的创建目录：客户端监听会话列表中的任何标题变化（首次命名、手动改名、连续改名不依赖目录名模式），启动时对账一次，标题变化后刷新列表并延迟补拉一次以覆盖改名竞争窗口；HTTP/HTTPS 浏览器部署下还会收到 `/scratch-workspace/events` 的 `session-renamed` SSE 事件。桌面版通过 `dsh-app://` 加载界面且不桥接 EventSource，使用列表监听路径取得真实新目录。

---

### 磁盘清理机制

1. **删除/归档时**：只回收该会话**为空**的 `session-…` 目录（必须严格位于隔离工作区内部，工作区根目录永不删除）。
2. **定期清理**：启动 10 秒后执行一次，之后每 30 分钟一次，回收超过 5 分钟宽限期的空目录。
3. **含文件的孤儿目录**：超过 24 小时只记录 warn 日志，**永不删除**。
4. **改名残留合并**：同名文件以 `.conflict-<时间戳>` 名并存，绝不覆盖或丢弃。
5. **手动触发**：`/scratch gc` 或 `session_isolation` 工具的 `gc` 动作。

---

### 开关与配置

- `/scratch enable` / `/scratch disable`：开关当前工作区隔离。默认工作区通过 `.dsh-isolate-off` 标记关闭自动隔离。
- `session_isolation` 工具只能修改已注册的工作区，不会创建目录。
- 配置项 `renameByTitle`（默认 `true`）：会话获得标题后把目录改名为 `session-<标题>-<ID>`；在 Profile 的 `cordis.patch.yml` 中设为 `false` 可关闭。

---

### 已知限制

- 插件依赖 DSH 的若干内部/半公开结构（environment 记录、会话生命周期方法、`sessionController.create` 的 `cwd` 分支、`webServer.exact`）；0.4 下不重定向 environment/Workspace 路径，但大版本升级仍可能破坏兼容性。
- 设置页/命令区分“已写标记”“已启用（等待新会话验证）”“已验证”；只有实际隔离会话创建并确认 cwd 后才显示已验证，标记写入本身不再显示为已生效。
- 文件沙箱是 DSH 的策略检查而非内核边界；用户批准提权后，单次调用可写到工作目录之外。

---

### 快捷指令

- `/scratch status`（或 `/isolate`）：查看所属工作区、隔离状态与会话目录。
- `/scratch enable`：为当前工作区开启隔离（创建 `.dsh-isolate`）。
- `/scratch disable`：关闭当前工作区隔离。
- `/scratch gc`：立即回收空的废弃会话目录。
