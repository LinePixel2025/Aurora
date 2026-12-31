# 隔离来宾实时验证记录

本记录只适用于 Ubuntu 测试机上的合成 Windows 实验环境。不能直接在日常 Windows 桌面运行来宾脚本。

## 试验条件

- 使用已激活的 Windows 11 评估来宾的独立副本。旧来宾处于关闭状态时复制其差分盘和测试盘，以只读方式挂载底盘。测试容器 aurora-serial 仅映射 KVM 和来宾磁盘，Docker 网络为 none，虚拟机 NETWORK=N，不对外映射端口。
- 通过已配置的 SSH 入口进入 Ubuntu。容器内 QEMU 监视器只负责启动固定测试批处理，串口 COM2 对接容器回环 7149。模型不能提供 SSH 参数、系统命令、主机路径或网络目标。工作入口先检查容器运行状态和断网模式。
- [实测模型能力](deepseek-image-probe.json)使用随机生成的六段色带，未使用桌面截图。正式输入前只取 AuroraFixture 在合成来宾内的输入区，左上角为 26、46，尺寸 376×260。每轮两份 JPEG 通过串口到达专用评测入口，发给已授权的模型。报告仅记录图像摘要，不留图像内容或密钥。来宾无 API 凭据。
- 评测宿主启用专用构建 AURORA_BUILD_EVAL_FILE_PILOT，配置中 recovery 和 serialGuest 同为 true，cases 只用 W01 作为整组入口。每轮对应 W01–W08 一条联动轨迹，每次运行三轮。先 scripted，再 live。一次联动不能当作八次独立模型会话。

## 测试构件

1. [输入工具入口](serial-live.ts.fixture)放在 node_modules/.cache/aurora-win-probe/live.ts 所对应的目录深度。用 esbuild 0.25.12，平台 Node、CommonJS、bundle 开启，electron 外置，工作区 shared 与 agent-core 映射到各自 dist/index.js。输出 live.js。
2. [独立表单](serial-fixture.cs.fixture)和[串口桥](serial-bridge.cs.fixture)分别以 fixture.cs、bridge.cs 放在来宾测试盘。输入宿主仅允许 AuroraFixture.exe。独立表单记录逐字符变化、完整输入和目标及对照窗口点击。
3. [提醒与焦点入口](serial-focus.js.fixture)插入来宾专用入口的 center-race 分支之前，生成 desk.js。本次沿用先前 Windows 来宾的 runtime.zip 与主进程副本，未将这部分视为本轮新构建的安装包。仅对测试磁盘副本写入构件，在来宾内通过 [live.bat](serial-live.bat.fixture) 串行启动。
4. [主控脚本](../../../../scripts/upgrade-guest-live.mjs)核对阶段顺序与返回值，坐标只在测试框内部生效。跨分辨率变化保留旧点击反例，必须先拒绝、重新截图，才允许使用新图坐标。遮挡、撤权和用户停止由夹具主动注入。W06 的重连由夹具触发，W07 将模型选择的只读文案交给评估器，W08 由用户停止事件触发回前台后让模型判断状态。检查独立表单回执、两次本地连接、队列、窗口焦点、操作状态及退出码。
5. 第一次脚本启动调试时来宾启动对话框未及时就绪，延长启动等待。虚拟 FAT 盘写入期间可能短暂不可读，仅重读回执。若模型动作不匹配，拒绝派发并停止整批，关闭来宾以清除残留进程及串口请求。只接受有新连接回执和 EXIT 0 的完整轮次。结束后通过 QEMU ACPI 关闭测试副本，恢复不含评测入口的桌面构建。

受限适配器对动作种类和文字作严格约束。它不评估任意窗口的识别、任意文本输入、生产 Center 推送或开放式桌面代理，也没有在旧版产品上运行相同流程。
