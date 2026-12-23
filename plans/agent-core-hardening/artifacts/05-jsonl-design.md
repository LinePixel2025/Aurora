# 阶段 5 · 会话存储 v8（JSONL）设计定稿

> 决策依据：`decisions.md` D-03。实现版本：`SESSION_FILE_VERSION = 8`。

## 1. 文件格式

- 会话目录保持 `<userData>/sessions/`，每个会话切成文件
  `<sessionId>.jsonl`；`sessionFilePath()` 返回该路径。
- 每行是一个完整 JSON 对象，UTF-8、单行、以 `\n` 结束：

  | `type` | 载荷 | 说明 |
  | --- | --- | --- |
  | `header` | `version: 8, sessionId, createdAt` | 必须第一行且唯一 |
  | `message` | `message: StoredMessage` | 每追加一条消息写一行 |
  | `meta` | `meta, asks` | 当前小对象的完整快照；加载时最后一条生效 |
  | `compact` | `reasons: string[]` | 审计上下文，可省略；加载不依赖它 |

  不把消息内容拆成“新增/修改”两类。`updateToolCall()` 通过 meta 中的
  `toolUpdates: Record<messageId, StoredToolCall[]>` 覆盖消息中的旧快照；这避免为一次
  状态更新重写整份历史。下一次 compaction 把覆盖合并进 `message` 行并清空覆盖表。
- 对外仍只暴露 `StoredMessage[]`；`toolUpdates` 是内部持久化字段，不进入
  `rendererHistory` / Center 回放。
- `asks` 随 `meta` 行写最新快照。它是最多 50 条的小数组，避免另造一种记录。

## 2. 写入与可见性

- `append()`：同步更新内存，排队后只追加一个 `message` 行；首次创建一个文件时先追加
  `header`。后续 compaction 才允许整文件原子重写。
- meta 变更：排队后追加一个合并后的 `meta` 行，写最新 `meta` + `asks` + tool 覆盖表。
- 每个会话的磁盘队列严格串行；同一批脏状态合并成一次追加。成功后才清除对应版本；
  期间的新变更保留 dirty，下一轮继续写，失败则重新点亮 dirty 并沿用 `onWriteError`。
- `await store.setXxx()` 以及 `flush()` 返回时，调用触发所产生的最新状态已经落盘；
  `append()` 保持原有 300ms 防抖，因此“返回即可被同进程读取”，不额外保证即时落盘。
- 摘要缓存 / `.summary-index` 仍由写后刷新；摘要索引只读小文件，不遍历会话正文。

## 3. 读取与崩溃恢复

- 顺序读取文件，忽略空行。末尾不完整或非法 JSON 只丢弃该行并记 `warn`；中间的坏行
  同样跳过，但不阻止后续合法行恢复。`header` 缺失 / 版本不符时走备份重建。
- 没有 `.jsonl` 时先查旧 `<sessionId>.json`。旧 v7 JSON 完整解析并校验后：
  1. 生成 v8 `.jsonl` 临时内容并原子写；
  2. 回读校验消息 / meta / asks 等价；
  3. 旧文件**原位保留**，不改名、不覆盖；
  4. 后续读取 `.jsonl`。回退到 v7 时直接读取原 `<sessionId>.json`。
- 迁移失败不删除旧文件，不把会话标成 loaded；下一次访问重试。备份沿用至多 3 份的
  清理口径。
- 损坏头 / 旧 JSON 的备份名用 `<sessionId>.corrupt-<ts>.<ext>`，不覆盖唯一可恢复副本。

## 4. Compaction

- 常量阈值：文件超过 8 MiB 或日志行数超过 `max(4000, maxMessages * 2)` 时，在成功 append
  后触发。阈值留作构造选项供测试缩短。
- 先生成 `header + 当前有效 messages + 最后 meta + compact` 到唯一临时文件，回读校验后
  rename 原子替换。rename 前旧文件始终保留，崩溃最坏重试 compaction。
- compaction 不截断消息。2000 条上限仍只在 `append()` 处按现有
  `truncateHistory(..., maxMessages)` 口径生效，并保留工具配对不变量。

## 5. 环形上限告知

- 每次真正丢弃最旧消息时，内存 `SessionMeta.historyLimit` 记录
  `{ maxMessages, droppedMessages, firstDroppedAt, lastDroppedAt }`，写一条 meta 日志并记
  `warn`。
- `SessionMeta.historyLimit` 是对外安全的小元数据；桌面会话视图显示“仅保留最近 N 条，
  较早的 M 条已移出上下文”，Center 继续忽略未知字段。消息内容不进入提示文案。
- 旧 v7 文件即使已经小于上限，也无法找回过去静默丢弃的条数；迁移不伪造该计数。

## 6. 验收矩阵

- append-only：一条消息只追加一行，不调用整文件写；重启重读与内存等价。
- 半行：截断最后一条 JSON 后加载其余数据；保留告警。
- compaction：达到行数 / 字节阈值后原子紧凑，内容与工具状态保持等价。
- 迁移：v7 → v8 回读等价、旧文件保留；任一步失败可重试且不丢数据。
- 回滚：v7 实例仍可读取 `v7-backup.json` 的原内容。
- 上限：触顶只丢最旧消息、保留工具配对，并记录 meta + warn。
- 并发：同一会话 cross-await 的 append / meta 更新串行，最终文件顺序与内存一致。
- 性能：以改造前 v7 为基线记录 1000 会话列表、单大会话 append 耗时与文件体积；
  性能结果只描述本机实测，不作为跨机器绝对阈值。
