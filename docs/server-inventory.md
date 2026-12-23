# 数学系服务器清单（2026-12 整理）

来源：本地整理的《数学系M-B1001机房服务器》与《检测中心服务器信息》表格（功耗表、信息管理、用户明细）。
密码等敏感信息不写入仓库；WinRM 密码放在 `~/.config/ivitals/winrm/<alias>.pw`（chmod 600），
SSH 免密统一使用 `~/.ssh/id_ed25519`。本表与 `config.toml` 对应，只看有账号/密码的机器。

## 接入方式

- `mode = "remote"`：Linux，SSH 免密。已配置：sustech（既有密钥）、mb1001-r2-106-80 / mb1001-r3-33-177（amax）、zdzx-18-24（cuishumo），以及原有外部节点 sinotruk / valadu / frp / data，本机 local。
- `mode = "winrm"`：Windows，PowerShell over WinRM (NTLM)，由 `src/collector/scripts/winrm_collect.py` + pywinrm 采集（`make winrm-install`）。
  - 已连通采集：mb1001-r1-26-126、mb1001-r1-123-225、mb1001-r1-123-191、mb1001-r2-52-28、mb1001-r2-99-248、zdzx-18-26（Server 2019，已通过服务方式启用 WinRM；该机性能计数器缺失，CPU 使用进程差值回退）。
  - 已启用但当前网络不可达（采集器会写入 `{alias}-errors.jsonl`，kind=`connect_timeout`）：mb1001-r1-22-228、mb1001-r2-86-105、mb1001-r2-98-23、ljz-172-18-4-47（Windows Server 2012 R2）。
  - Windows 错误由采集器统一分类为 `auth_failed` / `connect_timeout` / `port_closed` / `network_unreachable` / `timeout` / `powershell_failed` 等，写入 `{alias}-errors.jsonl`，不在 config 中硬编码修复步骤。
- `mode = "inventory"`：有账号/密码但暂不可用；保留清单、不产生采集请求：
  - ljz-172-18-4-46、ljz-172-18-6-17（CentOS，当前网络不可达；资料有 root 账号）
- 没有账号/密码的机器（可能是统计系或其他用途）已从 `config.toml` 移除：
  mb1001-r1-47-242、mb1001-r1-172-18-45-161、mb1001-r2-54-78、mb1001-r3-38-147、mb1001-r5-15-201、mb1001-r5-28-32。

## 算力估算（理论 FP32 峰值）

- CPU = 物理核数 × 基准频率 × 每周期 FLOPs（Zen4/Zen4c AVX-512 32、Zen5 64、Intel AVX-512 64、AVX2 32）。
- GPU 按公开 FP32 峰值：L20 59.8、RTX PRO 5000 72GB 73.7、A100 40GB 19.5、TITAN V 14.9、RTX 5070 Ti 43.9 TFLOPS。
- 已接入主机优先使用实时 `host.jsonl`（每 10 分钟刷新）与最新 `gpu.gpus`；清单主机用配置静态值。
  显卡维修减少/增加、系统重装（Windows→Debian）会在实时数据里自动反映；重装后的机器改回 `mode = "remote"` 即可继续采集。
- 只是理论上限，不是实测基准。

## 主机总表

| 主机 alias | 位置 | 机柜 | 类别 | 系统 | 业务地址 | 状态 | CPU | 内存 | GPU | 功耗 | 算力估算(FP32) | 备注 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| sustech | M-B1001 机房 | 机柜1 | GPU 服务器 | linux | iydon@10.16.122.147 | 已接入 | AMD EPYC 9654 96-Core Processor | 1536 GiB | 2 × NVIDIA L20 | 1500 W | 134.3 TFLOPS | Ubuntu 22.04；2x L20 |
| mb1001-r2-106-80 | M-B1001 机房 | 机柜2 | GPU 服务器 | linux | amax@10.16.106.80 | 已接入 | AMD EPYC 9575F 64-Core Processor | 512 GiB | 2 × NVIDIA RTX PRO 5000 72GB Blackwell | 1900 W | 174.4 TFLOPS | Ubuntu 20.04；实测 2x RTX PRO 5000 72G（资料旧值 L20） |
| mb1001-r3-33-177 | M-B1001 机房 | 机柜3 | GPU 服务器 | linux | amax@10.16.33.177 | 已接入 | AMD EPYC 9575F 64-Core Processor | 512 GiB | 2 × NVIDIA RTX PRO 5000 72GB Blackwell | 2200 W | 174.4 TFLOPS | Ubuntu 20.04；实测配置按运行时采集为准 |
| zdzx-18-24 | 检测中心 | 检测中心 | GPU 服务器 | linux | cuishumo@172.18.18.24 | 已接入 | Intel(R) Xeon(R) Platinum 8268 CPU @ 2.90GHz | 2048 GiB | 4 × NVIDIA TITAN V | 2200 W | 77.4 TFLOPS | Ubuntu 20.04；4x TITAN V；免密账号 cuishumo |
| sinotruk | 外部 · frp | — | 计算节点 | linux | sinotruk@frp.iydon.top:7105 | 已接入 | Intel(R) Core(TM) i7-6700 CPU @ 3.40GHz | 8 GiB | — | — | 0.4 TFLOPS | 原有节点；通过 frp.iydon.top:7105；Ubuntu 20.04 |
| valadu | 10.25 网络 | — | 工作站 | linux | iydon@10.25.179.122 | 已接入 | AMD Ryzen 7 5800H with Radeon Graphics | 16 GiB | — | — | 0.8 TFLOPS | AMD Ryzen 7 5800H，16 线程，无 NVIDIA GPU；Debian 13 |
| frp | 公网中转 | — | 中转节点 | linux | root@frp.iydon.top | 已接入 | Intel(R) Xeon(R) Platinum | 2 GiB | — | — | 0.1 TFLOPS | frp 中转 VPS；Debian 13 |
| data | 外部数据节点 | — | 数据节点 | linux | data@data.iydon.top | 已接入 | Intel(R) Core(TM) i7-6700 CPU @ 3.40GHz | 4 GiB | — | — | 0.4 TFLOPS | 数据节点（非公网；低配，已做 SSH 会话复用）；Fedora 35 |
| local | 本地工作站 | — | 工作站 | linux | 本机 | 已接入 | Intel(R) Core(TM) i9-14900K | 128 GiB | 1 × NVIDIA GeForce RTX 5070 Ti | — | 46.4 TFLOPS | 当前运行 ivitals 的主机（10.16.71.12） |
| mb1001-r1-22-228 | M-B1001 机房 | 机柜1 | GPU 服务器 | windows | 10.16.22.228 | 已启用（WinRM） | AMD EPYC 9754 128-Core Processor | 256 GiB | 2 × NVIDIA L20 | 1650 W | 138.0 TFLOPS | Windows；当前连接超时 |
| mb1001-r1-26-126 | M-B1001 机房 | 机柜1 | GPU 服务器 | windows | 10.16.26.126 | 已接入 | AMD EPYC 9754 128-Core Processor | 256 GiB | 2 × NVIDIA L20 | 1650 W | 138.0 TFLOPS | Windows Server 2025；WinRM 5985 已接入 |
| mb1001-r1-123-225 | M-B1001 机房 | 机柜1 | CPU 服务器 | windows | 10.16.123.225 | 已接入 | AMD EPYC 9654 96-Core Processor | 1536 GiB | — | 1150 W | 14.8 TFLOPS | Windows；WinRM 5985 已接入 |
| mb1001-r1-123-191 | M-B1001 机房 | 机柜1 | CPU 服务器 | windows | 10.16.123.191 | 已接入 | AMD EPYC 9654 96-Core Processor | 1536 GiB | — | 1150 W | 14.8 TFLOPS | Windows；WinRM 5985 已接入 |
| mb1001-r2-86-105 | M-B1001 机房 | 机柜2 | GPU 服务器 | windows | 10.16.86.105 | 已启用（WinRM） | AMD EPYC 9755 128-Core Processor | 512 GiB | 2 × NVIDIA RTX PRO 5000 72GB | 1950 W | 191.6 TFLOPS | Windows；当前连接超时 |
| mb1001-r2-98-23 | M-B1001 机房 | 机柜2 | GPU 服务器 | windows | 10.16.98.23 | 已启用（WinRM） | AMD EPYC 9755 128-Core Processor | 512 GiB | 2 × NVIDIA RTX PRO 5000 72GB | 1950 W | 191.6 TFLOPS | Windows；当前连接超时 |
| mb1001-r2-52-28 | M-B1001 机房 | 机柜2 | GPU 服务器 | windows | 10.16.52.28 | 已接入 | AMD EPYC 9755 128-Core Processor | 512 GiB | 2 × NVIDIA RTX PRO 5000 72GB Blackwell | 1950 W | 191.6 TFLOPS | Windows；WinRM 5985 已接入 |
| mb1001-r2-99-248 | M-B1001 机房 | 机柜2 | CPU 服务器 | windows | 10.16.99.248 | 已接入 | AMD EPYC 9755 128-Core Processor | 512 GiB | — | 1220 W | 44.2 TFLOPS | Windows；WinRM 5985 已接入 |
| zdzx-18-26 | 检测中心 | 检测中心 | 服务器 | windows | 172.18.18.26 | 已接入 | Intel(R) Xeon(R) Platinum 8268 CPU @ 2.90GHz | 2047 GiB | 4 × NVIDIA TITAN V | — | 77.4 TFLOPS | Windows；已通过服务方式启用 WinRM 5985 并接入采集 |
| ljz-172-18-4-47 | 检测中心 | 李景治老师 | 服务器 | windows | 172.18.4.47 | 已启用（WinRM） | — | — | — | — | — | Windows Server 2012 R2；当前连接超时 |
| ljz-172-18-4-46 | 检测中心 | 李景治老师 | 服务器 | linux | 172.18.4.46 | 未接入（清单） | — | — | — | — | — | CentOS；资料账号 root；网络当前不可达/未加免密 |
| ljz-172-18-6-17 | 检测中心 | 李景治老师 | 服务器 | linux | 172.18.6.17 | 未接入（清单） | — | — | — | — | — | CentOS；资料写 172.18.4.45 → 172.18.6.17:33899；当前不可达 |

## Windows 进程采集说明

WinRM 采集记录 Top-N 进程的 PID/父进程/名称/CPU%/内存%/RSS/线程数/累计 CPU/启动时间/状态，
以及 `user`（`DOMAIN\User`，由 `Win32_Process GetOwner`）、完整命令行 `cmdline` 和可执行文件 `exe`。
Windows 不提供 Linux 的 `cwd`、`iowait` 等字段，缺失字段按 schema 约定省略。

## 安全

看板只读、只接受 GET/HEAD；可用 `IVITALS_AUTH_USER` / `IVITALS_AUTH_PASS` 开启 HTTP Basic 鉴权。
看板不连接被监控主机，也不包含任何控制/执行接口。
