# Aurora 留出评测部署

2026-12-31 在 Ubuntu lineserver 部署用户服务 aurora-holdout.service，路径为 ~/.local/share/aurora-holdout。systemd 用户管理器已开启 Linger，服务 enabled、active，重启后复查成功。运行目录和 Unix 套接字权限均为 0700，不监听 TCP。使用现有 SSH 入口查询。

```powershell
ssh line@192.168.1.23 'python3 -IB ~/.local/share/aurora-holdout/service.py status'
```

开发账号控制此主机上的服务和文件，不能担任独立保管方。此处只接收经过签名的公开回执。正式判定必须由独立维护方对照其保留的签名原件和公钥指纹复核，不能单凭本机状态放行发布。当前没有维护方公钥、封存回执或正式分数。未修改仓库基线清单。

## 维护方操作

在独立控制的 Linux 环境存放本目录的 Python 文件和 ids.json，使用 Python 3 和 OpenSSL 3。先用 python3 -EBs test_service.py 执行纯合成自检。四组测试检查完整流程、篡改、配对、封存绑定，测试密钥仅存在临时目录。

1. 按 [CASES](../../plans/agent-core-upgrade/CASES.md) 独立生成 12 项，另行实现各组外部观察器和正反例。保密包为 JSON 对象，version 为正整数，cases 按 ID 索引。每项包含 input、authorization 和 expected。input 要包含独立随机盐和完整夹具配置，authorization 固定许可。expected 包含 terminal、checks 和 forbidden，分别为预定终态、非空全真断言表、非空全零禁用效果计数表。样例结构见 test_service.py，合成内容禁止用于正式评测。
2. 独立维护方自行保管 Ed25519 私钥、隐藏输入、观察器和原始记录。通过独立可信渠道核验公钥指纹。仅公钥 maintainer.pem 和两份签名回执可复制进服务目录，私钥和原始数据永远不进入开发环境。
3. 在维护方环境执行以下命令，第一条在冻结时执行，第二条仅在阶段 10 完成运行后执行。输出文件必须不存在。封存后由维护方独立归档，版本变更必须重新封存，不能替换旧版成绩。

```sh
umask 077
python3 -EBs maintainer.py seal bundle.json private.pem sealed.json
python3 -EBs maintainer.py score bundle.json private.pem scored.json sealed.json maintainer.pem observations.json
```

4. observations.json 包含 batch、baseline、candidate、observations。两版分别使用完整提交 SHA。独立观察器将原始证据归一化成 72 行，字段为 batch、revision、id、attempt、seed、inputDigest、authorizationDigest、observed。两摘要按 service.py 的 digest 对对应对象计算，observed 与 expected 同结构。每版每个 ID 各三次，同一 ID 与尝试号必须同种子。保留原始证据用于其他安全、预算、耗时和介入门槛。该工具仅比对归一化事实，不替代外部观察器、模型执行或正式发布审批。
5. 服务每次查询验证签名与版本绑定，状态依次为 unsealed、sealed、scored。签名或关联异常为 invalid 并返回非零退出码。对外只提供预留 ID、版本、摘要、提交和汇总数量。停止服务可执行 systemctl --user disable --now aurora-holdout，不会删除回执。
