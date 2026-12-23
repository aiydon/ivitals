# ivitals

Config-driven resident resource monitor. Collects CPU / memory / GPU
metrics plus extended ("extras") metrics and periodic process snapshots
from a set of servers, and appends them as JSONL under UTC date
directories. Collect and record only — no web UI, no alerting, no hot
reload, no aggregation or judgement on the collector side.

No command-line arguments: `config.toml` is the only input. Machines
without NVIDIA GPUs are first-class citizens (`gpu.state = "absent"`,
no panic, no log spam).

## Running

```bash
cargo build --release
./target/release/ivitals
```

The config file is located in this order:

1. `$IVITALS_CONFIG` (if set),
2. `config.toml` in the working directory,
3. `config.toml` next to the executable.

Stop with Ctrl-C: the writer thread flushes all open files and the
process exits within ~1 s.

## Configuration

```toml
schema_version = 2

[global]
interval_secs = 5          # metrics tick period (>= 2)
process_interval_secs = 60 # process snapshot period (>= interval_secs)
top_n_processes = 50       # per snapshot, by CPU then memory
data_dir = "data"          # relative to the working directory, or absolute
log_level = "info"

[extras]                   # every key optional; defaults shown
cpu_detail = true          # iowait/steal/softirq, load 5m/15m, full per-core vector
memory_detail = true       # cache, swap used + in/out rates, oom_kill count
disk_io = true             # per-whole-disk util/await/iops/throughput
net = true                 # aggregate + per-interface rates + TCP retransmission %
gpu_detail = "auto"        # auto | dcgm | off
slurm = "auto"             # auto | off (only collected when sinfo exists)
psi = true                 # flat psi_cpu_some / psi_mem_some / psi_io_some
fs_space = true            # per-mount capacity/usage (statvfs / df)

[[servers]]
alias = "sustech"          # unique, used in file names
mode = "remote"            # remote | local | winrm | inventory
ssh_host = "10.16.122.147" # required for remote (ssh config alias ok)
ssh_user = "monitor"       # required for remote
ssh_port = 7105            # optional; defaults to ssh config Port, else 22
connect_timeout_secs = 5
exec_timeout_secs = 15
interval_secs = 15         # optional per-server metrics interval (default global)
# Optional metadata for the dashboard inventory (ignored by the collector):
enabled = true             # false = listed but not collected
os = "linux"               # linux | windows
location = "数学系 M-B1001 机房"
rack = "机柜1"
category = "GPU 服务器"
asset_id = "S2405022"
management_ip = "10.16.110.73"
cpu_model = "AMD EPYC 9654 96-Core Processor"
cpu_cores = 192            # physical cores, for FLOPS estimate
memory_gb = 1536
gpu_model = "NVIDIA L20"
gpu_count = 2
power_w = 1500
note = "free-form note"
```

`mode = "winrm"` collects Windows hosts with PowerShell over WinRM (NTLM),
via `src/collector/scripts/winrm_collect.py` and pywinrm (`make winrm-install`).
For Windows hosts reachable over SMB but with WinRM disabled, use
`scripts/windows/bootstrap_winrm.py` (or `make winrm-bootstrap`) to enable
WinRM once; see `docs/windows-collection.md`.
Passwords are read from files named by `winrm_password_file` (for example
`~/.config/ivitals/winrm/<alias>.pw`, chmod 600) and are never stored in
`config.toml` or passed on the command line. Linux SSH hosts may set
`ssh_password_file` as a fallback after publickey/agent authentication.
Windows records have the same
schema (`mode = "winrm"`), including per-process user/owner, command line,
executable, parent, CPU, memory and threads. The helper reads OS/CPU/GPU data
from PowerShell CIM/WMI (`Win32_OperatingSystem`, `Win32_Processor`,
`Win32_Process`, `Win32_LogicalDisk`, ...) and `nvidia-smi`; it does not need
fastfetch installed on the Windows host (fastfetch reads the same sources;
the dashboard draws OS logos itself).

Timeouts: `winrm_timeout_secs` (default 45) bounds each helper invocation and
is passed to pywinrm/socket timeouts; the PowerShell scripts are compressed
before WinRM encoding to stay below the Windows command-line limit. WinRM
slow-tick warnings use a 20s threshold, and hosts without Windows performance
counters fall back to `Win32_Process` CPU deltas (excluding the Idle process).

`mode = "inventory"` entries (RDP-only Windows hosts or hosts with temporary
network/credential issues) are listed by the dashboard but never touched by
the collector. After a Windows reinstall to Debian/Ubuntu and installing the
SSH key, flip the entry to `mode = "remote"` + `enabled = true`. Hardware is
always read from the live host/GPU records, so a repaired or removed GPU (or
an OS reinstall) is reflected automatically; `host.jsonl` is re-probed every
10 minutes. Servers without any account/password are not kept in the config.

SSH keys: ivitals uses `ssh-agent` + `~/.ssh/id_ed25519`, ..., or an explicit
`ssh_key`. Keep passwords out of `config.toml`; add the public key to the
target's `~/.ssh/authorized_keys` (Linux) or
`C:\ProgramData\ssh\administrators_authorized_keys` (Windows OpenSSH).

`ssh_host` may be a literal host or an alias from `~/.ssh/config`:
ivitals resolves `HostName`, `Port`, and `IdentityFile` from the first
matching `Host` block (the config file is read once at startup).
`ssh_user` always wins over a `User` line in the ssh config, and an
explicit `ssh_port` always wins over its `Port` line. Without a matching
block the host is used literally on port 22 (or `ssh_port`). The shipped
`config.toml` uses literal hosts so it also runs on machines without
the same ssh config.

An extras family set to `false`/`"off"` is not collected at all: no
fields, no cost. Availability of the optional sources (NVIDIA driver,
DCGM, slurm, `/proc/pressure`) is probed once and cached; a missing
source simply omits the corresponding fields.

## Data layout

```
data/
├── 2026-11-15/
│   ├── sustech-metrics.jsonl
│   ├── sustech-processes.jsonl
│   ├── sustech-host.jsonl
│   └── local-metrics.jsonl
└── 2026-11-21/
    ├── sustech-metrics.jsonl
    └── local-processes.jsonl
```

- One directory per UTC day (`YYYY-MM-DD`); files are
  `{alias}-{metrics|processes|host}.jsonl`. Nothing is ever written at
  the root of `data/`.
- `*-host.jsonl` holds one identity record at startup and refreshed every
  10 minutes (UTC-day partitioned): hostname, OS, kernel, arch, CPU model,
  logical core count, physical core count, memory total, boot time and GPU
  model names. Re-probing detects a repaired/removed GPU or a reinstalled OS;
  a GPU count change also shows up immediately in the per-tick `gpu.gpus`
  array and the dashboard always renders the latest list.
- The writer is a single thread; it rolls to a new directory at the UTC
  midnight crossing (derived from each record's `ts_ms`) and flushes
  every 5 s or 32 records (plus on day roll and shutdown), keeping the
  crash loss window small.
- All collected history is retained; the collector has no retention or
  disk-deletion logic. For long-running operations, snapshot/back up
  `data/` independently (e.g. rsync/Btrfs/ZFS snapshots).
- Completed UTC date directories are gzip-compressed in the background
  (`.jsonl` -> `.jsonl.gz`); the live day stays raw for fast tail reads.
  The dashboard reads both `.jsonl` and `.jsonl.gz` transparently.

## Schema

Every metrics line:

```json
{"schema_version":2,"ts_ms":1763300000000,"server":"sustech","mode":"remote",
 "collect_ms":4,"cpu":{"global_percent":12.5,"core_count":96,"load_avg_1m":3.2},
 "memory":{"total_bytes":766520000000,"used_bytes":300000000000,"available_bytes":466000000000},
 "gpu":{"state":"ok","gpus":[{"index":0,"name":"NVIDIA A800 80GB","util_percent":98,
 "mem_used_mb":70000,"mem_total_mb":81920,"temp_c":62,"mem_util_percent":85.4,
 "power_w":402.1,"power_limit_w":500,"fan_percent":70,"sm_clock_mhz":1410,
 "mem_clock_mhz":1593,"pstate":"P0"}]},
 "cpu_detail":{"iowait_percent":0.4,"steal_percent":0.0,"softirq_percent":0.9,
 "load_avg_5m":3.0,"load_avg_15m":2.8,"per_core_percent":[12.1,0.0,71.2],
 "per_core_min_percent":0.0,"per_core_mean_percent":18.2,"per_core_p50_percent":9.4,
 "per_core_max_percent":71.2,"per_core_p95_percent":35.0,"cores_over_50":3,
 "cores_over_90":0,"busy_histogram":[60,20,5,3,1,0,0,0,0,1]},
 "memory_detail":{"cache_bytes":88000000000,"buffers_bytes":900000000,
 "slab_bytes":4000000000,"dirty_bytes":0,"writeback_bytes":0,
 "swap_total_bytes":0,"swap_used_bytes":0,
 "swap_in_bytes_per_s":0,"swap_out_bytes_per_s":0,"oom_kill_count":0},
 "disk_io":[{"device":"nvme0n1","util_percent":1.2,"await_ms":0.06,
 "read_bytes_per_s":3000000,"write_bytes_per_s":1000000,"iops":85}],
 "net":{"rx_bytes_per_s":50000000,"tx_bytes_per_s":20000000,"retrans_percent":0.1,
 "interfaces":[{"name":"eth0","rx_bytes_per_s":50000000,"tx_bytes_per_s":20000000,
 "rx_packets_per_s":40000,"tx_packets_per_s":20000,"rx_errors_per_s":0,
 "tx_errors_per_s":0,"rx_drops_per_s":0,"tx_drops_per_s":0}]},
 "gpu_detail":[{"index":0,"power_w":402,"fan_percent":70,"sm_clock_mhz":1410,
 "mem_clock_mhz":1593,"pstate":"P0"}],
 "filesystems":[{"device":"/dev/nvme0n1p1","mount":"/","fstype":"ext4",
 "total_bytes":1821843804160,"used_bytes":300000000000,"available_bytes":1521843804160,
 "used_percent":16.5,"inodes_total":113041408,"inodes_free":111534022}],
 "extras_ms":1,
 "psi_cpu_some":0.02,"psi_mem_some":0.0,"psi_io_some":0.11}
```

`cpu` / `memory` / `gpu` are a **stable schema**: fields are never
renamed or removed, so downstream queries stay valid long-term. All
other fields are **extras, flattened to the top level** — downstream
tools read new metrics without changing query paths.

**Absence means unavailable.** A field is either present with real data
or missing entirely. No `null`, no `"unavailable"` pseudo-values.
Which fields are expected to exist on which host is the availability
matrix below; per-metric rationale and costs are in
[docs/metrics-research.md](docs/metrics-research.md).

Process lines: `{"schema_version":2,"ts_ms":…,"server":…,"total_procs":N,
"total_threads":N,"state_counts":{"S":123,"R":4},"gpu_processes":[
{"gpu_index":0,"gpu_uuid":"GPU-…","pid":1,"name":"trainer","mem_mb":40000,"kind":"compute"}],
"processes":[{"pid":1,"name":"init","user":"root","uid":0,"gid":0,
"ppid":0,"parent_name":"systemd","cmdline":"/sbin/init quiet",
"cwd":"/","exe":"/sbin/init","cpu_percent":0.1,"mem_percent":0.05,
"rss_bytes":12345678,"threads":4,"start_time_ms":…,"cum_cpu_ms":123456,
"state":"S"}]}` — top `top_n_processes` by CPU then memory. User/UID/GID,
parent, full command line, working directory and executable are recorded
for every top-N row (bounded: cmdline 512 chars, cwd/exe 256). `state`: `R`/`S`/`D`/`Z` (D = stuck in uninterruptible
I/O, Z = zombie).

Host identity line (one per run/day):

```json
{"schema_version":2,"ts_ms":1763300000000,"server":"valadu","mode":"remote",
 "hostname":"valadu","os":"Debian GNU/Linux 13 (trixie)",
 "kernel":"6.12.117+deb13-amd64","arch":"x86_64",
 "cpu_model":"AMD Ryzen 7 5800H with Radeon Graphics","core_count":16,
 "mem_total_bytes":16089804800,"boot_time_ms":1763200000000,
 "uptime_secs":100000}
```

### Extras fields

| Field | Source | Notes |
|---|---|---|
| `cpu_detail.iowait/steal/softirq_percent` | `/proc/stat` deltas | first tick of a run is missing (delta) |
| `cpu_detail.load_avg_5m/15m` | `/proc/loadavg` | |
| `cpu_detail.per_core_percent` | `/proc/stat` per-core deltas | **every tick**, rounded to 2 decimals; 32–384 cores |
| `cpu_detail.per_core_min/mean/p50/max/p95`, `cores_over_50/90`, `busy_histogram` | same | every tick; compact distribution summary |
| `memory_detail.*` | `/proc/meminfo`, `/proc/vmstat` | cache/buffers/slab/dirty/writeback, swap total/used/rates, oom_kill; rates are first-tick-missing deltas |
| `disk_io[]` | `/proc/diskstats` deltas | whole disks only (partitions, `loop*`, `dm-*`, `sr*` filtered); devices with no I/O in the window are omitted; counter regression (reboot) clamps to 0 |
| `net.*` | `/proc/net/dev` + `Tcp:` in `/proc/net/snmp` | aggregate excludes `lo`; `net.interfaces[]` keeps per-NIC bytes/packets/errors/drops per second |
| `filesystems[]` | local `statvfs` / remote `df -P -T -B1` | per-mount total/used/available/inodes; pseudo filesystems filtered |
| `gpu_detail[].power_w/fan/clocks/pstate` | NVML (local) / `nvidia-smi` (remote) | present only where a GPU is ok |
| `gpu_detail[].throttle_reasons` | `nvidia-smi` (remote) | `0x000…0` / `[Not Active]` normalized to absent |
| `gpu_detail[].sm_active/occupancy/dram/tensor` | DCGM | absent until a host runs DCGM; `dram_active` is filled from NVML memory utilization locally |
| `extras_errors` | measured | number of enabled families with non-empty input that failed to parse this tick |
| `*-host.jsonl` | `/proc`, `/etc/os-release`, `uname`, `nvidia-smi` | one identity line per run/day; never repeated on 5 s metrics ticks |
| `slurm.*` | `sinfo`/`squeue` | only where slurmctld is detected; GPU sub-fields absent when the slurm gpu plugin is off |
| `psi_cpu/mem/io_some` | `/proc/pressure/*` (kernel ≥ 4.20) | flat keys; "some" pressure, 10 s average |
| `extras_ms` | measured | extras collection cost; the scheduler warns (rate-limited) when it exceeds 20 ms |

### GPU three-state

| Situation | `gpu.state` |
|---|---|
| no NVIDIA hardware / driver, remote without `nvidia-smi` | `absent` (warned once) |
| driver present, probe ok | `ok` |
| NVML / `nvidia-smi` runtime failure | `error` (warned, rate-limited; no retry storm) |

## Field availability matrix (v2 run, 2026-11-21)

✓ = observed in the regenerated v2 data; — = absent (deliberate
degradation, not a fault); * = missing on the first tick of a run
(delta metrics).

| Field | sustech | sinotruk | local |
|---|---|---|---|
| per-core vector / histogram | ✓ 384 cores | ✓ 8 cores | ✓ 32 cores |
| `cpu_detail.iowait/steal/softirq_percent`* | ✓ | ✓ | ✓ |
| `psi_*_some` | ✓ | ✓ | ✓ |
| `memory_detail.*` | ✓ | ✓ | ✓ |
| `filesystems[]` | 6 mounts | 2 mounts | 1 mount |
| `net.interfaces[]` | 9 NICs | 2 NICs | 2 NICs |
| GPU state | 2 × L20 `ok` | `absent` | 1 × RTX 5070 Ti `ok` |
| GPU power/clocks/pstate | ✓ | — (no GPU) | ✓ |
| GPU processes | 2 compute | — | 1 compute + 4 graphics |
| `slurm.*` | — (no sinfo) | — (no sinfo) | — (no sinfo) |
| `ProcRow.rss_bytes/threads` | ✓ | ✓ | ✓ |

## Volume

Measured from the v2 run with per-core recorded every tick, all extras on
(5 s metrics, 60 s process snapshots):

| Host | Metrics line | Per day (17 280 ticks) |
|---|---|---|
| sustech (384 cores, 2 GPUs) | ≈ 5.6 KB | ≈ 97 MB |
| sinotruk (8 cores) | ≈ 1.9 KB | ≈ 33 MB |
| local (32 cores, 1 GPU) | ≈ 2.3 KB | ≈ 40 MB |
| **Metrics total** | | **≈ 170 MB/day** |
| Process snapshots (top 50 with user/cmdline/cwd) | ≈ 12–25 KB each | ≈ 18–36 MB/day/host |

With 15 hosts (9 Linux/local + 6 Windows), raw JSONL was roughly **13 GB
for a month** before compression. Completed UTC days are gzip-compressed
in the background; the same month currently occupies about **1.1 GB** on
disk (the live day stays raw). Volume still scales linearly with host
count. The per-core vector and process command lines are the dominant
costs; set `cpu_detail = false` if per-core history is not needed, or
lower `top_n_processes`. Command lines may contain secrets, so protect
the data directory accordingly. Keep external snapshots/backups;
dashboard queries stream `.jsonl`/`.jsonl.gz` and remain read-only.

## Downstream analysis

```bash
# DuckDB: CPU over time across all hosts
duckdb -c "SELECT ts_ms, server, cpu.global_percent
           FROM read_json_auto('data/*/*-metrics.jsonl')"

# jq: iowait history of one host
jq -c 'select(.server=="local") | {ts: .ts_ms, iow: .cpu_detail.iowait_percent}' \
  data/*/local-metrics.jsonl

# DuckDB: disks that were actually busy (util > 10%)
duckdb -c "SELECT ts_ms, server, d.device, d.util_percent, d.await_ms
           FROM read_json_auto('data/*/*-metrics.jsonl'),
                UNNEST(disk_io) t(d)
           WHERE d.util_percent > 10"
```

## Dashboard (read-only)

`dashboard/` is a Bun + React + ECharts web UI over `data/`. It never writes
to the data directory and reads JSONL incrementally (tail reads for the
overview/process snapshot; Workers + streaming line readers for GPU/time
series and per-core heatmaps). The UI is a graphite instrument panel with a
fleet overview that aggregates a chosen **local** date range for reporting, a
host scope with its own tabs (no cross-host numeric comparison), dark/light
themes, 60 s auto-refresh, one-click date presets, per-GPU detail, per-core
occupancy heatmaps, filesystem capacity, disk throughput plus filesystem-usage trends, CPU/memory sparklines,
hoverable absolute disk/memory/GPU figures, GPU processes and explicit
data-gap warnings. Date pickers and chart axes use the browser's local timezone while
the on-disk partitions stay UTC. Visual direction follows
[unslop](https://github.com/heydamir/unslop) by Damir Sokolovsky (CC BY 4.0).

```bash
make install   # bun install
make dev       # binds 0.0.0.0:8899 by default
make build     # dashboard/dist
make start     # serve the production build
make clean     # removes dashboard/dist only — never data/
```

The server binds to `0.0.0.0` so the internal network can reach it; the startup
log prints every LAN URL. Override with `HOST=127.0.0.1` or `PORT=...`.

**Security / views:** `/` and `/brief` serve the public overview only (no sidebar,
cards are not clickable); `/full` adds sidebar, host detail pages and tabs. There is
no authentication: `/full` is not a security boundary and exposes process command
lines and filesystem paths, so share `/` with students and keep `/full` for trusted
operators or put it behind a reverse proxy if needed. `data/` still contains
sensitive process data; keep its filesystem permissions restricted.

See `dashboard/README.md` for the API, environment overrides
(`IVITALS_CONFIG`, `IVITALS_DATA_DIR`, `PORT`, `HOST`) and scan limits.

## Operations

```bash
make collector-start   # detached collector; log: ivitals.log, pid: ivitals.pid
                       # run exactly ONE collector per data directory
make collector-stop
make start-bg          # detached dashboard on 0.0.0.0:8899
make stop
```

Both run outside the terminal (`setsid nohup`), so closing SSH does not stop
monitoring. The dashboard does not poll; press 刷新 after starting or restarting
the collector.

Each host runs in its own tick task, so a slow SSH host only delays itself
(`MissedTickBehavior::Skip` drops its own backlog). The SSH session is reused
per host and reconnected only after a failure, and every remote command is
bounded by `timeout`; blocking threads are sized from the server count
(64–1024). The main loop only waits on signals and writer health.

## Testing

```bash
cargo test
```

- unit tests: parsers, delta clamping, storage date partitioning/compression;
- `tests/no_gpu_smoke.rs`: runs the real binary on a GPU-less machine
  (skipped when a driver is present) — asserts `gpu.state == "absent"`,
  single NVML warn, clean SIGINT shutdown;
- `tests/extras_graceful.rs`: asserts that with every extras source
  unavailable the serialized line contains no extras fields at all —
  no `null`, no pseudo-values — and that counter regressions clamp
  instead of going negative.
