# 插件提交前检查清单

## 清单

- [ ] `manifest.json` 在包根，≤ 64 KB，JSON 合法
- [ ] `id` 反向域名、全小写、≤ 40，不含保留段（`aurora / builtin / plugin / mcp / skill / system / core`）
- [ ] `version` 为 `x.y.z`；`apiVersion: 1`；`activation` 只用 `startup` / `lazy`
- [ ] `permissions` 覆盖所有贡献，且没有多余权限；`net.private` 同时声明 `net`
- [ ] `main` 入口存在且在包内
- [ ] 工具 ≤ 32，名称合法，最终名 `plugin.<id>.<name>` ≤ 64，参数是 `type: "object"`（≤ 64 KB）
- [ ] 命令 ≤ 32，名称不与内置命令重名（new / clear / init / compact / subagents / settings / stop）
- [ ] 自动化动作 / 事件各 ≤ 16，名称与标题合法，动作字段 key 不重复
- [ ] 面板 ≤ 8，`schema` / `entry` 二选一，引用文件存在
- [ ] 小组件 ≤ 4，`slot` 正确；提示条只有 `schema`、没有 `defaultSize`
- [ ] 临时对话框 ≤ 4，`schema` / `entry` 二选一，引用文件存在；`defaultSize` 在 320–900 × 160–800 之间
- [ ] 桌面小组件若声明窗口层级 / 材质：`windowLevel` 取 `floating`（默认）/ `normal` / `desktop`，
      `windowMaterial` 取 `none`（默认）/ `acrylic`（兼容旧清单，宿主忽略；外观跟随 `appearance.liquidGlass`）；
      提示条不得声明非默认值
- [ ] `hideCloseButton` 必须是布尔值；提示条不得声明 `true`
- [ ] 用到 `windowLevel` / `windowMaterial` / `hideCloseButton` 时，`minAuroraVersion` 已设为支持它们的宿主版本
- [ ] 图标在 `PLUGIN_PANEL_ICONS` 白名单内（不在白名单会**安装失败**，不是回落）
- [ ] 主题 ≤ 8，令牌 ≤ 64；只覆盖表面 / 文字 / 边框 / 圆角 / 状态色，颜色 / 长度格式合法
- [ ] 配置字段 ≤ 32，key 不重复；`select` 必须有非空 `options` 且默认值是字符串
- [ ] `events` 只订阅宿主白名单事件，且声明了 `events` 权限
- [ ] 所有路径都是包内相对路径，没有 `..`、盘符、UNC、绝对路径

## 声明式界面

- [ ] 只用白名单节点；`image.src` 是包内相对路径且文件存在
- [ ] 节点 ≤ 500、深度 ≤ 20、整份 JSON ≤ 256 KB、单节点 children ≤ 50
- [ ] `select.options` 非空且每项有 value / label；`table.columns` / `rows` 形状正确
- [ ] 按钮 `action.method` 在处理器里真的实现了；`action.params` ≤ 8 KB
- [ ] 输入控件 `bind` 的值从 `params.values[bind]` 读取

## 运行期

- [ ] 工具返回 `{ content, isError?, summary? }`，content 只有文本且 ≤ 100 KB
- [ ] 长任务监听 `ctx.signal`；超时由清单 `timeoutMs` 或宿主默认兜底
- [ ] 存储键合法（`[a-zA-Z0-9_.:-]{1,128}`），单值 ≤ 256 KB、总量 ≤ 5 MB
- [ ] 网络只经 `ctx.net.fetch`；私网访问同时声明 `net.private`
- [ ] 推送目标都在清单内；事件名合法；payload ≤ 64 KB；频率 ≤ 20/s
- [ ] `invokePanel` / `invokeWidget` 处理 `method === 'event'` 并返回新 schema
- [ ] 进度卡：`ctx.progress.start` 后持续 `update`，完成 / 失败 / 取消都调 `finish`；用户关闭后停止更新；
      用到它时 `minAuroraVersion` ≥ `0.8.9`
- [ ] 文件传输：用到 `ctx.transfer` 时声明 `transfer` 权限，`minAuroraVersion` ≥ `0.9.1`；
      `cancel` / `clear` 是破坏性操作（宿主不再二次确认）；`path` 是本机绝对路径；
      订阅 `transfer.progress` / `transfer.completed` 同样需要 `transfer` 权限
- [ ] 临时对话框：`ctx.ui.openDialog` 只有声明过的 `dialogId`；页面型在 `invokeDialog` 里返回 `{ close: true }`
      才会关闭；`submitted: false` 的取消路径不保存数据
- [ ] 页面只有 `window.auroraPlugin`，无内联脚本 / 外部 CDN / `fetch`

## 安全与文案

- [ ] 不读取 / 外发 Aurora 凭据与用户文件
- [ ] 有副作用的动作走 confirm（工具默认；按钮可用 `action.confirm`）
- [ ] README / 安装说明写明：插件不是 OS 沙箱，安装即信任
- [ ] 没有宣称「沙箱隔离」「不会访问文件系统」等不实描述

## 验证与打包

- [ ] `node <工具包>/tools/check-plugin.mjs <插件目录>` 退出码 0（warning 已逐条确认）
- [ ] （在 Aurora 源码环境）`node scripts/verify-plugin.mjs <目录|zip>` 通过
- [ ] `node <工具包>/tools/pack-plugin.mjs <插件目录>` 成功产出 zip（包根是 `manifest.json`）
- [ ] 真机安装：设置 → 插件 → 开发 / 安装插件包，状态为「运行中」
- [ ] 面板、桌面小组件、提示条小组件、推送刷新各试一次；桌面 widget 的层级 / 固定 / 缩放正常，`appearance.glass` 不影响小组件，`appearance.liquidGlass` 能切换玻璃 / 实色
- [ ] 页面型桌面 widget 的页面根背景透明，开启液态玻璃时宿主透镜可见，关闭后恢复宿主实色卡片
- [ ] 临时对话框：声明式能键入文字并「确定」拿到 values；页面型能提交并关闭；取消 / × 后窗口消失，插件不保存数据
- [ ] 停用 / 卸载后对应小组件窗口与面板正确关闭
