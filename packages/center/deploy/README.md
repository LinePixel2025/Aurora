# Aurora Center 服务器部署（Docker）

`packages/center` 是纯 Node 程序（运行时依赖 `ws`、`fflate` 与 `openid-client`，另带 `@aurora/shared` 的两个常量），
本目录提供**离线容器化部署**方案：构建机打出自包含产物 → 上传服务器 → docker compose 启动，
服务器全程不需要访问 npm（适合国内云主机）。

> ⚠️ **镜像里的前端就是 `dist-web`**（`Dockerfile` 只 `COPY dist-web`，容器内不跑构建）。
> 少跑一次 `pnpm --filter @aurora/center build` 就会把一个**旧前端**打进镜像 —— 典型症状是
> 「客户端明明配了语音，网页上却没有麦克风 / 朗读按钮」（语音 UI 自 v0.3.2 才有）。
> 怀疑线上是旧包时，用 `pnpm --filter @aurora/center verify:web:status --server <url> --user <名>
> --password <密码>` 打印客户端的 `ClientStatus`（含 `voice`）：能力位是 `true` 而网页没有按钮，
> 就是网页包旧了。
>
> `docker-compose.yml` 的 `image:` tag 跟 **Center 自己的版本号**（`packages/center/package.json`，
> 当前 `0.9.8`，**不必与桌面端版本号相同**）走：更新 Center 先升那个版本号、同步换 tag，
> 别在同一 tag 上反复覆盖，否则排障时说不清线上跑的是哪一版。

## 0. Center 自身的更新口径（版本线独立）

- Center 版本号只认 `packages/center/package.json`，**不必与 Aurora 客户端相同**；
  更新时只升这个包的版本（不动 root / apps/desktop）。
- Center 更新**不创建 git tag、不上传 GitHub Releases** —— 「发布 tag / 发布双投 /
  release notes」那一套（docs/09 §7/§10、`scripts/release.mjs`）只约束**桌面安装包**，
  与本目录的部署流程无关。
- 完整更新流程就是：改代码 → `pnpm --filter @aurora/center build` → 按 §1 打包 →
  scp 上服务器 → `docker compose up -d --build`（数据在 `./data`，不受影响）。

## 1. 构建机：打部署包

```bash
# 仓库根目录执行；产物 dist / dist-web 必须新鲜
pnpm --filter @aurora/shared build
pnpm --filter @aurora/center build

OUT="$TEMP/aurora-center-deploy"
rm -rf "$OUT"
pnpm --filter @aurora/center deploy --prod --legacy "$OUT"
rm -rf "$OUT/src" "$OUT/web" "$OUT/verify" "$OUT/deploy" "$OUT/tsconfig.json" "$OUT/tsconfig.web.json" "$OUT/vite.config.ts"
cp packages/center/deploy/Dockerfile packages/center/deploy/docker-compose.yml "$OUT/"

tar -czf "$TEMP/aurora-center.tar.gz" -C "$OUT" .
```

> `pnpm deploy --legacy` 会把 workspace 依赖 `@aurora/shared`（连同其 dist）与
> 生产依赖一起落到 `OUT/node_modules`；zod 目前不在 center 运行路径上，可不带。
> 版本更新：改完代码重新打包，服务器上 `docker compose up -d --build` 即可（数据在 `./data`，不受影响）。

## 2. 服务器：上传并启动

```bash
scp "$TEMP/aurora-center.tar.gz" root@<服务器IP>:/opt/aurora-center/

# 服务器上
cd /opt/aurora-center
mkdir -p data && chown 1000:1000 data   # 容器以 node(uid 1000) 运行
tar -xzf aurora-center.tar.gz
AURORA_CENTER_PUBLIC_BASE_URL='https://<Center>/center' docker compose up -d --build
```

要启用官方模型，部署前设置一个稳定且不可丢失的主密钥，并在容器中透传：

```bash
export AURORA_CENTER_SECRET='至少 32 字节的随机值'
docker compose up -d
```

主密钥只用于加密上游 API Key；更换后旧密文不能自动解密，需在管理页重新填写。

## 3. 初始化与配对

```bash
# 首个管理员（强密码；也可不带 --admin-* 让 start 自动生成并打印一次性密码）
docker compose exec -T aurora-center node bin/aurora-center.js init \
  --data /data --admin-user admin --admin-password '<强密码>'
```

LineWeb 统一登录为可选功能。在 LineWeb 管理面板注册机密客户端，回调填写
`<AURORA_CENTER_PUBLIC_BASE_URL>/api/auth/lineweb/callback`，例如
`https://120.24.223.65/center/api/auth/lineweb/callback`。门户入口可填
`https://120.24.223.65/center/#/login`。为 Center 服务配置以下环境变量后重建容器：

- `AURORA_CENTER_LINEWEB_ISSUER`：LineWeb 面板提供的签发方，如 `https://120.24.223.65/oidc`。
- `AURORA_CENTER_LINEWEB_CLIENT_ID`：登记得到的客户端 ID。
- `AURORA_CENTER_LINEWEB_CLIENT_SECRET`：存入部署环境的服务端密钥。

绑定记录保存在 Center 数据目录的 `lineweb-links.json`，与 `users.json` 一起备份。
用户用 Center 原账号登录后，在工作台「账号」中输入当前密码并绑定。

Web 控制台：`https://<Center>/center/`（SPA hash 路由，`#/login` 登录 / 注册）。
迁移期旧端口只保留 HTTPS 跳转，不再作为 API / WebSocket 入口。

客户端接入（v0.2.2 起，**不需要任何令牌**）：用户在网页端注册 / 登录，桌面端
设置 → Aurora Center → 点「登录账户」走设备授权（或填账号密码直登）。

## 4. HTTPS 反向代理与子路径

- 容器只监听 `127.0.0.1:18787`；公网由同机 Caddy / OpenResty 终止 TLS，不要直接把
  `8787` 暴露到公网。`AURORA_CENTER_TRUST_PROXY=1` 只可在这种可信反代拓扑下开启。
- 使用统一公网基址，例如 `AURORA_CENTER_PUBLIC_BASE_URL=https://<host>/center`。服务端
  会把 pathname 注入 Web，并为设备确认、插件图标、文件传输与模型音频生成带前缀地址；
  未配置时保持根路径兼容。
- 反向代理需要去掉 `/center` 前缀后再转发，同时保留 HTTP / WebSocket Upgrade。Caddy
  示例：

  ```caddyfile
  redir /center /center/ 308
  handle_path /center/* {
      reverse_proxy 127.0.0.1:18787
  }
  ```

- 不再改写打包后的 JavaScript。前端与桌面端都从 `serverUrl` 保留 pathname，并只在
  Center 自己的 API 构造器上追加 `/api/...`；模型上游的 `/api/v1/...` 不受影响。
- 公网迁移验收至少覆盖：`/center/` 静态页、`/center/api/me` 的未登录 `401`、
  登录令牌、`/center/api/ws` 与 `/center/api/client` 的 WebSocket Upgrade、设备授权、
  文件上传 / 下载、插件图标与更新源 `latest.yml`。
- Center 可见全部远程会话明文（无端到端加密，docs/12 §11），勿在共享账户间使用。

### 切换顺序

1. 先部署支持 `AURORA_CENTER_PUBLIC_BASE_URL` 的 Center `0.9.2`，此时可保留旧 JavaScript
   改写器作为重叠兼容；新版 Web 构造器已对 `/api/` → `/center/api/` 改写做幂等处理。
2. 按上面清单验证新入口，再移除 bundle 文本改写，只保留去前缀转发与 WebSocket Upgrade。
3. 发布包含配置 v50 迁移的桌面版本；旧客户端仍只指向 `8787` 明文 WebSocket，不能依赖
   HTTP 308 自动恢复连接。发布新版本前保留旧入口跳转和网页手动下载路径。
4. 新桌面稳定后，旧端口只保留 HTTPS 308；不要把明文 WebSocket 长期转给新服务。

## 5. 常用运维

```bash
docker compose logs -f          # 启动日志（含一次性管理员口令，如走了自动 init）
docker compose restart          # 重启
docker compose down             # 停止（数据保留在 ./data）
docker compose exec -T aurora-center node bin/aurora-center.js status --data /data
```

`aurora-center update` 的 npm 自更新通道对本仓库**无效**（`@aurora/center` 是 private
包，不走 npm 发布）——更新一律按 §1 重新打包上传。

## 6. 桌面安装包发布双投

每次发布桌面客户端时，安装包、blockmap 与 `latest.yml` 必须同时上传：

1. GitHub Releases：`LinePixel2025/Aurora`（开源仓库自身）；
2. Aurora Center 更新源：管理网页 Release 卡、`aurora-center releases publish` 或
   `scripts/release.mjs --publish-center`。

两端必须来自**同一次打包产物**，不得分别重新打包。发布后检查：

```bash
curl -fsS https://<Center>/center/api/updates/latest.yml
curl -fsS -r 0-15 -o /dev/null -w '%{http_code}\n' \
  https://<Center>/center/api/updates/Aurora-Setup-<版本>.exe
```

第二个命令应返回 `206`。只上传 GitHub、Center 尚未更新时，客户端无法通过 Center 触发更新，
本次发布不视为完成。

**部署后核对资源限制**：Compose 中 `mem_limit: 256m`、`memswap_limit: 384m`，后者包含内存，最多额外使用 128 MiB Swap（宿主机需启用）。
用 `docker inspect -f "{{.HostConfig.Memory}} {{.HostConfig.MemorySwap}} {{.State.OOMKilled}}" aurora-center` 核对，预期 `268435456 402653184 false`。
发布时用 `docker stats aurora-center` 观察占用。发生 OOM 时先停止重试并排查日志和可用内存。

**大文件上传的内存约束（Center 0.9.5 起已修）**：0.9.4 及更早的 `releases/upload` 会把整个请求体
读进内存，v0.9.6 实测在 1.6 GB 内存的机器上传 220 MB 安装包时 node 进程被 OOM killer 杀掉、
整机无响应且不自愈。0.9.5 起上传改流式落盘、`publish` 改流式哈希 + rename，不再整块进内存；
0.9.7 起 CLI 直传要求服务端声明流式能力，先升级服务器再使用新版发布脚本。0.9.5 / 0.9.6 或慢链路可走 docs/09 §10「大文件上传的传输层约束」的**服务器侧暂存**：
`scp` 三个产物到 `data/releases/.staging/` → `chown 1000:1000` →
`aurora-center releases publish --server <url> --user admin --staged [--notes-file <说明.md>]`。
