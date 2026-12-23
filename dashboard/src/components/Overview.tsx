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

function AsciiLogo({ os }: { os: string }) {
  const text = (os || "").toLowerCase();
  const kind = text.includes("windows")
    ? "windows"
    : text.includes("ubuntu")
      ? "ubuntu"
      : text.includes("debian")
        ? "debian"
        : text.includes("fedora")
          ? "fedora"
          : "linux";
  const specs: Record<
    string,
    { color: string; accent: string; mark?: string; altLines?: number[]; lines: string[] }
  > = {
    ubuntu: {
      color: "#e95420",
      accent: "#ffb08a",
      mark: "NMMM",
      lines: [
        "            .-/+oossssoo+/-.",
        "        `:+ssssssssssssssssss+:`",
        "      -+ssssssssssssssssssyyssss+-",
        "    .ossssssssssssssssssdMMMNysssso.",
        "   /ssssssssssshdmmNNmmyNMMMMhssssss/",
        "  +ssssssssshmydMMMMMMMNddddyssssssss+",
        " /sssssssshNMMMyhhyyyyhmNMMMNhssssssss/",
        ".ssssssssdMMMNhsssssssssshNMMMdssssssss.",
        "+sssshhhyNMMNyssssssssssssyNMMMysssssss+",
        "ossyNMMMNyMMhsssssssssssssshmmmhssssssso",
        "+sssshhhyNMMNyssssssssssssyNMMMysssssss+",
        ".ssssssssdMMMNhsssssssssshNMMMdssssssss.",
        " /sssssssshNMMMyhhyyyyhdNMMMNhssssssss/",
        "  +sssssssssdmydMMMMMMMMddddyssssssss+",
        "   /ssssssssssshdmNNNNmyNMMMMhssssss/",
        "    .ossssssssssssssssssdMMMNysssso.",
        "      -+sssssssssssssssssyyyssss+-",
        "        `:+ssssssssssssssssss+:`",
        "            .-/+oossssoo+/-.",
      ],
    },
    debian: {
      color: "#a81d33",
      accent: "#f1a4b0",
      mark: "$$",
      lines: [
        "         _,met$$$$$gg.",
        "      ,g$$$$$$$$$$$$$$$P.",
        "    ,g$$P        \"\"\"\"\"Y$$.\".",
        "   ,$$P'              `$$$.",
        "  ',$$P       ,ggs.     `$$b:",
        "  `d$$'     ,$P\"'   .    $$$",
        "   $$P      d$'     ,    $$P",
        "   $$:      $$.   -    ,d$$'",
        "   $$;      Y$b._   _,d$P'",
        "   Y$$.    `.`\"Y$$$$P\"'",
        "    `$$b      \"-.__",
        "     `Y$$b",
        "      `Y$$.",
        "        `$$b.",
        "          `Y$$b.",
        "            `Y$$.",
        "              `Y$$.",
        "                `Y$$.",
      ],
    },
    fedora: {
      color: "#4a88c7",
      accent: "#a9d6ff",
      mark: "MMM",
      lines: [
        "          /:-------------:\\",
        "       :-------------------::",
        "     :-----------/shhOHbmp---:\\",
        "   /-----------omMMMNNNMMD  ---:",
        "  :-----------sMMMMNMNMP.    ---:",
        " :-----------:MMMdP-------    ---\\",
        ",-----------:MMMd--------    ---:",
        ":-----------:MMMd-------    .---:",
        ":----    oNMMMMMMMMMNho     .----:",
        ":--     .+shhhMMMmhhy++   .------/",
        ":-    -------:MMMd--------------:",
        ":-   --------/MMMd-------------;",
        ":-    ------/hMMMy------------:",
        ":-- :dMMh/---------------:/",
        ":--:hMMMMMhyo+------------.",
        ":--------dMMMd+-------------:",
        ":--------MMMMMd------------:",
        ":----:MMMMMdMMd--------:",
        ":---:MMMd  MMMd-------:",
        ":---:MMMh  dMMMd------:",
        ":---:MMMy  dMMMm------:",
        ":---/MMMy  dMMMM------:",
      ],
    },
    windows: {
      color: "#00a4ef",
      accent: "#9be0ff",
      altLines: [0, 1, 4, 5],
      lines: [
        "   ██████╗   ██████╗",
        "   ██╔══██╗  ██╔══██╗",
        "   ██████╔╝  ██████╔╝",
        "   ╚═════╝   ╚═════╝",
        "",
        "   ██████╗   ██████╗",
        "   ██╔══██╗  ██╔══██╗",
        "   ██████╔╝  ██████╔╝",
        "   ╚═════╝   ╚═════╝",
      ],
    },
    linux: {
      color: "#f5c542",
      accent: "#ffffff",
      mark: "o_o",
      lines: [
        "      .--.",
        "     |o_o |",
        "     |:_/ |",
        "    //   \\ \\",
        "   (|     | )",
        "  /'\\_   _/`\\",
        "  \\___)=(___/",
      ],
    },
  };
  const spec = specs[kind] ?? specs.linux;
  return (
    <pre className="ascii-logo" style={{ color: spec.color }} aria-hidden="true">
      {spec.lines.map((line, index) => (
        <span
          key={index}
          style={{
            color: spec.altLines?.includes(index)
              ? spec.accent
              : spec.mark && line.includes(spec.mark)
                ? spec.accent
                : spec.color,
          }}
        >
          {line}
          {"\n"}
        </span>
      ))}
    </pre>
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
  const cores =
    physical !== null || logical !== null
      ? [physical !== null ? `${physical}C` : null, logical !== null ? `${logical}T` : null]
          .filter(Boolean)
          .join(" / ")
      : "—";
  const rows: Array<[string, string]> = [
    ["CPU", cpuModel],
    ["Cores", cores],
    ["Memory", memory],
    ["GPU", gpuText],
    ["Compute", `${formatTflops(flops.totalTflops)} (FP32)`],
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
          </div>
          <div className="section-status">
            <Status status={server.status} />
            <span className="section-meta mono">未接入采集</span>
          </div>
        </div>
        <NeofetchCard server={server} flops={flops} inventory />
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
