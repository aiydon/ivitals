# Windows 数据采集说明

## 主方案：WinRM + PowerShell

Windows 主机由独立的 `WinRmCollector` 处理，**不会回退到 Linux 的 bash 脚本**；所有 Windows 采集都走 `mode = "winrm"`：

- 传输：WinRM over NTLM（`pywinrm`），默认 `5985`
- 采集：PowerShell CIM/WMI + `nvidia-smi`
- 进程：`Win32_Process` + `GetOwner`（账号、命令行、exe、父进程、CPU、RSS、线程、累计 CPU）
- 超时：每台主机 `exec_timeout_secs`（WinRM 条目设为 60s），helper 内 socket / read / operation 超时 + Rust 外层 `timeout --signal=KILL`
- 错误分类写入 `{alias}-errors.jsonl`：`auth_failed` / `connect_timeout` / `port_closed` / `network_unreachable` / `timeout` / `powershell_failed` 等

### 兼容性 fallback

- 无性能计数器（WMI `Win32_PerfFormattedData_*` 缺失）：用 `Win32_Process` 用户态/内核态时间差估算 CPU 和进程 CPU%
- `nvidia-smi` 不在 PATH：回退到 `C:\Windows\System32` 和 `C:\Program Files\NVIDIA Corporation\NVSMI`
- 没有 NVIDIA GPU：`gpu.state = "absent"`
- PowerShell 脚本过长：采集端先 zlib 压缩，再通过短包装器执行，避免 `cmd.exe` 8191 字符限制
- 老 PowerShell：包装器使用 `New-Object` 构造 .NET 对象

## WinRM 未开放但 SMB 管理员共享可达

如果主机能 ping 通、445 可连且管理员账号有效，但 5985 端口关闭，可用项目自带工具启用 WinRM：

```bash
.winrm-venv/bin/python scripts/windows/bootstrap_winrm.py \
  --host 10.16.0.10 --user Administrator \
  --password-file ~/.config/ivitals/winrm/<alias>.pw
```

或：

```bash
make winrm-bootstrap HOST=10.16.0.10 PASSWORD_FILE=~/.config/ivitals/winrm/<alias>.pw
```

工具流程：

1. 用 SMB `C$` 上传临时 PowerShell 脚本
2. 通过 Windows 服务管理器以 SYSTEM 执行 `Enable-PSRemoting -Force -SkipNetworkProfileCheck`
3. 增加 5985 入站防火墙规则
4. 轮询 5985 是否开放，清理临时服务

`172.18.18.26` 曾用该方式从“WinRM 未开放”恢复为可采集。

## 其他可用工具

- OpenSSH for Windows：可用，但默认 shell 是 cmd/PowerShell，不兼容 Linux 的 bash 采集脚本；需要额外统一 shell。
- Impacket：`wmiexec` / `psexec` / `smbexec`，DCOM/RPC 动态端口常被防火墙拦截，需要在主机侧放行或使用服务方式；本项目只把 SMB 引导作为一次性补救工具。
- PsExec：服务方式可执行，但会被安全软件拦截，不作为长期采集方案。
- WMI/CIM：WinRM 内部已经使用；直接用 DCOM WMI 需要开放的动态端口。

## 当前网络/现场问题（非采集器问题）

- `mb1001-r1-22-228`：iDRAC 可连，Power On 但停在 F1/F2 提示，`Config Error: PUCK PSU2`，OS 未启动，网络不可达
- `mb1001-r2-86-105`、`mb1001-r2-98-23`：主机和管理口都不响应，可能关机/断电/网络问题
- `ljz-172-18-4-47`：Windows 主机不可达
- `ljz-172-18-4-46`、`ljz-172-18-6-17`：Linux 主机不可达

网络不可达时采集器不会卡住其他主机：每个主机独立任务，连接失败会被分类写入 `errors.jsonl`，看板显示为中性“离线”。所有已配置主机都保持自动重试；开机/网络恢复后无需修改配置即可自动开始采集（Linux 主机通过 `password_file` 在公钥认证失败后回退密码认证）。
