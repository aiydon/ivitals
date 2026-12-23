#!/usr/bin/env python3
"""Windows collector helper for ivitals (WinRM over NTLM).

Invoked by the Rust `WinRmCollector` as:
  python - --host H --port 5985 --user U --password-file FILE \
           --alias A --kind metrics|processes|host --topn N

The password is read from a local file (never passed on the command line;
config.toml only stores the file path). Output is a single JSON object
matching the ivitals schema (extras flattened at top level).
"""
import argparse
import base64
import json
import os
import socket
import sys
import time
import zlib

try:
    import winrm
except ImportError:
    sys.stderr.write("winrm_collect.py requires pywinrm (run: make winrm-install)\n")
    sys.exit(2)


def now_ms():
    return int(time.time() * 1000)


def as_list(value):
    if value is None:
        return []
    return value if isinstance(value, list) else [value]


def as_float(value, default=None):
    try:
        if value is None:
            return default
        text = str(value).strip()
        if text == "" or text.upper() in ("[N/A]", "N/A"):
            return default
        return float(text)
    except (TypeError, ValueError):
        return default


def as_int(value, default=None):
    v = as_float(value, None)
    return int(round(v)) if v is not None else default


def read_password(path):
    with open(os.path.expanduser(path), "r", encoding="utf-8") as fh:
        return fh.read().rstrip("\r\n")


def make_session(args, timeout):
    password = read_password(args.password_file)
    return winrm.Session(
        f"http://{args.host}:{args.port}/wsman",
        auth=(args.user, password),
        transport="ntlm",
        read_timeout_sec=timeout,
        operation_timeout_sec=max(10, timeout - 5),
    )


def run_ps_with_session(session, script):
    # Windows cmd.exe limits the encoded command to ~8191 chars. Compress the
    # PowerShell script and send a tiny decompressor wrapper instead of the
    # full UTF-16/base64 script.
    comp = zlib.compressobj(9, zlib.DEFLATED, -15)
    raw = comp.compress(script.encode("utf-8")) + comp.flush()
    payload = base64.b64encode(raw).decode("ascii")
    wrapper = (
        "$d=[Convert]::FromBase64String('" + payload + "');"
        "$m=New-Object IO.MemoryStream(,$d);"
        "$g=New-Object IO.Compression.DeflateStream($m,[IO.Compression.CompressionMode]::Decompress);"
        "$r=New-Object IO.StreamReader($g);"
        "$c=$r.ReadToEnd();$r.Close();Invoke-Expression $c"
    )
    res = session.run_ps(wrapper)
    out = res.std_out.decode("utf-8-sig", "replace").strip()
    err = res.std_err.decode("utf-8-sig", "replace").strip()
    if res.status_code != 0:
        raise RuntimeError(f"powershell exited {res.status_code}: {(err or out)[:500]}")
    if not out:
        raise RuntimeError("empty powershell output")
    return json.loads(out)


def run_ps(args, script, timeout):
    return run_ps_with_session(make_session(args, timeout), script)


METRICS_PS = r'''
$ErrorActionPreference = 'Stop'
$os = Get-CimInstance Win32_OperatingSystem
$cs = Get-CimInstance Win32_ComputerSystem
$perfCpu = @(Get-CimInstance Win32_PerfFormattedData_Counters_ProcessorInformation -ErrorAction SilentlyContinue)
$cores = @($perfCpu | Where-Object { $_.Name -match '^\d+,\d+$' } | Sort-Object { $p = $_.Name -split ','; [int]$p[0] * 10000 + [int]$p[1] } | ForEach-Object { [double]$_.PercentProcessorTime })
$cpuFallback = 0.0
if ($cores.Count -eq 0) {
  $logical = [int]$cs.NumberOfLogicalProcessors
  $snap = @{}
  Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object { $_.ProcessId -ne 0 -and $_.Name -ne 'System Idle Process' } | ForEach-Object { $snap[[int]$_.ProcessId] = [int64]$_.UserModeTime + [int64]$_.KernelModeTime }
  $sw = [Diagnostics.Stopwatch]::StartNew(); Start-Sleep -Milliseconds 500; $sw.Stop()
  $delta = 0
  Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object { $_.ProcessId -ne 0 -and $_.Name -ne 'System Idle Process' } | ForEach-Object { $k = [int]$_.ProcessId; if ($snap.ContainsKey($k)) { $now = [int64]$_.UserModeTime + [int64]$_.KernelModeTime; if ($now -gt $snap[$k]) { $delta += $now - $snap[$k] } } }
  if ($sw.ElapsedMilliseconds -gt 0) { $cpuFallback = [Math]::Min(100.0, ($delta / 10000.0) / ($sw.ElapsedMilliseconds * [Math]::Max(1, $logical)) * 100.0) }
}
$memPerf = Get-CimInstance Win32_PerfFormattedData_PerfOS_Memory -ErrorAction SilentlyContinue
$sysPerf = Get-CimInstance Win32_PerfFormattedData_PerfOS_System -ErrorAction SilentlyContinue
$pagefiles = @(Get-CimInstance Win32_PageFileUsage -ErrorAction SilentlyContinue)
$disks = @(Get-CimInstance Win32_PerfFormattedData_PerfDisk_PhysicalDisk -ErrorAction SilentlyContinue | Where-Object { $_.Name -ne '_Total' })
$nets = @(Get-CimInstance Win32_PerfFormattedData_Tcpip_NetworkInterface -ErrorAction SilentlyContinue | Where-Object { $_.Name -notmatch 'Loopback|isatap|Teredo|Pseudo|WAN Miniport' })
$tcp = Get-CimInstance Win32_PerfFormattedData_Tcpip_TCPv4 -ErrorAction SilentlyContinue | Select-Object -First 1
$fs = @(Get-CimInstance Win32_LogicalDisk -Filter "DriveType=3")
[pscustomobject]@{
  total_kb = [int64]$os.TotalVisibleMemorySize
  free_kb = [int64]$os.FreePhysicalMemory
  logical = [int]$cs.NumberOfLogicalProcessors
  cores = @($cores)
  cpu_fallback = [double]$cpuFallback
  queue_len = [double]$sysPerf.ProcessorQueueLength
  cache = [int64]$memPerf.CacheBytes
  page_alloc_mb = [int64](($pagefiles | Measure-Object -Property AllocatedBaseSize -Sum).Sum)
  page_used_mb = [int64](($pagefiles | Measure-Object -Property CurrentUsage -Sum).Sum)
  disks = @($disks | ForEach-Object { [pscustomobject]@{ name=[string]$_.Name; pct=[double]$_.PercentDiskTime; q=[double]$_.AvgDiskQueueLength; rb=[int64]$_.DiskReadBytesPersec; wb=[int64]$_.DiskWriteBytesPersec; ri=[int64]$_.DiskReadsPersec; wi=[int64]$_.DiskWritesPersec } })
  nets = @($nets | ForEach-Object { [pscustomobject]@{ name=[string]$_.Name; rx=[int64]$_.BytesReceivedPersec; tx=[int64]$_.BytesSentPersec; rp=[int64]$_.PacketsReceivedPersec; tp=[int64]$_.PacketsSentPersec; re=[int64]$_.PacketsReceivedErrors; te=[int64]$_.PacketsOutboundErrors; rd=[int64]$_.PacketsReceivedDiscarded; td=[int64]$_.PacketsOutboundDiscarded } })
  tcp_segments = [double]$tcp.SegmentsPersec
  tcp_retrans = [double]$tcp.SegmentsRetransmittedPersec
  fs = @($fs | ForEach-Object { [pscustomobject]@{ id=[string]$_.DeviceID; total=[int64]$_.Size; free=[int64]$_.FreeSpace; type=[string]$_.FileSystem } })
} | ConvertTo-Json -Depth 8 -Compress
'''

GPU_PS = r'''
$ErrorActionPreference = 'Stop'
$smi = Get-Command nvidia-smi -ErrorAction SilentlyContinue
if (-not $smi) {
  foreach ($p in @("$env:SystemRoot\System32\nvidia-smi.exe", "$env:ProgramFiles\NVIDIA Corporation\NVSMI\nvidia-smi.exe")) {
    if (Test-Path $p) { $smi = [pscustomobject]@{ Source = $p }; break }
  }
}
$gpuOk = $false
$gpuErr = ''
$gpuLines = @()
if ($smi) {
  try {
    $raw = @(& $smi.Source --query-gpu=index,name,utilization.gpu,utilization.memory,memory.used,memory.total,temperature.gpu,power.draw,fan.speed,clocks.sm,clocks.mem,pstate,clocks_throttle_reasons.active --format=csv,noheader,nounits 2>$null)
    if ($LASTEXITCODE -eq 0) { $gpuOk = $true; $gpuLines = @($raw | ForEach-Object { [string]$_ }) }
    else { $gpuErr = 'nvidia-smi failed' }
  } catch { $gpuErr = [string]$_.Exception.Message }
}
[pscustomobject]@{
  gpu_ok = $gpuOk
  gpu_err = $gpuErr
  gpu_lines = @($gpuLines)
} | ConvertTo-Json -Depth 4 -Compress
'''

HOST_PS = r'''
$ErrorActionPreference = 'Stop'
$os = Get-CimInstance Win32_OperatingSystem
$cs = Get-CimInstance Win32_ComputerSystem
$cpus = @(Get-CimInstance Win32_Processor)
$smi = Get-Command nvidia-smi -ErrorAction SilentlyContinue
if (-not $smi) {
  foreach ($p in @("$env:SystemRoot\System32\nvidia-smi.exe", "$env:ProgramFiles\NVIDIA Corporation\NVSMI\nvidia-smi.exe")) {
    if (Test-Path $p) { $smi = [pscustomobject]@{ Source = $p }; break }
  }
}
$gpus = @()
if ($smi) {
  try { $gpus = @(& $smi.Source --query-gpu=name --format=csv,noheader,nounits 2>$null) } catch {}
}
[pscustomobject]@{
  hostname = [string]$env:COMPUTERNAME
  os = [string]$os.Caption
  kernel = [string]$os.Version
  arch = [string]$env:PROCESSOR_ARCHITECTURE
  cpu_model = [string]($cpus | Select-Object -First 1).Name
  physical_cores = [int](($cpus | Measure-Object -Property NumberOfCores -Sum).Sum)
  core_count = [int]$cs.NumberOfLogicalProcessors
  mem_total_kb = [int64]$os.TotalVisibleMemorySize
  uptime_secs = [int64]((Get-Date) - $os.LastBootUpTime).TotalSeconds
  gpu_models = @($gpus | ForEach-Object { [string]$_ })
} | ConvertTo-Json -Depth 6 -Compress
'''

PROCESSES_PS = r'''
$ErrorActionPreference = 'Stop'
$logical = [int](Get-CimInstance Win32_ComputerSystem).NumberOfLogicalProcessors
$totalMem = [int64](Get-CimInstance Win32_OperatingSystem).TotalVisibleMemorySize * 1024
$perf = @{}
$perfOk = $false
try {
  Get-CimInstance Win32_PerfFormattedData_PerfProc_Process -ErrorAction Stop | ForEach-Object {
    if ($_.IDProcess -gt 0) { $perf[[int]$_.IDProcess] = [double]$_.PercentProcessorTime }
  }
  $perfOk = $true
} catch {}
$cpuDelta = @{}
if (-not $perfOk) {
  $procs0 = @(Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne 0 -and $_.Name -ne 'System Idle Process' })
  $before = @{}
  foreach ($p in $procs0) { $before[[int]$p.ProcessId] = [int64]$p.UserModeTime + [int64]$p.KernelModeTime }
  $sw = [Diagnostics.Stopwatch]::StartNew(); Start-Sleep -Milliseconds 500; $sw.Stop()
  $procs0 = @(Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne 0 -and $_.Name -ne 'System Idle Process' })
  foreach ($p in $procs0) {
    $k = [int]$p.ProcessId
    if ($before.ContainsKey($k) -and $sw.ElapsedMilliseconds -gt 0) {
      $now = [int64]$p.UserModeTime + [int64]$p.KernelModeTime
      if ($now -gt $before[$k]) {
        $cpuDelta[$k] = [Math]::Round((($now - $before[$k]) / 10000.0) / ($sw.ElapsedMilliseconds * [Math]::Max(1, $logical)) * 100.0, 1)
      }
    }
  }
}
$procs = @(Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne 0 -and $_.Name -ne 'System Idle Process' })
$map = @{}
foreach ($p in $procs) { $map[[int]$p.ProcessId] = [string]$p.Name }
$rows = foreach ($p in $procs) {
  $pid2 = [int]$p.ProcessId
  $cpu = 0.0
  if ($perf.ContainsKey($pid2)) { $cpu = [Math]::Round([double]$perf[$pid2] / [Math]::Max(1, $logical), 1) }
  elseif ($cpuDelta.ContainsKey($pid2)) { $cpu = [double]$cpuDelta[$pid2] }
  $memPct = if ($totalMem -gt 0) { [Math]::Round(($p.WorkingSetSize / $totalMem) * 100, 1) } else { 0.0 }
  $cum = [int64](($p.UserModeTime + $p.KernelModeTime) / 10000)
  $start = 0
  if ($p.CreationDate) { $start = [int64](([DateTime]$p.CreationDate - [DateTime]'1970-01-01').TotalMilliseconds) }
  $parent = ''
  if ($map.ContainsKey([int]$p.ParentProcessId)) { $parent = $map[[int]$p.ParentProcessId] }
  [pscustomobject]@{
    pid = $pid2; ppid = [int]$p.ParentProcessId; name = [string]$p.Name; user = '';
    cmdline = [string]$p.CommandLine; exe = [string]$p.ExecutablePath; parent_name = $parent;
    cpu_percent = $cpu; mem_percent = $memPct; rss_bytes = [int64]$p.WorkingSetSize; threads = [int]$p.ThreadCount;
    cum_cpu_ms = $cum; start_time_ms = $start
  }
}
$top = @($rows | Sort-Object @{Expression={$_.cpu_percent};Descending=$true}, @{Expression={$_.mem_percent};Descending=$true} | Select-Object -First __TOPN__)
$topIds = @($top | ForEach-Object { [int]$_.pid })
$owners = @{}
foreach ($p in $procs) {
  if ($topIds -contains [int]$p.ProcessId) {
    try {
      $o = Invoke-CimMethod -InputObject $p -MethodName GetOwner
      if ($o.ReturnValue -eq 0) {
        if ($o.Domain) { $owners[[int]$p.ProcessId] = "$($o.Domain)\$($o.User)" }
        else { $owners[[int]$p.ProcessId] = [string]$o.User }
      }
    } catch {}
  }
}
foreach ($r in $top) { if ($owners.ContainsKey([int]$r.pid)) { $r.user = $owners[[int]$r.pid] } }
$smi = Get-Command nvidia-smi -ErrorAction SilentlyContinue
if (-not $smi) {
  foreach ($p in @("$env:SystemRoot\System32\nvidia-smi.exe", "$env:ProgramFiles\NVIDIA Corporation\NVSMI\nvidia-smi.exe")) {
    if (Test-Path $p) { $smi = [pscustomobject]@{ Source = $p }; break }
  }
}
$gpuApps = @(); $gpuIds = @()
if ($smi) {
  try {
    $gpuApps = @(& $smi.Source --query-compute-apps=gpu_uuid,pid,process_name,used_memory --format=csv,noheader,nounits 2>$null)
    $gpuIds = @(& $smi.Source --query-gpu=index,uuid --format=csv,noheader,nounits 2>$null)
  } catch {}
}
[pscustomobject]@{
  total_procs = $rows.Count
  total_threads = [int64](($rows | Measure-Object -Property threads -Sum).Sum)
  processes = @($top)
  gpu_apps = @($gpuApps | ForEach-Object { [string]$_ })
  gpu_ids = @($gpuIds | ForEach-Object { [string]$_ })
} | ConvertTo-Json -Depth 7 -Compress
'''


def metrics(args):
    started = time.time()
    session = make_session(args, args.timeout)
    raw = run_ps_with_session(session, METRICS_PS)
    gpu_raw = run_ps_with_session(session, GPU_PS)
    raw["gpu_ok"] = gpu_raw.get("gpu_ok")
    raw["gpu_err"] = gpu_raw.get("gpu_err")
    raw["gpu_lines"] = gpu_raw.get("gpu_lines")
    total_kb = as_int(raw.get("total_kb"), 0) or 0
    free_kb = as_int(raw.get("free_kb"), 0) or 0
    total_bytes = total_kb * 1024
    available = free_kb * 1024
    used = max(0, total_bytes - available)
    logical = as_int(raw.get("logical"), 0) or 0
    cores = [max(0.0, min(100.0, as_float(c, 0.0) or 0.0)) for c in as_list(raw.get("cores"))]
    if cores:
        global_pct = sum(cores) / len(cores)
    else:
        global_pct = max(0.0, min(100.0, as_float(raw.get("cpu_fallback"), 0.0) or 0.0))
    queue_len = as_float(raw.get("queue_len"), 0.0) or 0.0

    histogram = [0] * 10
    for value in cores:
        histogram[min(9, int(value // 10))] += 1

    gpu_ok = bool(raw.get("gpu_ok"))
    gpu_err = str(raw.get("gpu_err") or "")
    gpu_lines = [str(x) for x in as_list(raw.get("gpu_lines")) if str(x).strip()]
    if gpu_ok and gpu_lines:
        return build_metrics(args, started, raw, total_bytes, used, available, logical, cores,
                             global_pct, queue_len, histogram, gpu_lines)
    if not gpu_ok and gpu_err:
        gpu = {"state": "error", "message": gpu_err[:200]}
    else:
        gpu = {"state": "absent"}
    return build_metrics(args, started, raw, total_bytes, used, available, logical, cores,
                         global_pct, queue_len, histogram, [], gpu)


def percentile(values, p):
    if not values:
        return 0.0
    ordered = sorted(values)
    idx = min(len(ordered) - 1, int(round((len(ordered) - 1) * p)))
    return ordered[idx]


def build_metrics(args, started, raw, total_bytes, used, available, logical, cores,
                  global_pct, queue_len, histogram, gpu_lines, gpu_override=None):
    gpu_summary = []
    gpu_detail = []
    for line in gpu_lines:
        parts = [p.strip() for p in line.split(",")]
        if len(parts) < 7:
            continue
        index = as_int(parts[0], 0)
        if index is None:
            continue
        name = parts[1]
        util = as_int(parts[2], 0) or 0
        mem_used = as_int(parts[4], 0) or 0
        mem_total = as_int(parts[5], 0) or 0
        temp = as_float(parts[6], 0.0) or 0.0
        item = {
            "index": index,
            "name": name,
            "util_percent": util,
            "mem_used_mb": mem_used,
            "mem_total_mb": mem_total,
            "temp_c": temp,
        }
        if mem_total > 0:
            item["mem_util_percent"] = round(mem_used / mem_total * 100, 2)
        if len(parts) >= 13:
            power = as_float(parts[7], None)
            if power is not None:
                item["power_w"] = round(power, 2)
            fan = as_int(parts[8], None)
            if fan is not None:
                item["fan_percent"] = fan
            sm = as_int(parts[9], None)
            if sm is not None:
                item["sm_clock_mhz"] = sm
            memclk = as_int(parts[10], None)
            if memclk is not None:
                item["mem_clock_mhz"] = memclk
            pstate = parts[11] or None
            if pstate:
                item["pstate"] = pstate
            detail = {"index": index}
            if power is not None:
                detail["power_w"] = int(round(power))
            if fan is not None:
                detail["fan_percent"] = fan
            if sm is not None:
                detail["sm_clock_mhz"] = sm
            if memclk is not None:
                detail["mem_clock_mhz"] = memclk
            if pstate:
                detail["pstate"] = pstate
            if len(parts) > 12 and parts[12]:
                detail["throttle_reasons"] = ",".join(parts[12:])
            gpu_detail.append(detail)
        gpu_summary.append(item)
    if gpu_override is not None:
        gpu = gpu_override
    elif gpu_summary:
        gpu = {"state": "ok", "gpus": gpu_summary}
    else:
        gpu = {"state": "absent"}

    disks = []
    for d in as_list(raw.get("disks")):
        rb = as_int(d.get("rb"), 0) or 0
        wb = as_int(d.get("wb"), 0) or 0
        ri = as_int(d.get("ri"), 0) or 0
        wi = as_int(d.get("wi"), 0) or 0
        iops = ri + wi
        if rb == 0 and wb == 0 and iops == 0 and (as_float(d.get("pct"), 0.0) or 0.0) == 0:
            continue
        q = as_float(d.get("q"), 0.0) or 0.0
        disks.append({
            "device": str(d.get("name") or ""),
            "util_percent": round(max(0.0, min(100.0, as_float(d.get("pct"), 0.0) or 0.0)), 2),
            "await_ms": round(q * 1000.0 / max(1, iops), 2),
            "read_bytes_per_s": rb,
            "write_bytes_per_s": wb,
            "iops": iops,
        })

    ifaces = []
    rx = tx = rp = tp = re = te = rd = td = 0
    for n in as_list(raw.get("nets")):
        item = {
            "name": str(n.get("name") or ""),
            "rx_bytes_per_s": as_int(n.get("rx"), 0) or 0,
            "tx_bytes_per_s": as_int(n.get("tx"), 0) or 0,
            "rx_packets_per_s": as_int(n.get("rp"), 0) or 0,
            "tx_packets_per_s": as_int(n.get("tp"), 0) or 0,
            "rx_errors_per_s": float(as_int(n.get("re"), 0) or 0),
            "tx_errors_per_s": float(as_int(n.get("te"), 0) or 0),
            "rx_drops_per_s": float(as_int(n.get("rd"), 0) or 0),
            "tx_drops_per_s": float(as_int(n.get("td"), 0) or 0),
        }
        ifaces.append(item)
        rx += item["rx_bytes_per_s"]; tx += item["tx_bytes_per_s"]
        rp += item["rx_packets_per_s"]; tp += item["tx_packets_per_s"]
        re += item["rx_errors_per_s"]; te += item["tx_errors_per_s"]
        rd += item["rx_drops_per_s"]; td += item["tx_drops_per_s"]
    ifaces.sort(key=lambda x: x["rx_bytes_per_s"] + x["tx_bytes_per_s"], reverse=True)
    segments = as_float(raw.get("tcp_segments"), 0.0) or 0.0
    retrans = as_float(raw.get("tcp_retrans"), 0.0) or 0.0
    net = {
        "rx_bytes_per_s": rx, "tx_bytes_per_s": tx,
        "retrans_percent": round(retrans / segments * 100.0, 4) if segments > 0 else 0.0,
        "interfaces": ifaces,
    }

    filesystems = []
    for f in as_list(raw.get("fs")):
        total = as_int(f.get("total"), 0) or 0
        free = as_int(f.get("free"), 0) or 0
        if total <= 0:
            continue
        used_fs = max(0, total - free)
        filesystems.append({
            "device": str(f.get("id") or ""),
            "mount": f"{f.get('id')}\\",
            "fstype": str(f.get("type") or ""),
            "total_bytes": total,
            "used_bytes": used_fs,
            "available_bytes": free,
            "used_percent": round(used_fs / total * 100.0, 2),
            "inodes_total": 0,
            "inodes_free": 0,
        })

    page_alloc = (as_int(raw.get("page_alloc_mb"), 0) or 0) * 1024 * 1024
    page_used = (as_int(raw.get("page_used_mb"), 0) or 0) * 1024 * 1024
    cache = as_int(raw.get("cache"), 0) or 0
    cpu_detail = {
        "iowait_percent": 0.0, "steal_percent": 0.0, "softirq_percent": 0.0,
        "load_avg_5m": 0.0, "load_avg_15m": 0.0,
    }
    if cores:
        ordered = sorted(cores)
        p95 = ordered[min(len(ordered) - 1, int(round((len(ordered) - 1) * 0.95)))]
        cpu_detail.update({
            "per_core_percent": [round(c, 2) for c in cores],
            "per_core_min_percent": round(min(cores), 2),
            "per_core_mean_percent": round(sum(cores) / len(cores), 2),
            "per_core_p50_percent": round(percentile(cores, 0.5), 2),
            "per_core_max_percent": round(max(cores), 2),
            "per_core_p95_percent": round(p95, 2),
            "cores_over_50": sum(1 for c in cores if c > 50),
            "cores_over_90": sum(1 for c in cores if c > 90),
            "busy_histogram": histogram,
        })
    ts_ms = now_ms()
    out = {
        "schema_version": 2,
        "ts_ms": ts_ms,
        "server": args.alias,
        "mode": "winrm",
        "collect_ms": int((time.time() - started) * 1000),
        "cpu": {"global_percent": round(global_pct, 1), "core_count": logical, "load_avg_1m": round(queue_len, 2)},
        "memory": {"total_bytes": total_bytes, "used_bytes": used, "available_bytes": available},
        "gpu": gpu,
        "cpu_detail": cpu_detail,
        "memory_detail": {
            "cache_bytes": cache, "buffers_bytes": 0, "slab_bytes": 0,
            "dirty_bytes": 0, "writeback_bytes": 0,
            "swap_total_bytes": page_alloc, "swap_used_bytes": page_used,
            "swap_in_bytes_per_s": 0, "swap_out_bytes_per_s": 0, "oom_kill_count": 0,
        },
        "disk_io": disks,
        "net": net,
        "filesystems": filesystems,
        "extras_ms": int((time.time() - started) * 1000),
    }
    if gpu_detail:
        out["gpu_detail"] = gpu_detail
    return out


def host(args):
    raw = run_ps(args, HOST_PS, args.timeout)
    ts_ms = now_ms()
    total_kb = as_int(raw.get("mem_total_kb"), 0) or 0
    gpu_models = [str(g).strip() for g in as_list(raw.get("gpu_models")) if str(g).strip()]
    return {
        "schema_version": 2,
        "ts_ms": ts_ms,
        "server": args.alias,
        "mode": "winrm",
        "hostname": str(raw.get("hostname") or ""),
        "os": str(raw.get("os") or ""),
        "kernel": str(raw.get("kernel") or ""),
        "arch": str(raw.get("arch") or ""),
        "cpu_model": str(raw.get("cpu_model") or ""),
        "core_count": as_int(raw.get("core_count"), 0) or 0,
        "physical_cores": as_int(raw.get("physical_cores"), 0) or 0,
        "mem_total_bytes": total_kb * 1024,
        "uptime_secs": as_int(raw.get("uptime_secs"), 0) or 0,
        "gpu_models": gpu_models,
    }


def processes(args):
    started = time.time()
    script = PROCESSES_PS.replace("__TOPN__", str(args.topn))
    raw = run_ps(args, script, args.timeout)
    rows = []
    for p in as_list(raw.get("processes")):
        row = {
            "pid": as_int(p.get("pid"), 0) or 0,
            "ppid": as_int(p.get("ppid"), 0) or 0,
            "name": str(p.get("name") or ""),
            "cpu_percent": float(as_float(p.get("cpu_percent"), 0.0) or 0.0),
            "mem_percent": float(as_float(p.get("mem_percent"), 0.0) or 0.0),
            "rss_bytes": as_int(p.get("rss_bytes"), 0) or 0,
            "threads": as_int(p.get("threads"), 0) or 0,
            "cum_cpu_ms": as_int(p.get("cum_cpu_ms"), 0) or 0,
        }
        if as_int(p.get("start_time_ms"), 0):
            row["start_time_ms"] = as_int(p.get("start_time_ms"), 0)
        if p.get("user"):
            row["user"] = str(p.get("user"))
        if p.get("cmdline"):
            row["cmdline"] = str(p.get("cmdline"))
        if p.get("exe"):
            row["exe"] = str(p.get("exe"))
        if p.get("parent_name"):
            row["parent_name"] = str(p.get("parent_name"))
        rows.append(row)

    uuid_map = {}
    for line in as_list(raw.get("gpu_ids")):
        parts = [x.strip() for x in str(line).split(",")]
        if len(parts) >= 2:
            idx = as_int(parts[0], None)
            if idx is not None:
                uuid_map[parts[1]] = idx
    gpu_processes = []
    for line in as_list(raw.get("gpu_apps")):
        parts = [x.strip() for x in str(line).split(",")]
        if len(parts) < 4:
            continue
        gpu_processes.append({
            "gpu_index": uuid_map.get(parts[0], 0),
            "gpu_uuid": parts[0],
            "pid": as_int(parts[1], 0) or 0,
            "name": parts[2],
            "mem_mb": as_int(parts[3], None),
            "kind": "compute",
        })
    return {
        "schema_version": 2,
        "ts_ms": now_ms(),
        "server": args.alias,
        "mode": "winrm",
        "collect_ms": int((time.time() - started) * 1000),
        "top_n": args.topn,
        "total_procs": as_int(raw.get("total_procs"), 0) or 0,
        "total_threads": as_int(raw.get("total_threads"), 0) or 0,
        "gpu_processes": gpu_processes,
        "processes": rows,
    }



def precheck_tcp(host, port, timeout):
    """Fail fast with a classified error when the WinRM port is unreachable."""
    wait = max(1, min(5, timeout))
    try:
        with socket.create_connection((host, port), timeout=wait):
            return
    except socket.gaierror as exc:
        raise OSError(f"DNS resolve failed for {host}: {exc}") from exc
    except ConnectionRefusedError as exc:
        raise ConnectionRefusedError(f"Connection refused by {host}:{port}") from exc
    except TimeoutError as exc:
        raise TimeoutError(f"TCP connect to {host}:{port} timed out after {wait}s") from exc
    except OSError as exc:
        raise OSError(f"TCP connect to {host}:{port} failed: {exc}") from exc


def classify_error(exc):
    """Map transport/auth failures to stable diagnostic categories."""
    name = type(exc).__name__.lower()
    text = f"{type(exc).__name__}: {exc}"
    low = text.lower()
    if (
        "invalidcredentials" in name
        or "401" in text
        or "unauthorized" in low
        or "access is denied" in low
        or "access denied" in low
    ):
        return "auth_failed"
    if "dnserror" in low or "dns resolve" in low or "name or service not known" in low:
        return "dns_error"
    if (
        "connecttimeout" in name
        or "connect timeout" in low
        or "connection timed out" in low
        or ("tcp connect" in low and "timed out" in low)
    ):
        return "connect_timeout"
    if (
        "connectionrefused" in name
        or "connection refused" in low
        or "actively refused" in low
    ):
        return "port_closed"
    if "readtimeout" in name or "timed out" in low or "timeout" in low:
        return "timeout"
    if "newconnectionerror" in name or "max retries exceeded" in low or "failed to establish" in low:
        return "network_unreachable"
    if "winrmtransport" in name:
        return "winrm_transport_error"
    if "powershell exited" in low:
        return "powershell_failed"
    if "empty powershell output" in low:
        return "powershell_empty"
    return "collection_failed"


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--host", required=True)
    parser.add_argument("--port", type=int, default=5985)
    parser.add_argument("--user", required=True)
    parser.add_argument("--password-file", required=True)
    parser.add_argument("--alias", required=True)
    parser.add_argument("--kind", choices=["metrics", "processes", "host"], required=True)
    parser.add_argument("--topn", type=int, default=50)
    parser.add_argument("--timeout", type=int, default=30)
    args = parser.parse_args()
    socket.setdefaulttimeout(max(5, args.timeout))
    try:
        precheck_tcp(args.host, args.port, args.timeout)
        if args.kind == "metrics":
            out = metrics(args)
        elif args.kind == "host":
            out = host(args)
        else:
            out = processes(args)
        sys.stdout.write(json.dumps(out, ensure_ascii=False, separators=(",", ":")) + "\n")
    except Exception as exc:
        kind = classify_error(exc)
        payload = json.dumps(
            {"kind": kind, "message": str(exc)},
            ensure_ascii=False,
        )
        sys.stderr.write(f"IVITALS_ERROR {payload}\n")
        sys.exit(1)


if __name__ == "__main__":
    main()
