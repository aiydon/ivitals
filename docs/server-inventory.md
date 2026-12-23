# 数学系服务器清单（2026-12 整理）

来源：
- `~/Desktop/download/servers/数学系M-B1001机房服务器`（`机柜1`..`机柜5` 的功耗表/信息管理/用户明细）
- `~/Desktop/download/servers/检测中心服务器信息`

密码等敏感信息不写入仓库；SSH 免密统一使用 `~/.ssh/id_ed25519`。
本表与 `config.toml` 对应；在线主机在面板中优先使用实时 `host.jsonl`（每 10 分钟刷新）与最新 `gpu.gpus`。

## 接入状态

- **已接入（`mode = "remote"`）**：sustech、mb1001-r2-106-80、mb1001-r3-33-177、zdzx-18-24（本机 `local` + 原有 sinotruk/valadu/frp/data 共 9 台）。
  - 2026-12 已为 10.16.106.80、10.16.33.177 配置 `amax` 免密；为 172.18.18.24 配置 `cuishumo` 免密（无 sudo）。
- **未接入（`mode = "inventory"`，18 台）**：
  - Windows（RDP-only，ivitals 的 bash 采集器不适用）：mb1001-r1-22-228、mb1001-r1-26-126、mb1001-r1-123-225、mb1001-r1-123-191、mb1001-r2-86-105、mb1001-r2-98-23、mb1001-r2-52-28、mb1001-r2-99-248、mb1001-r1-172-18-45-161（OpenSSH_for_Windows，但资料无凭据）、zdzx-18-26、ljz-172-18-4-47。
  - Linux 但资料中无可用账号/当前不可达：mb1001-r1-47-242、mb1001-r2-54-78（4×A100）、mb1001-r3-38-147、mb1001-r5-15-201、mb1001-r5-28-32、ljz-172-18-4-46、ljz-172-18-6-17。
  - 这些主机保留在清单中，不产生采集请求；把公钥加到目标账号后，把 `config.toml` 中对应条目改为 `mode = "remote"`、`enabled = true`、填 `ssh_user` 即可接入。Windows 重装 Debian 后按同样方式接入，历史数据按 alias 连续保留。

## 算力估算（理论 FP32 峰值）

- CPU = 物理核数 × 基准频率 × 每周期 FLOPs（Zen4/Zen4c AVX-512 32、Zen5 64、Intel AVX-512 64、AVX2 32）。
- GPU 按公开 FP32 峰值：L20 59.8、RTX PRO 5000 72GB 73.7、A100 40GB 19.5、TITAN V 14.9、RTX 5070 Ti 43.9 TFLOPS。
- 在线主机使用实时 CPU/GPU 记录；清单主机使用配置静态值。显卡维修减少/增加、整机重装后会自动反映到运行时的在线主机。仅为理论上限，非实测基准。

## 主机总表

| 主机 alias | 位置 | 机柜 | 类别 | 系统 | 业务地址 | 状态 | CPU | 内存 | GPU | 功耗 | 算力估算(FP32) | 备注 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| sustech | 数学系 M-B1001 机房 | 机柜1 | GPU 服务器 | linux | iydon@10.16.122.147 | 已接入 | AMD EPYC 9654 96-Core Processor | 1536 GiB | 2 × NVIDIA L20 | 1500 W | 134.3 TFLOPS | Ubuntu 22.04；2x L20 |
| mb1001-r2-106-80 | 数学系 M-B1001 机房 | 机柜2 | GPU 服务器 | linux | amax@10.16.106.80 | 已接入 | AMD EPYC 9575F 64-Core Processor | 512 GiB | 2 × NVIDIA RTX PRO 5000 72GB Blackwell | 1900 W | 174.4 TFLOPS | Ubuntu 20.04；实测 2x RTX PRO 5000 72G（资料旧值 L20） |
| mb1001-r3-33-177 | 数学系 M-B1001 机房 | 机柜3 | GPU 服务器 | linux | amax@10.16.33.177 | 已接入 | AMD EPYC 9575F 64-Core Processor | 512 GiB | 2 × NVIDIA RTX PRO 5000 72GB Blackwell | 2200 W | 174.4 TFLOPS | Ubuntu 20.04；实测配置按运行时采集为准 |
| zdzx-18-24 | 检测中心 | 检测中心 | GPU 服务器 | linux | cuishumo@172.18.18.24 | 已接入 | Intel(R) Xeon(R) Platinum 8268 CPU @ 2.90GHz | 2048 GiB | 4 × NVIDIA TITAN V | 2200 W | 77.4 TFLOPS | Ubuntu 20.04；4x TITAN V；免密账号 cuishumo |
| sinotruk | 外部（frp 隧道） | — | 计算节点 | linux | sinotruk@frp.iydon.top:7105 | 已接入 | Intel(R) Core(TM) i7-6700 CPU @ 3.40GHz | 8 GiB | — | — | 0.4 TFLOPS | 原有节点；通过 frp.iydon.top:7105；Ubuntu 20.04 |
| valadu | 10.25 网络 | — | 工作站 | linux | iydon@10.25.179.122 | 已接入 | AMD Ryzen 7 5800H with Radeon Graphics | 16 GiB | — | — | 0.8 TFLOPS | AMD Ryzen 7 5800H，16 线程，无 NVIDIA GPU；Debian 13 |
| frp | 公网 | — | 中转节点 | linux | root@frp.iydon.top | 已接入 | Intel(R) Xeon(R) Platinum | 2 GiB | — | — | 0.1 TFLOPS | frp 中转 VPS；Debian 13 |
| data | 公网 | — | 数据节点 | linux | data@data.iydon.top | 已接入 | Intel(R) Core(TM) i7-6700 CPU @ 3.40GHz | 4 GiB | — | — | 0.4 TFLOPS | 数据节点（低配，已做 SSH 会话复用）；Fedora 35 |
| local | 本地工作站 | — | 工作站 | linux | 本机 | 已接入 | Intel(R) Core(TM) i9-14900K | 128 GiB | 1 × NVIDIA GeForce RTX 5070 Ti | — | 46.4 TFLOPS | 当前运行 ivitals 的主机（10.16.71.12） |
| mb1001-r1-22-228 | 数学系 M-B1001 机房 | 机柜1 | GPU 服务器 | windows | 10.16.22.228 | 未接入（清单） | AMD EPYC 9754 128-Core Processor | 256 GiB | 2 × NVIDIA L20 | 1650 W | 138.0 TFLOPS | Windows；仅 RDP（administrator），暂不支持 ivitals 采集 |
| mb1001-r1-26-126 | 数学系 M-B1001 机房 | 机柜1 | GPU 服务器 | windows | 10.16.26.126 | 未接入（清单） | AMD EPYC 9754 128-Core Processor | 256 GiB | 2 × NVIDIA L20 | 1650 W | 138.0 TFLOPS | Windows；仅 RDP（administrator），暂不支持 ivitals 采集 |
| mb1001-r1-47-242 | 数学系 M-B1001 机房 | 机柜1 | 服务器 | linux | 10.16.47.242 | 未接入（清单） | — | — | — | — | — | Ubuntu SSH 可达；资料中无业务账号凭据，待配置免密后启用 |
| mb1001-r1-172-18-45-161 | 数学系 M-B1001 机房 | 机柜1 | CPU 服务器 | windows | 172.18.45.161 | 未接入（清单） | AMD EPYC 9755 128-Core Processor | 2304 GiB | — | 1550 W | 44.2 TFLOPS | PowerEdge R7725；Windows OpenSSH，资料中无账号凭据 |
| mb1001-r1-123-225 | 数学系 M-B1001 机房 | 机柜1 | CPU 服务器 | windows | 10.16.123.225 | 未接入（清单） | AMD EPYC 9654 96-Core Processor | 1536 GiB | — | 1150 W | 14.8 TFLOPS | Windows；RDP 36688，暂不支持采集 |
| mb1001-r1-123-191 | 数学系 M-B1001 机房 | 机柜1 | CPU 服务器 | windows | 10.16.123.191 | 未接入（清单） | AMD EPYC 9654 96-Core Processor | 1536 GiB | — | 1150 W | 14.8 TFLOPS | Windows；RDP 36688，暂不支持采集 |
| mb1001-r2-86-105 | 数学系 M-B1001 机房 | 机柜2 | GPU 服务器 | windows | 10.16.86.105 | 未接入（清单） | AMD EPYC 9755 128-Core Processor | 512 GiB | 2 × NVIDIA RTX PRO 5000 72GB | 1950 W | 191.6 TFLOPS | Windows；暂不支持采集 |
| mb1001-r2-98-23 | 数学系 M-B1001 机房 | 机柜2 | GPU 服务器 | windows | 10.16.98.23 | 未接入（清单） | AMD EPYC 9755 128-Core Processor | 512 GiB | 2 × NVIDIA RTX PRO 5000 72GB | 1950 W | 191.6 TFLOPS | Windows；暂不支持采集 |
| mb1001-r2-52-28 | 数学系 M-B1001 机房 | 机柜2 | GPU 服务器 | windows | 10.16.52.28 | 未接入（清单） | AMD EPYC 9755 128-Core Processor | 512 GiB | 2 × NVIDIA RTX PRO 5000 72GB | 1950 W | 191.6 TFLOPS | Windows；暂不支持采集 |
| mb1001-r2-99-248 | 数学系 M-B1001 机房 | 机柜2 | CPU 服务器 | windows | 10.16.99.248 | 未接入（清单） | AMD EPYC 9755 128-Core Processor | 512 GiB | — | 1220 W | 44.2 TFLOPS | Windows；暂不支持采集 |
| mb1001-r2-54-78 | 数学系 M-B1001 机房 | 机柜2 | GPU 服务器 | linux | 10.16.54.78 | 未接入（清单） | Intel Xeon Platinum 8336C 2.30GHz | — | 4 × NVIDIA A100 40GB | 2765 W | 87.4 TFLOPS | Ubuntu SSH 可达；资料中无账号凭据，待配置免密后启用（4x A100） |
| mb1001-r3-38-147 | 数学系 M-B1001 机房 | 机柜3 | 服务器 | linux | 10.16.38.147 | 未接入（清单） | — | — | — | 2700 W | — | Ubuntu SSH 可达；资料中无账号/硬件细节，待补充 |
| mb1001-r5-15-201 | 数学系 M-B1001 机房 | 机柜5 | 服务器 | linux | 10.16.15.201 | 未接入（清单） | — | — | — | 1900 W | — | ASUS ESC8000A-E13-DR；Ubuntu SSH 可达；资料中无账号凭据 |
| mb1001-r5-28-32 | 数学系 M-B1001 机房 | 机柜5 | CPU 服务器 | linux | 10.16.28.32 | 未接入（清单） | Intel Xeon Silver 4410Y | — | — | 1600 W | 3.1 TFLOPS | 宝德 PR2715E；Debian SSH 可达；资料中无账号凭据 |
| zdzx-18-26 | 检测中心 | 检测中心 | 服务器 | windows | 172.18.18.26 | 未接入（清单） | — | — | — | — | — | Windows；RDP 172.18.18.26:36688，暂不支持采集 |
| ljz-172-18-4-47 | 检测中心（李景治老师） | 检测中心 | 服务器 | windows | 172.18.4.47 | 未接入（清单） | — | — | — | — | — | Windows Server 2012 R2；RDP 33899，暂不支持采集 |
| ljz-172-18-4-46 | 检测中心（李景治老师） | 检测中心 | 服务器 | linux | 172.18.4.46 | 未接入（清单） | — | — | — | — | — | CentOS；资料账号 root；网络当前不可达/未加免密 |
| ljz-172-18-6-17 | 检测中心（李景治老师） | 检测中心 | 服务器 | linux | 172.18.6.17 | 未接入（清单） | — | — | — | — | — | CentOS；资料写 172.18.4.45 → 172.18.6.17:33899；当前不可达 |

## SSH 状态备注

| 目标 | 结论 |
|---|---|
| 10.16.122.147 (sustech) | 既有 `iydon` 密钥可登录 |
| 10.16.106.80 / 10.16.33.177 | `amax` 密码登录后已写入公钥（Ubuntu 20.04） |
| 172.18.18.24 | `cuishumo` 密码登录后已写入公钥（Ubuntu 20.04，无 sudo） |
| 10.16.38.147 / 10.16.47.242 / 10.16.54.78 / 10.16.15.201 / 10.16.28.32 | SSH 22 可达，但资料中没有可用账号/密码；暂为 inventory |
| 172.18.4.45 / 172.18.4.46 / 172.18.6.17 / 172.18.4.47 | 当前网络不可达；暂为 inventory |
| Windows 主机（10.16.22.228、10.16.26.126、10.16.86.105、10.16.98.23、10.16.52.28、10.16.99.248、10.16.123.225、10.16.123.191、172.18.18.26） | 仅 RDP（36688）或 33899；无法运行 bash 采集器；暂为 inventory |
| 172.18.45.161 | 22 为 OpenSSH_for_Windows，可达但资料无账号 |
| 10.16.123.181:22 / 10.16.110.73:22 | 管理口/iDRAC（非业务节点），不纳入采集 |
