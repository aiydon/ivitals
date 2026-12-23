# 服务器连接清单（2026-12）

来源：本地整理的《数学系M-B1001机房服务器》与《检测中心服务器信息》表格。密码/密钥等敏感信息不写入仓库；
WinRM 密码放在 `~/.config/ivitals/winrm/<alias>.pw`，SSH 密码文件放在 `~/.config/ivitals/ssh/<alias>.pw`，SSH 公钥使用 `~/.ssh/id_ed25519`。

`config.toml` 只描述连接与运维备注（machine-readable）：`alias`、`mode`、`host`、`port`、`user`、`key_file`/`password_file`、超时/间隔、`note`、`network`（可多个 `{role, ip, mac}`，包含业务地址/管理口等）。
CPU/GPU/内存/OS 等硬件信息不写在配置里；采集器每 10 分钟写入 `{alias}-host.jsonl` 作为运行时缓存，看板优先展示缓存/实时数据；
从未成功采集过的主机显示“未知”，避免配置与实际硬件不一致。注释掉一个 `[[servers]]` 块即可停止监控它（没有 enabled/inventory 开关）。

## 接入方式

- `mode = "remote"`：Linux，SSH。`host/user` 必需，`key_file`/`password_file` 可选；认证顺序为 agent、key_file、`~/.ssh/config`、默认 `~/.ssh/id_*`，最后密码文件。
- `mode = "winrm"`：Windows，WinRM/NTLM（`src/collector/scripts/winrm_collect.py` + pywinrm，`make winrm-install`）。
  - 需要 `host/user/password_file`，端口默认 5985；PowerShell CIM/WMI + `nvidia-smi` 采集；wmic 性能计数器缺失时回退 `Win32_Process` CPU 差值。
  - 对 SMB 可达但 WinRM 未开放的 Windows，可用 `make winrm-bootstrap HOST=... PASSWORD_FILE=...` 一次性启用 WinRM。
- 已配置 21 台服务器；所有条目都会自动重试，网络恢复/开机后自动开始采集。
- 没有账号/密码的机器（可能是统计系或其他用途）已从配置移除：mb1001-r1-47-242、mb1001-r1-172-18-45-161、mb1001-r2-54-78、mb1001-r3-38-147、mb1001-r5-15-201、mb1001-r5-28-32。

## 当前连接状态（以看板/errors.jsonl 为准）

- 在线 15 台（Linux/local 9 台 + Windows WinRM 6 台）。
- 当前离线 6 台（网络/现场原因，采集器持续自动重试）：
  mb1001-r1-22-228、mb1001-r2-86-105、mb1001-r2-98-23、ljz-172-18-4-47、ljz-172-18-4-46、ljz-172-18-6-17。
- 错误分类由采集器写入 `{alias}-errors.jsonl`，如 `auth_failed`、`connect_timeout`、`port_closed`、`network_unreachable`、`timeout`；不在配置里硬编码修复步骤。

## 算力估算

- CPU = 物理核数（来自 host.jsonl）× 基准频率 × 每周期 FLOPs（按型号表估算）。
- GPU 按公开 FP32 峰值累加（L20 59.8、RTX PRO 5000 72GB 73.7、A100 40GB 19.5、TITAN V 14.9、RTX 5070 Ti 43.9 TFLOPS）。
- 只用运行时缓存/最新 GPU 数据；从未采集过的主机不估算，显示“未知”。这只是理论峰值，不是实测基准。

## 安全

看板只读、只接受 GET/HEAD；`/` 和 `/brief` 是公开总览，`/full` 提供完整主机详情（无鉴权，不是安全边界）。
看板不连接被监控主机，也不包含任何控制/执行接口。
