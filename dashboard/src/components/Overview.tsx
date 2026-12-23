import {
  formatBytes,
  formatDateTime,
  formatDuration,
  formatPercent,
  formatRate,
  formatTime,
  relativeTime,
} from "../format";
import { estimateFlops, formatTflops } from "../shared/flops";
import type { OverviewServer } from "../shared/types";

const STATUS_LABEL: Record<OverviewServer["status"], string> = {
  online: "在线",
  stale: "数据过期",
  "no-data": "无数据",
  inventory: "未接入",
};

function Status({ status }: { status: OverviewServer["status"] }) {
  return (
    <span className={`status ${status}`}>
      <span className="status-dot" aria-hidden="true" />
      {STATUS_LABEL[status]}
    </span>
  );
}

function Stat({
  label,
  value,
  note,
  meter,
}: {
  label: string;
  value: string;
  note?: string;
  meter?: number | null;
}) {
  return (
    <div className="host-stat">
      <span className="stat-label">{label}</span>
      <strong className="stat-value">{value}</strong>
      {note && <span className="stat-note mono">{note}</span>}
      {meter !== undefined && (
        <span className="meter" aria-hidden="true">
          <span
            className="meter-fill"
            style={{ width: `${meter === null ? 0 : Math.max(0, Math.min(100, meter))}%` }}
          />
        </span>
      )}
    </div>
  );
}

function HostLogo({ os }: { os: string }) {
  const text = (os || "").toLowerCase();
  const kind = text.includes("windows")
    ? "windows"
    : text.includes("ubuntu")
      ? "ubuntu"
      : text.includes("debian")
        ? "debian"
        : text.includes("fedora")
          ? "fedora"
          : text.includes("linux")
            ? "linux"
            : "linux";
  const color =
    kind === "windows"
      ? "#00a4ef"
      : kind === "ubuntu"
        ? "#e95420"
        : kind === "debian"
          ? "#a81d33"
          : kind === "fedora"
            ? "#4a88c7"
            : "currentColor";
  if (kind === "windows") {
    return (
      <svg viewBox="0 0 120 120" fill="none" aria-hidden="true" style={{ color }}>
        <rect x="18" y="18" width="38" height="38" rx="4" fill="currentColor" />
        <rect x="64" y="18" width="38" height="38" rx="4" fill="currentColor" />
        <rect x="18" y="64" width="38" height="38" rx="4" fill="currentColor" />
        <rect x="64" y="64" width="38" height="38" rx="4" fill="currentColor" />
      </svg>
    );
  }
  if (kind === "ubuntu") {
    return (
      <svg viewBox="0 0 120 120" fill="none" aria-hidden="true" style={{ color }}>
        <circle cx="60" cy="60" r="36" stroke="currentColor" strokeWidth="6" />
        <circle cx="60" cy="60" r="11" stroke="currentColor" strokeWidth="5" />
        <circle cx="60" cy="21" r="7" fill="currentColor" />
        <circle cx="93.5" cy="81" r="7" fill="currentColor" />
        <circle cx="26.5" cy="81" r="7" fill="currentColor" />
      </svg>
    );
  }
  if (kind === "debian") {
    return (
      <svg viewBox="0 0 120 120" fill="none" aria-hidden="true" style={{ color }}>
        <path
          d="M62 16c28 0 44 20 44 44 0 26-20 44-46 44-24 0-44-18-44-42 0-20 15-36 35-36 18 0 32 13 32 31 0 15-11 27-26 27-12 0-22-9-22-21 0-10 8-18 18-18 8 0 14 5 14 13 0 6-5 11-11 11-5 0-9-4-9-9 0-4 3-7 7-7"
          stroke="currentColor"
          strokeWidth="6"
          strokeLinecap="round"
        />
      </svg>
    );
  }
  if (kind === "fedora") {
    return (
      <svg viewBox="0 0 120 120" fill="currentColor" aria-hidden="true" style={{ color }}>
        <path d="M82 22c-20 0-32 12-32 32v9H39v14h11v21h15V77h12V63H65v-8c0-9 5-14 14-14h5V22h-2z" />
        <circle cx="86" cy="88" r="8" opacity="0.55" />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 120 120" fill="none" aria-hidden="true" style={{ color }}>
      <ellipse cx="60" cy="68" rx="30" ry="34" fill="currentColor" opacity="0.9" />
      <circle cx="60" cy="36" r="21" fill="currentColor" />
      <ellipse cx="60" cy="72" rx="18" ry="23" fill="var(--raised)" />
      <path d="M60 49l-12 8h24z" fill="currentColor" />
      <circle cx="51" cy="34" r="3" fill="var(--raised)" />
      <circle cx="69" cy="34" r="3" fill="var(--raised)" />
      <path d="M36 66c-10 8-12 20-4 24 6 3 12-6 14-16M84 66c10 8 12 20 4 24-6 3-12-6-14-16" fill="currentColor" />
      <path d="M40 100c0-6 9-9 20-9s20 3 20 9-9 7-20 7-20-1-20-7z" fill="currentColor" />
    </svg>
  );
}

function NeofetchCard({
  server,
  flops,
  inventory,
}: {
  server: OverviewServer;
  flops: ReturnType<typeof estimateFlops>;
  inventory: boolean;
}) {
  const host = server.hostMeta;
  const hostname = host?.hostname ?? server.host ?? server.alias;
  const os = host?.os ?? server.os ?? (inventory ? "待接入" : server.mode);
  const cpuModel = host?.cpuModel ?? server.cpuModel ?? "—";
  const physical = host?.physicalCores ?? server.cpuCores ?? null;
  const logical = host?.coreCount ?? null;
  const memory = host?.memTotalBytes
    ? formatBytes(host.memTotalBytes)
    : server.memoryGb
      ? `${server.memoryGb} GiB`
      : "—";
  const gpuText = inventory
    ? server.gpuModel
      ? `${server.gpuCount ?? 0} × ${server.gpuModel}`
      : "无 / 未知"
    : server.gpus.length > 0
      ? `${server.gpus.length} × ${server.gpus[0].name}`
      : host?.gpuModels.length
        ? `${host.gpuModels.length} × ${host.gpuModels[0]}`
        : "无";
  const uptime =
    host?.uptimeSecs !== null && host?.uptimeSecs !== undefined
      ? formatDuration(host.uptimeSecs * 1000)
      : inventory
        ? "—"
        : "—";
  const cores =
    physical !== null || logical !== null
      ? [physical !== null ? `${physical}C` : null, logical !== null ? `${logical}T` : null]
          .filter(Boolean)
          .join(" / ")
      : "—";
  const rows: Array<[string, string]> = [
    ["OS", os],
    ["Host", hostname],
    ["CPU", cpuModel],
    ["Cores", cores],
    ["Memory", memory],
    ["GPU", gpuText],
    ["Compute", `${formatTflops(flops.totalTflops)} (FP32)`],
    ["Location", [server.location, server.rack, server.category].filter(Boolean).join(" · ") || "—"],
  ];
  if (host?.arch) rows.push(["Arch", host.arch]);
  if (host?.kernel) rows.push(["Kernel", host.kernel]);
  if (uptime !== "—") rows.push(["Uptime", uptime]);
  if (server.powerW) rows.push(["Power", `${server.powerW} W`]);
  if (server.managementIp) rows.push(["MGMT", server.managementIp]);
  if (server.note && !inventory) rows.push(["Note", server.note]);

  return (
    <div className="neofetch">
      <div className="neofetch-logo">
        <HostLogo os={os} />
      </div>
      <div className="neofetch-info">
        <div className="neofetch-title" title={`${hostname}@${os}`}>
          {hostname}
          <span className="accent">@</span>
          {os}
        </div>
        {rows.map(([key, value]) => (
          <div className="neofetch-row" key={key}>
            <dt>{key}</dt>
            <dd title={value}>{value}</dd>
          </div>
        ))}
      </div>
    </div>
  );
}

export function OverviewPanel({
  server,
  loading,
  error,
}: {
  server: OverviewServer | null;
  loading: boolean;
  error: string | null;
}) {
  if (loading) return <div className="empty-state">正在读取主机状态</div>;
  if (error) {
    return (
      <div className="notice error">
        <strong>主机读取失败</strong>
        <p>{error}</p>
      </div>
    );
  }
  if (!server) return <div className="empty-state">选择一台主机查看状态</div>;

  const host = server.hostMeta;
  const now = Date.now();
  const inventory =
    server.status === "inventory" ||
    server.mode === "inventory" ||
    server.enabled === false;
  const flops = estimateFlops({
    cpuModel: host?.cpuModel ?? server.cpuModel ?? null,
    cpuCores:
      host?.physicalCores ??
      server.cpuCores ??
      (host?.coreCount ? Math.round(host.coreCount / 2) : null),
    gpuModels: inventory
      ? undefined
      : (server.gpus.length ? server.gpus.map((gpu) => gpu.name) : []),
    gpuModel: inventory ? (server.gpuModel ?? host?.gpuModels[0] ?? null) : null,
    gpuCount: inventory ? (server.gpuCount ?? host?.gpuModels.length ?? 0) : undefined,
  });

  if (inventory) {
    return (
      <section className="panel">
        <div className="section-head">
          <div>
            <h2>清单信息</h2>
            <p className="section-sub">
              {[server.location, server.rack, server.category].filter(Boolean).join(" · ") ||
                server.mode}
            </p>
          </div>
          <div className="section-status">
            <Status status={server.status} />
            <span className="section-meta mono">未接入采集</span>
          </div>
        </div>
        <NeofetchCard server={server} flops={flops} inventory />
        <div className="host-stats">
          <Stat
            label="算力估算"
            value={formatTflops(flops.totalTflops)}
            note="FP32 理论峰值"
          />
          <Stat
            label="CPU"
            value={
              host?.physicalCores ?? server.cpuCores
                ? `${host?.physicalCores ?? server.cpuCores} 核`
                : "—"
            }
            note={host?.cpuModel ?? server.cpuModel ?? "—"}
          />
          <Stat
            label="内存"
            value={server.memoryGb ? `${server.memoryGb} GiB` : formatBytes(host?.memTotalBytes ?? null)}
            note="清单值"
          />
          <Stat
            label="GPU"
            value={
              server.gpuModel
                ? `${server.gpuCount ?? host?.gpuModels.length ?? 0} × ${server.gpuModel}`
                : host?.gpuModels.length
                  ? `${host.gpuModels.length} 张`
                  : "无 / 未知"
            }
            note="清单值"
          />
        </div>
        {server.note && <div className="notice warn">{server.note}</div>}
        <pre className="summary-text" title={flops.basis}>{flops.basis}</pre>
      </section>
    );
  }

  const gpuUtil = server.gpus.reduce((max, gpu) => Math.max(max, gpu.utilPercent), 0);
  const gpuText =
    server.gpu?.state === "ok"
      ? `${server.gpus.length} × ${gpuUtil.toFixed(0)}%`
      : server.gpu?.state === "error"
        ? "错误"
        : "无 GPU";
  const gpuNote =
    server.gpu?.state === "ok" && server.gpus[0]
      ? `VRAM ${formatPercent(server.gpus[0].memUtilPercent)} · ${server.gpus[0].tempC.toFixed(0)}°C`
      : server.gpu?.state === "error"
        ? server.gpu.message ?? "探测失败"
        : "未检测到 NVIDIA GPU";

  return (
    <section className="panel">
      <div className="section-head">
        <div>
          <h2>当前状态</h2>
          <p className="section-sub">
            {host?.hostname ?? "—"} · {host?.os ?? server.mode}
          </p>
        </div>
        <div className="section-status">
          <Status status={server.status} />
          <span className="section-meta mono">{relativeTime(server.lastSeenMs, now)}</span>
        </div>
      </div>

      {server.error && <div className="notice error">{server.error}</div>}

      <NeofetchCard server={server} flops={flops} inventory={false} />

      <div className="host-stats">
        <Stat
          label="CPU"
          value={formatPercent(server.cpuPercent)}
          note={`load ${server.load1?.toFixed(2) ?? "—"}`}
          meter={server.cpuPercent}
        />
        <Stat
          label="内存"
          value={formatPercent(server.memUsedPercent)}
          note={`${formatBytes(server.memUsedBytes)} / ${formatBytes(server.memTotalBytes)}`}
          meter={server.memUsedPercent}
        />
        <Stat label="GPU" value={gpuText} note={gpuNote} />
        <Stat
          label="核心"
          value={server.coreCount === null ? "—" : String(server.coreCount)}
          note={`mean ${formatPercent(server.perCoreMeanPercent)} · p95 ${formatPercent(server.perCoreP95Percent)}`}
        />
        <Stat
          label="iowait"
          value={formatPercent(server.iowaitPercent, 2)}
          note={`over 50%: ${server.coresOver50 ?? "—"}`}
        />
        <Stat
          label="运行时间"
          value={
            host?.uptimeSecs === null || host?.uptimeSecs === undefined
              ? "—"
              : formatDuration(host.uptimeSecs * 1000)
          }
          note={`最后采样 ${formatTime(server.lastSeenMs)}`}
        />
      </div>

      <div className="detail-grid">
        <div className="inset">
          <div className="inset-head">
            <h3>加速器</h3>
            <span className="mono muted">{server.gpus.length} 张</span>
          </div>
          {server.gpus.length === 0 ? (
            <div className="inset-empty">
              {server.gpu?.state === "error"
                ? server.gpu.message ?? "GPU 探测失败"
                : "未检测到 NVIDIA GPU"}
            </div>
          ) : (
            <div className="accelerator-list">
              {server.gpus.map((gpu) => (
                <div className="accelerator-row" key={gpu.index}>
                  <div className="accelerator-name">
                    <span className="mono muted">GPU {gpu.index}</span>
                    <strong>{gpu.name}</strong>
                    <span className="mono tiny">{gpu.pstate ?? "—"}</span>
                  </div>
                  <div className="accelerator-stats">
                    <span><b>{formatPercent(gpu.utilPercent)}</b> util</span>
                    <span><b>{formatPercent(gpu.memUtilPercent)}</b> VRAM</span>
                    <span><b>{gpu.tempC.toFixed(0)}°C</b></span>
                    <span><b>{gpu.powerW === null ? "—" : `${gpu.powerW.toFixed(0)}W`}</b></span>
                    <span><b>{gpu.fanPercent === null ? "—" : `${gpu.fanPercent}%`}</b> fan</span>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="inset">
          <div className="inset-head">
            <h3>存储</h3>
            <span className="mono muted">{server.filesystems.length} 个挂载点</span>
          </div>
          {(server.diskReadBytesPerSec !== null ||
            server.diskWriteBytesPerSec !== null) && (
            <div className="io-row mono">
              <span>读 {formatRate(server.diskReadBytesPerSec)}</span>
              <span>写 {formatRate(server.diskWriteBytesPerSec)}</span>
              <span>util {formatPercent(server.diskUtilPercent, 1)}</span>
            </div>
          )}
          {server.filesystems.length === 0 ? (
            <div className="inset-empty">没有文件系统数据</div>
          ) : (
            <div className="storage-mounts storage-mounts-wide">
              {server.filesystems.slice(0, 6).map((fs) => (
                <div className="storage-mount" key={`${fs.device}-${fs.mount}`}>
                  <span className="storage-mount-name">{fs.mount}</span>
                  <span className="meter" aria-hidden="true">
                    <span
                      className="meter-fill"
                      style={{ width: `${Math.max(0, Math.min(100, fs.usedPercent))}%` }}
                    />
                  </span>
                  <span className="mono tiny">{formatPercent(fs.usedPercent)}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
