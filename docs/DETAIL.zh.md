### 插件行为与核心机制

**dsh-scratch-workspace** 为 DeepSeek Harness (DSH) 中的每个新会话提供独立工作目录，并自动回收空的废弃目录：

- **会话工作目录**：在已开启隔离的工作区（或默认工作区）中，每个新会话都在专属的 `session-<id>` 子目录中工作。在 DSH 默认的 `workspace-write` 权限下，DSH 沙箱把写入限制在会话工作目录内，因此该子目录同时是写入边界：母工作区文件可读不可写。切换到「完全访问」（`danger-full-access`）时，插件只改变工作目录，不提供写入隔离。
- **侧边栏归组**：会话在侧边栏中仍归属于原工作区。
- **兼容层**：同时适配 DSH 0.2+ 的 `candidateMatches` 与 0.1 的 `sessionPath`，并处理空白会话复用时的目录冲突；开发与使用环境为 DSH desktop 0.3.0-rc.1。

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

- 插件依赖 DSH 的若干内部结构；创建会话的瞬间会临时改写 Workspace 实体的 `path`（同一工作区串行，结束后校验修复）。
- 文件沙箱是 DSH 的策略检查而非内核边界；用户批准提权后，单次调用可写到工作目录之外。

---

### 快捷指令

- `/scratch status`（或 `/isolate`）：查看所属工作区、隔离状态与会话目录。
- `/scratch enable`：为当前工作区开启隔离（创建 `.dsh-isolate`）。
- `/scratch disable`：关闭当前工作区隔离。
- `/scratch gc`：立即回收空的废弃会话目录。
