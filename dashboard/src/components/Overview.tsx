import {
  formatBytes,
  formatDuration,
  formatPercent,
  formatRate,
  formatTime,
  relativeTime,
} from "../format";
import { ASCII_LOGOS } from "../shared/asciiLogos";
import { collectorErrorSummary } from "../shared/collectorError";
import { estimateServerFlops, formatTflops } from "../shared/flops";
import type { OverviewServer } from "../shared/types";

const STATUS_LABEL: Record<OverviewServer["status"], string> = {
  online: "在线",
  error: "离线",
  stale: "数据过期",
  "no-data": "待采集",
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

const ART_MAX_WIDTH_PX = 230;
const ART_MAX_HEIGHT_PX = 182;
const ART_CHAR_ASPECT = 0.6;
const ART_LINE_HEIGHT = 1.08;

/** Generic fit-to-box scaling for any fastfetch ASCII artwork. */
function artFontSize(lines: string[]): number {
  const visible = lines.map((line) => line.replace(/\$\d/g, ""));
  const columns = Math.max(1, ...visible.map((line) => line.length));
  const rows = Math.max(1, lines.length);
  return Math.min(
    14,
    ART_MAX_WIDTH_PX / (columns * ART_CHAR_ASPECT),
    ART_MAX_HEIGHT_PX / (rows * ART_LINE_HEIGHT),
  );
}

function AsciiLogo({ os }: { os: string }) {
  const text = (os || "").toLowerCase();
  const kind = text.includes("windows")
    ? text.includes("2025") ||
      text.includes("2022") ||
      text.includes("windows 11")
      ? "windows_11"
      : text.includes("2019") ||
          text.includes("2016") ||
          text.includes("windows 10") ||
          text.includes("windows 8")
        ? "windows_8"
        : "windows"
    : text.includes("ubuntu")
      ? "ubuntu"
      : text.includes("debian")
        ? "debian"
        : text.includes("fedora")
          ? "fedora"
          : "linux";

  const spec = ASCII_LOGOS[kind] ?? ASCII_LOGOS.linux;
  const fontSize = artFontSize(spec.lines);
  const fallback = spec.palette[0] ?? "var(--fg)";
  return (
    <pre className="ascii-logo" aria-hidden="true" style={{ fontSize: `${fontSize.toFixed(2)}px` }}>
      {spec.lines.map((line, lineIndex) => {
        let color = fallback;
        const parts = line.split(/(\$\d)/g).filter(Boolean);
        return (
          <span key={lineIndex}>
            {parts.map((part, partIndex) => {
              const marker = /^\$(\d)$/.exec(part);
              if (marker) {
                color = spec.palette[Number(marker[1]) - 1] ?? fallback;
                return null;
              }
              return (
                <span key={partIndex} style={{ color }}>
                  {part}
                </span>
              );
            })}
            {"\n"}
          </span>
        );
      })}
    </pre>
  );
}

function NeofetchCard({
  server,
  inventory,
}: {
  server: OverviewServer;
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
  const gpuText =
    inventory || server.gpu === null
      ? server.gpuModel
        ? `${server.gpuCount ?? 0} × ${server.gpuModel}`
        : host?.gpuModels.length
          ? `${host.gpuModels.length} × ${host.gpuModels[0]}`
          : "无 / 未知"
      : server.gpus.length > 0
        ? `${server.gpus.length} × ${server.gpus[0].name}`
        : host?.gpuModels.length
          ? `${host.gpuModels.length} × ${host.gpuModels[0]}`
          : "无";
  const cores =
    physical !== null || logical !== null
      ? [physical !== null ? `${physical}C` : null, logical !== null ? `${logical}T` : null]
          .filter(Boolean)
          .join(" / ")
      : "—";
  const flops = estimateServerFlops(server);
  const flopsText =
    flops.totalTflops === null
      ? "—"
      : [
          flops.cpuTflops !== null ? `CPU ${formatTflops(flops.cpuTflops)}` : null,
          flops.gpuTflops !== null ? `GPU ${formatTflops(flops.gpuTflops)}` : null,
        ]
          .filter(Boolean)
          .join(" + ") + ` = ${formatTflops(flops.totalTflops)}`;
  const rows: Array<[string, string]> = [
    ["CPU", cpuModel],
    ["Cores", cores],
    ["Memory", memory],
    ["GPU", gpuText],
    ["算力", flopsText],
    ["Location", [server.location, server.rack, server.category].filter(Boolean).join(" · ") || "—"],
  ];
  if (host?.arch) rows.push(["Arch", host.arch]);
  if (host?.kernel) rows.push(["Kernel", host.kernel]);
  if (server.powerW) rows.push(["Power", `${server.powerW} W`]);
  if (server.managementIp) rows.push(["MGMT", server.managementIp]);
  if (server.note && !inventory) rows.push(["Note", server.note]);

  return (
    <div className="neofetch">
      <div className="neofetch-logo">
        <AsciiLogo os={os} />
      </div>
      <div className="neofetch-info">
        <div className="neofetch-title" title={`${hostname}@${os}`}>
          {hostname}
          <span className="accent">@</span>
          {os}
        </div>
        {rows.map(([key, value]) => (
          <div className={`neofetch-row ${key === "算力" ? "wide" : ""}`} key={key}>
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
  const flops = estimateServerFlops(server);

  if (inventory) {
    return (
      <section className="panel">
        <div className="section-head">
          <div>
            <h2>清单信息</h2>
          </div>
          <div className="section-status">
            <Status status={server.status} />
            <span className="section-meta mono">未接入采集</span>
          </div>
        </div>
        <NeofetchCard server={server} inventory />
        {server.note && <div className="notice warn">{server.note}</div>}
        <pre className="summary-text" title={flops.basis}>{flops.basis}</pre>
      </section>
    );
  }

  const hasMetrics = server.lastSeenMs !== null;
  const hardwareFromConfig =
    !host &&
    Boolean(
      server.cpuModel ||
        server.cpuCores ||
        server.memoryGb ||
        server.gpuModel ||
        server.gpuCount,
    );
  const offlineMessage =
    server.status === "error" && server.lastError
      ? `${collectorErrorSummary(server.lastError.kind)} · 采集器会自动重试`
      : server.status === "no-data"
        ? "尚未收到采集记录 · 等待采集器首次上报"
        : server.error ?? "尚未收到采集数据";
  if (!hasMetrics) {
    return (
      <section className="panel">
        <div className="section-head">
          <div>
            <h2>当前状态</h2>
          </div>
          <div className="section-status">
            <Status status={server.status} />
            <span className="section-meta mono">未连接</span>
          </div>
        </div>
        <div
          className="notice offline"
          title={server.lastError?.message ?? server.error ?? undefined}
        >
          {offlineMessage}
          {hardwareFromConfig ? " · 硬件信息来自配置清单" : ""}
        </div>
        <NeofetchCard server={server} inventory={false} />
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
        </div>
        <div className="section-status">
          <Status status={server.status} />
          <span className="section-meta mono">{relativeTime(server.lastSeenMs, now)}</span>
        </div>
      </div>

      {(server.lastError || server.error) && (
        <div
          className="notice offline"
          title={server.lastError?.message ?? server.error ?? undefined}
        >
          {offlineMessage}
        </div>
      )}

      <NeofetchCard server={server} inventory={false} />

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
