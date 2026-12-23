import { useEffect, useMemo, useRef, useState } from "react";
import { ClipboardCheck, Copy, LayoutGrid, List } from "lucide-react";

import { api } from "../api";
import { DateRangeBar } from "./DateRangeBar";
import {
  formatBytes,
  formatBytesCompact,
  formatDateTime,
  formatDuration,
  formatPercent,
  formatRate,
  formatRateCompact,
  relativeTime,
} from "../format";
import { collectorErrorSummary } from "../shared/collectorError";
import { estimateFlops, formatTflops, type FlopsEstimate } from "../shared/flops";
import type {
  GpuInfo,
  MetaResponse,
  OverviewResponse,
  OverviewServer,
  SeriesPoint,
} from "../shared/types";

const MAX_POINTS = "240";
type Metric = "cpu" | "mem" | "gpuUtil" | "iowait" | "diskRead" | "diskWrite";

const STATUS_LABEL: Record<OverviewServer["status"], string> = {
  online: "在线",
  error: "采集异常",
  stale: "数据过期",
  "no-data": "无数据",
  inventory: "未接入",
};

interface HostHistory {
  alias: string;
  mode: string;
  status: OverviewServer["status"];
  hostMeta: OverviewServer["hostMeta"];
  gpus: number;
  points: SeriesPoint[];
  fsMax: number | null;
  fsUsedBytes: number | null;
  fsTotalBytes: number | null;
  memUsedBytes: number | null;
  memTotalBytes: number | null;
  latestMem: number | null;
  latestCpu: number | null;
  gpuUsedBytes: number | null;
  gpuTotalBytes: number | null;
  latestFs: number | null;
  latestRead: number | null;
  latestWrite: number | null;
  diskRead: number | null;
  diskWrite: number | null;
  cpuAvg: number | null;
  cpuP95: number | null;
  cpuMax: number | null;
  memAvg: number | null;
  gpuAvg: number | null;
  ioAvg: number | null;
  coverage: number | null;
  samples: number;
  gaps: number;
  largestGapSecs: number;
  lastPointMs: number | null;
  error: string | null;
  inventory: boolean;
  location: string | null;
  rack: string | null;
  remark: string;
  category: string | null;
  os: string | null;
  note: string | null;
  managementIp: string | null;
  cpuModel: string | null;
  physicalCores: number | null;
  memoryGb: number | null;
  gpuModel: string | null;
  gpuCount: number | null;
  powerW: number | null;
  flops: FlopsEstimate;
}

function weighted(
  points: SeriesPoint[],
  field: Metric,
): { avg: number | null; p95: number | null; max: number | null } {
  const rows: Array<{ value: number; weight: number }> = [];
  let sum = 0;
  let weightSum = 0;
  let max = -Infinity;
  for (const point of points) {
    const value = point[field];
    if (value === null) continue;
    const weight = Math.max(1, point.samples);
    rows.push({ value, weight });
    sum += value * weight;
    weightSum += weight;
    max = Math.max(max, value);
  }
  if (rows.length === 0) return { avg: null, p95: null, max: null };
  rows.sort((a, b) => a.value - b.value);
  const target = weightSum * 0.95;
  let accumulated = 0;
  let p95 = rows[rows.length - 1].value;
  for (const row of rows) {
    accumulated += row.weight;
    if (accumulated >= target) {
      p95 = row.value;
      break;
    }
  }
  return { avg: sum / weightSum, p95, max: max === -Infinity ? null : max };
}

const isInventoryServer = (server: OverviewServer) =>
  server.status === "inventory" || server.mode === "inventory" || server.enabled === false;

function estimateServerFlops(
  server: OverviewServer,
  latestGpus: GpuInfo[],
): FlopsEstimate {
  const inventory = isInventoryServer(server);
  const host = server.hostMeta;
  const effectiveGpus = latestGpus.length > 0 ? latestGpus : server.gpus;
  const cpuModel = host?.cpuModel ?? server.cpuModel ?? null;
  const cpuCores =
    host?.physicalCores ??
    server.cpuCores ??
    (host?.coreCount ? Math.round(host.coreCount / 2) : null);
  if (inventory) {
    return estimateFlops({
      cpuModel,
      cpuCores,
      gpuModels: server.gpuModel ? undefined : host?.gpuModels,
      gpuModel: server.gpuModel ?? null,
      gpuCount: server.gpuCount ?? host?.gpuModels.length ?? 0,
    });
  }
  // Runtime data wins: a repaired/removed GPU shows up in latestGpus, not in
  // the static sheet fields.
  return estimateFlops({
    cpuModel,
    cpuCores,
    gpuModels: effectiveGpus.map((gpu) => gpu.name),
  });
}

function emptyHistory(server: OverviewServer): HostHistory {
  return {
    alias: server.alias,
    mode: server.mode,
    status: server.status,
    hostMeta: server.hostMeta,
    gpus: isInventoryServer(server) ? server.gpus.length || server.gpuCount || 0 : server.gpus.length,
    points: [],
    fsMax: null,
    fsUsedBytes: null,
    fsTotalBytes: null,
    memUsedBytes: null,
    memTotalBytes: null,
    latestMem: null,
    latestCpu: null,
    gpuUsedBytes: null,
    gpuTotalBytes: null,
    latestFs: null,
    latestRead: null,
    latestWrite: null,
    diskRead: null,
    diskWrite: null,
    cpuAvg: null,
    cpuP95: null,
    cpuMax: null,
    memAvg: null,
    gpuAvg: null,
    ioAvg: null,
    coverage: null,
    samples: 0,
    gaps: 0,
    largestGapSecs: 0,
    lastPointMs: null,
    error: server.lastError
      ? collectorErrorSummary(server.lastError.kind, server.lastError.message)
      : null,
    inventory: isInventoryServer(server),
    location: server.location ?? null,
    rack: server.rack ?? null,
    remark: [server.location, server.rack && server.rack !== server.location ? server.rack : null]
      .filter(Boolean)
      .join(" · ") || server.note || server.hostMeta?.hostname || server.mode,
    category: server.category ?? null,
    os: server.os ?? server.hostMeta?.os ?? null,
    note: server.note ?? null,
    managementIp: server.managementIp ?? null,
    cpuModel: server.hostMeta?.cpuModel ?? server.cpuModel ?? null,
    physicalCores:
      server.hostMeta?.physicalCores ??
      server.cpuCores ??
      (server.hostMeta?.coreCount ? Math.round(server.hostMeta.coreCount / 2) : null),
    memoryGb: server.memoryGb ?? null,
    gpuModel: server.gpuModel ?? server.hostMeta?.gpuModels[0] ?? null,
    gpuCount: server.gpuCount ?? null,
    powerW: server.powerW ?? null,
    flops: estimateServerFlops(server, []),
  };
}

function summarize(
  server: OverviewServer,
  points: SeriesPoint[],
  coverage: number | null,
  samples: number,
  gaps: number,
  largestGapSecs: number,
  latestGpus: GpuInfo[],
  lastSampleMs: number | null,
): HostHistory {
  const cpu = weighted(points, "cpu");
  const mem = weighted(points, "mem");
  const gpu = weighted(points, "gpuUtil");
  const io = weighted(points, "iowait");
  const read = weighted(points, "diskRead");
  const write = weighted(points, "diskWrite");
  // Use the actual sample timestamp (not the bucket start; a long-range
  // bucket can start hours before its newest sample).
  const lastPointMs = lastSampleMs ?? (points.length > 0 ? Math.max(...points.map((p) => p.t)) : null);
  const effectiveCoverage = samples > 0 ? coverage : null;
  const fsMax = points.reduce<number | null>(
    (max, point) =>
      point.fsUsedMax === null
        ? max
        : max === null
          ? point.fsUsedMax
          : Math.max(max, point.fsUsedMax),
    null,
  );
  const last = points.length > 0 ? points[points.length - 1] : null;
  return {
    alias: server.alias,
    mode: server.mode,
    status: server.status,
    hostMeta: server.hostMeta,
    gpus: server.gpus.length,
    points,
    fsMax,
    fsUsedBytes: last?.fsUsedBytes ?? null,
    fsTotalBytes: last?.fsTotalBytes ?? null,
    memUsedBytes: last?.memUsedBytes ?? null,
    memTotalBytes: last?.memTotalBytes ?? null,
    latestMem: last?.mem ?? null,
    latestCpu: last?.cpu ?? null,
    gpuUsedBytes:
      latestGpus.length > 0
        ? latestGpus.reduce((sum, gpu) => sum + gpu.memUsedMb, 0) * 1024 * 1024
        : null,
    gpuTotalBytes:
      latestGpus.length > 0
        ? latestGpus.reduce((sum, gpu) => sum + gpu.memTotalMb, 0) * 1024 * 1024
        : null,
    latestFs: last?.fsUsedMax ?? fsMax,
    latestRead: last?.diskRead ?? null,
    latestWrite: last?.diskWrite ?? null,
    diskRead: read.avg,
    diskWrite: write.avg,
    cpuAvg: cpu.avg,
    cpuP95: cpu.p95,
    cpuMax: cpu.max,
    memAvg: mem.avg,
    gpuAvg: gpu.avg,
    ioAvg: io.avg,
    coverage: effectiveCoverage,
    samples,
    gaps,
    largestGapSecs,
    lastPointMs,
    error: server.lastError
      ? collectorErrorSummary(server.lastError.kind, server.lastError.message)
      : null,
    inventory: false,
    location: server.location ?? null,
    rack: server.rack ?? null,
    remark: [server.location, server.rack && server.rack !== server.location ? server.rack : null]
      .filter(Boolean)
      .join(" · ") || server.note || server.hostMeta?.hostname || server.mode,
    category: server.category ?? null,
    os: server.os ?? server.hostMeta?.os ?? null,
    note: server.note ?? null,
    managementIp: server.managementIp ?? null,
    cpuModel: server.hostMeta?.cpuModel ?? server.cpuModel ?? null,
    physicalCores:
      server.hostMeta?.physicalCores ??
      server.cpuCores ??
      (server.hostMeta?.coreCount ? Math.round(server.hostMeta.coreCount / 2) : null),
    memoryGb: server.memoryGb ?? null,
    gpuModel: server.gpuModel ?? server.hostMeta?.gpuModels[0] ?? null,
    gpuCount: server.gpuCount ?? null,
    powerW: server.powerW ?? null,
    flops: estimateServerFlops(server, latestGpus),
  };
}

function Sparkline({
  points,
  field = "cpu",
}: {
  points: SeriesPoint[];
  field?: "cpu" | "mem";
}) {
  const raw = points
    .map((point) => point[field])
    .filter((value): value is number => value !== null);
  if (raw.length < 2) return null;
  const step = Math.ceil(raw.length / 80);
  const samples: number[] = [];
  for (let i = 0; i < raw.length; i += step) {
    const slice = raw.slice(i, i + step);
    samples.push(slice.reduce((sum, value) => sum + value, 0) / slice.length);
  }
  const lo = Math.min(...samples);
  const hi = Math.max(...samples);
  const span = Math.max(hi - lo, 0.5);
  const width = 100;
  const height = 26;
  const coords = samples.map((value, index) => {
    const x = (index / Math.max(1, samples.length - 1)) * width;
    const y = height - 2 - ((value - lo) / span) * (height - 4);
    return [x, y] as const;
  });
  const line = coords
    .map(([x, y], index) => `${index === 0 ? "M" : "L"}${x.toFixed(1)} ${y.toFixed(1)}`)
    .join(" ");
  const area = `${line} L${width} ${height} L0 ${height} Z`;
  return (
    <svg
      className={`sparkline ${field}`}
      viewBox={`0 0 ${width} ${height}`}
      preserveAspectRatio="none"
      aria-hidden="true"
    >
      <path d={area} className="spark-area" />
      <path d={line} className="spark-line" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

function MiniMeter({ value, tone }: { value: number | null; tone?: string }) {
  return (
    <span className={`meter ${tone ?? ""}`} aria-hidden="true">
      <span
        className="meter-fill"
        style={{ width: `${value === null ? 0 : Math.max(0, Math.min(100, value))}%` }}
      />
    </span>
  );
}

function buildSummary(rows: HostHistory[], from: string, to: string): string {
  const header =
    "| 主机 | 位置 | 算力(FP32) | CPU 均值 | CPU p95 | 内存均值 | GPU 均值 | 磁盘峰值 | 覆盖 | 样本 | 最后数据 |\n|---|---|---|---|---|---|---|---|---|---|---|";
  const body = rows.map(
    (row) =>
      `| ${row.alias}${row.hostMeta?.hostname ? ` (${row.hostMeta.hostname})` : ""} | ${
        row.location ?? "—"
      } | ${formatTflops(row.flops.totalTflops)} | ${
        formatPercent(row.cpuAvg)
      } | ${formatPercent(row.cpuP95)} | ${formatPercent(row.memAvg)} | ${
        row.gpuAvg === null ? "无 GPU" : formatPercent(row.gpuAvg)
      } | ${formatPercent(row.fsMax)} | ${
        row.coverage === null ? "—" : `${row.coverage}%`
      } | ${row.samples.toLocaleString()} | ${
        row.lastPointMs === null ? "—" : formatDateTime(row.lastPointMs)
      } |`,
  );
  return [`统计范围：${from} → ${to}（本地日期）`, "", header, ...body].join("\n");
}

function Kpi({
  label,
  value,
  note,
  title,
}: {
  label: string;
  value: string;
  note?: string;
  title?: string;
}) {
  return (
    <div className="kpi" title={title}>
      <span className="kpi-label">{label}</span>
      <strong className="kpi-value">{value}</strong>
      {note && <span className="kpi-note mono">{note}</span>}
    </div>
  );
}

export function FleetPanel({
  overview,
  meta,
  loading,
  reloadToken,
  onRetry,
  onSelect,
}: {
  overview: OverviewResponse | null;
  meta: MetaResponse;
  loading: boolean;
  reloadToken: number;
  onRetry: () => void;
  onSelect: (alias: string) => void;
}) {
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [rows, setRows] = useState<HostHistory[] | null>(null);
  const [scanning, setScanning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState<"idle" | "ok" | "manual">("idle");
  const [query, setQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<
    "all" | "online" | "issues" | "inventory"
  >("all");
  const [viewMode, setViewMode] = useState<"cards" | "list">(() => {
    try {
      return localStorage.getItem("ivitals-fleet-view") === "list" ? "list" : "cards";
    } catch {
      return "cards";
    }
  });
  const rangeKeyRef = useRef("");
  const latestRef = useRef("");

  useEffect(() => {
    try {
      localStorage.setItem("ivitals-fleet-view", viewMode);
    } catch {
      // ignore storage failures
    }
  }, [viewMode]);

  useEffect(() => {
    const latest = meta.dates[0] ?? "";
    const previousLatest = latestRef.current;
    latestRef.current = latest;
    const advance = (current: string) => {
      if (!current) return latest;
      if (current === previousLatest && latest !== previousLatest) return latest;
      return meta.dates.includes(current) ? current : latest;
    };
    setFrom(advance);
    setTo(advance);
  }, [meta]);

  const servers = overview?.servers ?? [];
  const monitoredServers = servers.filter((server) => !isInventoryServer(server));
  const serverKey = monitoredServers.map((server) => server.alias).join(",");

  useEffect(() => {
    if (!from || !to || monitoredServers.length === 0) return;
    const controller = new AbortController();
    setScanning(true);
    setError(null);
    const SCAN_CONCURRENCY = 4;
    const collected: HostHistory[] = [];
    const rangeKey = `${from}|${to}|${serverKey}`;
    if (rangeKeyRef.current !== rangeKey) {
      rangeKeyRef.current = rangeKey;
      setRows(null);
    }
    const scanOne = async (server: OverviewServer): Promise<HostHistory> => {
      try {
        const series = await api.series(
          { server: server.alias, from, to, maxPoints: MAX_POINTS },
          controller.signal,
        );
        return summarize(
          server,
          series.points,
          series.coveragePercent,
          series.samples,
          series.gaps.length,
          series.largestGapSecs,
          series.latestGpus,
          series.lastSampleMs,
        );
      } catch (cause) {
        if (controller.signal.aborted) throw cause;
        return {
          ...emptyHistory(server),
          inventory: false,
          error:
            (server.lastError
              ? collectorErrorSummary(server.lastError.kind, server.lastError.message)
              : null) ?? (cause instanceof Error ? cause.message : String(cause)),
        } satisfies HostHistory;
      }
    };
    (async () => {
      // Bounded fan-out: scanning a large fleet must not spawn one worker per
      // host at once. Results stream in as each batch finishes.
      for (let i = 0; i < monitoredServers.length; i += SCAN_CONCURRENCY) {
        if (controller.signal.aborted) return;
        const batch = monitoredServers.slice(i, i + SCAN_CONCURRENCY);
        collected.push(...(await Promise.all(batch.map(scanOne))));
        if (!controller.signal.aborted) setRows([...collected]);
      }
    })()
      .catch((cause) => {
        if (!controller.signal.aborted) {
          setError(cause instanceof Error ? cause.message : String(cause));
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setScanning(false);
      });
    return () => controller.abort();
    // serverKey tracks host-set changes without depending on object identity.
  }, [from, to, serverKey, reloadToken]);

  const allRows = useMemo(() => {
    if (!rows) return null;
    const byAlias = new Map(rows.map((row) => [row.alias, row]));
    const out: HostHistory[] = [];
    for (const server of servers) {
      const row = byAlias.get(server.alias);
      if (row) out.push(row);
      else if (isInventoryServer(server)) out.push(emptyHistory(server));
    }
    for (const row of rows) {
      if (!servers.some((server) => server.alias === row.alias)) out.push(row);
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows, overview]);

  const totals = useMemo(() => {
    if (!allRows) return null;
    const monitoredRows = allRows.filter((row) => !row.inventory);
    const samples = monitoredRows.reduce((sum, row) => sum + row.samples, 0);
    const covered = monitoredRows.filter((row) => row.coverage !== null && row.samples > 0);
    const coverage =
      covered.length > 0
        ? covered.reduce((sum, row) => sum + (row.coverage ?? 0), 0) / covered.length
        : null;
    const gpusOnline = monitoredRows.reduce((sum, row) => sum + row.gpus, 0);
    const gpusInventory = allRows
      .filter((row) => row.inventory)
      .reduce((sum, row) => sum + row.gpus, 0);
    const largestGap = monitoredRows.reduce((max, row) => Math.max(max, row.largestGapSecs), 0);
    const flops = allRows.reduce(
      (sum, row) => (row.flops.totalTflops === null ? sum : sum + row.flops.totalTflops),
      0,
    );
    const flopsKnown = allRows.filter((row) => row.flops.totalTflops !== null).length;
    const days =
      from && to
        ? Math.max(
            1,
            Math.round(
              (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) /
                86_400_000,
            ) + 1,
          )
        : 0;
    return {
      samples,
      coverage,
      gpusOnline,
      gpusInventory,
      largestGap,
      days,
      flops,
      flopsKnown,
      onlineCount: allRows.filter((row) => row.status === "online").length,
      errorCount: allRows.filter((row) => row.status === "error").length,
      monitoredCount: monitoredRows.length,
      inventoryCount: allRows.length - monitoredRows.length,
    };
  }, [allRows, from, to]);

  const visible = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return (allRows ?? []).filter((row) => {
      if (statusFilter === "inventory" && !row.inventory) return false;
      if (statusFilter === "online" && row.status !== "online") return false;
      if (statusFilter === "issues" && (row.status === "online" || row.inventory)) return false;
      if (!needle) return true;
      return [
        row.alias,
        row.hostMeta?.hostname ?? "",
        row.location ?? "",
        row.managementIp ?? "",
        row.note ?? "",
      ].some((value) => value.toLowerCase().includes(needle));
    });
  }, [allRows, query, statusFilter]);

  const copySummary = async () => {
    if (!allRows) return;
    try {
      await navigator.clipboard.writeText(buildSummary(allRows, from, to));
      setCopied("ok");
    } catch {
      setCopied("manual");
    }
    setTimeout(() => setCopied("idle"), 2500);
  };

  if (loading) return <div className="empty-state">正在读取主机清单</div>;

  return (
    <section className="panel">
      <div className="section-head">
        <div>
          <h2>历史分析</h2>
        </div>
        <div className="section-actions">
          <button className="ghost" onClick={copySummary} disabled={!allRows}>
            {copied === "ok" ? (
              <ClipboardCheck size={14} strokeWidth={1.6} aria-hidden="true" />
            ) : (
              <Copy size={14} strokeWidth={1.6} aria-hidden="true" />
            )}
            {copied === "ok" ? "已复制" : "复制摘要"}
          </button>
        </div>
      </div>

      <DateRangeBar
        dates={meta.dates}
        from={from}
        to={to}
        ariaPrefix="统计"
        onChange={(nextFrom, nextTo) => {
          setFrom(nextFrom);
          setTo(nextTo);
        }}
      />

      <div className="fleet-toolbar">
        <input
          className="fleet-search"
          type="search"
          value={query}
          placeholder="搜索主机或 hostname"
          aria-label="搜索主机"
          onChange={(event) => setQuery(event.target.value)}
        />
        <div className="filter-chips" role="group" aria-label="主机状态筛选">
          {(
            [
              ["all", "全部"],
              ["online", "在线"],
              ["issues", "异常"],
              ["inventory", "未接入"],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              className={`chip-button ${statusFilter === key ? "active" : ""}`}
              onClick={() => setStatusFilter(key)}
              aria-pressed={statusFilter === key}
            >
              {label}
            </button>
          ))}
        </div>
        <span className="muted small mono">
          {visible.length}/{allRows?.length ?? 0} 台
        </span>
        <div className="view-toggle" role="group" aria-label="显示方式">
          <button
            type="button"
            className={`chip-button ${viewMode === "cards" ? "active" : ""}`}
            onClick={() => setViewMode("cards")}
            aria-pressed={viewMode === "cards"}
            title="卡片视图"
          >
            <LayoutGrid size={13} strokeWidth={1.6} aria-hidden="true" />
            卡片
          </button>
          <button
            type="button"
            className={`chip-button ${viewMode === "list" ? "active" : ""}`}
            onClick={() => setViewMode("list")}
            aria-pressed={viewMode === "list"}
            title="列表视图"
          >
            <List size={13} strokeWidth={1.6} aria-hidden="true" />
            列表
          </button>
        </div>
        {scanning && (
          <span className="scan-state busy" aria-live="polite">
            聚合中…
          </span>
        )}
      </div>

      {error && (
        <div className="notice error">
          <strong>统计失败</strong>
          <p>{error}</p>
          <button className="ghost" onClick={onRetry}>
            重试
          </button>
        </div>
      )}

      {totals && (
        <div className="kpi-strip">
          <Kpi
            label="统计窗口"
            value={`${totals.days} 天`}
            note={`${from.slice(5)} → ${to.slice(5)}`}
          />
          <Kpi
            label="主机"
            value={`${totals.onlineCount}/${allRows?.length ?? servers.length}`}
            note={
              totals.errorCount > 0
                ? `在线 / 在册 · 异常 ${totals.errorCount}`
                : "在线 / 在册"
            }
          />
          <Kpi label="总样本" value={totals.samples.toLocaleString()} note="metrics 行数" />
          <Kpi
            label="平均覆盖"
            value={totals.coverage === null ? "—" : `${totals.coverage.toFixed(1)}%`}
            note="按主机平均"
          />
          <Kpi
            label="GPU"
            value={String(totals.gpusOnline + totals.gpusInventory)}
            note={`在线 ${totals.gpusOnline} · 清单 ${totals.gpusInventory}`}
            title={
              allRows
                ?.filter((row) => row.gpus > 0)
                .map((row) => `${row.alias} ×${row.gpus}${row.inventory ? " (清单)" : ""}`)
                .join("\n") || "未检测到 NVIDIA GPU"
            }
          />
          <Kpi
            label="算力估算"
            value={totals.flops > 0 ? formatTflops(totals.flops) : "—"}
            note={`FP32 峰值 · ${totals.flopsKnown} 台`}
            title={
              allRows
                ?.filter((row) => row.flops.totalTflops !== null)
                .map(
                  (row) =>
                    `${row.alias}: ${formatTflops(row.flops.totalTflops)}
${row.flops.basis}`,
                )
                .join("\n\n") || "缺少 CPU/GPU 型号"
            }
          />
          <Kpi
            label="最长缺口"
            value={totals.largestGap > 0 ? formatDuration(totals.largestGap * 1000) : "无"}
            note={totals.largestGap > 0 ? "采样缺口" : "数据连续"}
          />
        </div>
      )}

      {viewMode === "cards" && (
        <div className={`server-cards ${scanning ? "is-scanning" : ""}`}>
          {visible.map((row) => (
            <button
              type="button"
              className={`server-card ${row.status} ${row.inventory ? "inventory" : ""}`}
              key={row.alias}
              onClick={() => onSelect(row.alias)}
              aria-label={`查看 ${row.alias}`}
            >
              <span className="card-head">
                <span className="card-title">
                  <strong>{row.alias}</strong>
                  <span className={`status ${row.status}`}>
                    <span className="status-dot" aria-hidden="true" />
                    {STATUS_LABEL[row.status]}
                  </span>
                </span>
                <span className="card-sub" title={row.note ?? row.remark}>
                  {row.remark}
                </span>
              </span>

              {row.inventory ? (
                <span className="card-inventory">
                  <span className="card-inv-grid">
                    <span><b>CPU</b> {row.cpuModel ?? "—"}{row.physicalCores ? ` × ${row.physicalCores} 核` : ""}</span>
                    <span><b>内存</b> {row.memoryGb ? `${row.memoryGb} GiB` : "—"}</span>
                    <span><b>GPU</b> {row.gpuModel ? `${row.gpuCount ?? row.gpus} × ${row.gpuModel}` : "无 / 未知"}</span>
                    <span><b>功耗</b> {row.powerW ? `${row.powerW} W` : "—"}</span>
                  </span>
                  {row.note && <span className="card-note">{row.note}</span>}
                </span>
              ) : (
                <>
                <span className="card-stats">
                  <span title={`区间均值 ${formatPercent(row.cpuAvg)} · p95 ${formatPercent(row.cpuP95)} · 最新 ${formatPercent(row.latestCpu)}`}>
                    <b>CPU</b> {formatPercent(row.cpuAvg)}
                  </span>
                  <span title={`区间均值 ${formatPercent(row.memAvg)} · ${formatBytes(row.memUsedBytes)} / ${formatBytes(row.memTotalBytes)}`}>
                    <b>内存</b> {formatPercent(row.memAvg)}
                  </span>
                  <span title={`区间均值 ${formatPercent(row.gpuAvg)} · 显存 ${formatBytes(row.gpuUsedBytes)} / ${formatBytes(row.gpuTotalBytes)}`}>
                    <b>GPU</b> {row.gpus > 0 ? `${row.gpus} 张 · ${formatPercent(row.gpuAvg)}` : "—"}
                  </span>
                  <span title={`最新 ${formatPercent(row.latestFs)} · 已用 ${formatBytes(row.fsUsedBytes)} / ${formatBytes(row.fsTotalBytes)} · 读 ${formatRate(row.latestRead)} 写 ${formatRate(row.latestWrite)}`}>
                    <b>磁盘</b> {formatPercent(row.latestFs)}
                    <span className="card-disk-io mono">
                      ↓{formatRateCompact(row.latestRead)} ↑{formatRateCompact(row.latestWrite)}
                    </span>
                  </span>
                  <span title={`覆盖 ${row.coverage ?? "—"}%（自首个样本起）`}>
                    <b>覆盖</b> {row.coverage === null ? "—" : `${row.coverage.toFixed(1)}%`}
                  </span>
                  <span title={formatDateTime(row.lastPointMs)}>
                    <b>最后</b> {relativeTime(row.lastPointMs)}
                  </span>
                </span>
                {row.error && <span className="card-error">{row.error}</span>}
                </>
              )}

              <span className="card-foot">
                <span className="card-flops" title={row.flops.basis}>
                  算力 ≈ <strong>{formatTflops(row.flops.totalTflops)}</strong>
                </span>
                <span className="mono muted tiny">
                  {row.inventory ? "清单（未接入采集）" : row.flops.gpuCount > 0 ? `GPU×${row.flops.gpuCount}` : ""}
                </span>
              </span>
            </button>
          ))}
        </div>
      )}

      {viewMode === "list" && (
      <div className="fleet-scroll">
        <div className={`fleet fleet-history ${scanning ? "is-scanning" : ""}`}>
          <div className="fleet-head" aria-hidden="true">
            <span>主机</span>
            <span>CPU 走势</span>
            <span>内存</span>
            <span>GPU</span>
            <span>磁盘</span>
            <span>覆盖</span>
            <span>最后数据</span>
          </div>
          {visible.map((row) => (
            <button
              type="button"
              className="fleet-row fleet-row-button"
              key={row.alias}
              onClick={() => onSelect(row.alias)}
              aria-label={`查看 ${row.alias} 历史`}
            >
              <span
                className="fleet-host"
                title={[
                  `${row.alias}${row.hostMeta?.hostname ? ` (${row.hostMeta.hostname})` : ""}`,
                  row.hostMeta?.os ?? row.mode,
                  row.gpus > 0
                    ? `GPU ${row.gpus} 张 · 平均 ${formatPercent(row.gpuAvg)} · 显存 ${formatBytes(
                        row.gpuUsedBytes,
                      )} / ${formatBytes(row.gpuTotalBytes)}`
                    : "无 NVIDIA GPU",
                ].join("\n")}
              >
                <span className="fleet-title">
                  <strong>{row.alias}</strong>
                  <span className={`status ${row.status}`}>
                    <span className="status-dot" aria-hidden="true" />
                    {STATUS_LABEL[row.status]}
                  </span>
                </span>
                <span className="fleet-sub">
                  <span className="mono">{row.remark}</span>
                  <span className="muted"> · 算力 {formatTflops(row.flops.totalTflops)}</span>
                </span>
                {row.error && <span className="fleet-error">{row.error}</span>}
              </span>

              <span
                className="fleet-stat cpu-stat"
                data-label="CPU 走势"
                title={`区间均值 ${formatPercent(row.cpuAvg)} · p95 ${formatPercent(
                  row.cpuP95,
                )} · 峰值 ${formatPercent(row.cpuMax)}\n最新 ${formatPercent(
                  row.latestCpu,
                )}`}
              >
                <span className="cpu-line">
                  <strong className="stat-value">{formatPercent(row.cpuAvg)}</strong>
                  <span className="stat-note mono">p95 {formatPercent(row.cpuP95)}</span>
                </span>
                <Sparkline points={row.points} />
              </span>

              <span
                className="fleet-stat"
                data-label="内存"
                title={`区间均值 ${formatPercent(row.memAvg)} · 最新 ${formatPercent(
                  row.latestMem,
                )}\n已用 ${formatBytes(row.memUsedBytes)} / 总 ${formatBytes(
                  row.memTotalBytes,
                )}`}
              >
                <strong className="stat-value">{formatPercent(row.memAvg)}</strong>
                <Sparkline points={row.points} field="mem" />
                <span className="stat-note mono">
                  {formatBytesCompact(row.memUsedBytes)} /{" "}
                  {formatBytesCompact(row.memTotalBytes)}
                </span>
              </span>

              <span
                className="fleet-stat"
                data-label="GPU"
                title={
                  row.gpus > 0
                    ? `区间均值 ${formatPercent(row.gpuAvg)}\n最新显存 ${formatBytes(
                        row.gpuUsedBytes,
                      )} / ${formatBytes(row.gpuTotalBytes)}`
                    : "未检测到 NVIDIA GPU"
                }
              >
                <strong className="stat-value">
                  {row.gpuAvg === null ? "—" : formatPercent(row.gpuAvg)}
                </strong>
                {row.gpus > 0 && (
                  <>
                    <MiniMeter value={row.gpuAvg} tone="gpu" />
                    <span className="stat-note mono">{row.gpus} 张</span>
                  </>
                )}
              </span>

              <span
                className="fleet-stat"
                data-label="磁盘"
                title={`最新 ${formatPercent(row.latestFs)}\n已用 ${formatBytes(
                  row.fsUsedBytes,
                )} / 总 ${formatBytes(row.fsTotalBytes)}\n读 ${formatRate(
                  row.latestRead,
                )} · 写 ${formatRate(row.latestWrite)}`}
              >
                <strong
                  className={`stat-value ${
                    row.latestFs !== null && row.latestFs >= 90 ? "danger" : ""
                  }`}
                >
                  {formatPercent(row.latestFs)}
                </strong>
                <MiniMeter value={row.latestFs} tone="disk" />
                <span className="stat-note mono">
                  ↓{formatRateCompact(row.latestRead)} ↑
                  {formatRateCompact(row.latestWrite)}
                </span>
              </span>

              <span
                className="fleet-stat"
                data-label="覆盖"
                title={`覆盖 ${row.coverage ?? "—"}%（自首个样本起）\n样本 ${row.samples.toLocaleString()}`}
              >
                <strong
                  className={`stat-value ${
                    row.coverage !== null && row.coverage < 80 ? "danger" : ""
                  }`}
                >
                  {row.coverage === null ? "—" : `${row.coverage.toFixed(1)}%`}
                </strong>
                <span className="stat-note mono">
                  {row.samples === 0
                    ? "无数据"
                    : row.gaps > 0
                      ? `${row.gaps} 段缺口`
                      : "连续"}
                </span>
              </span>

              <span
                className="fleet-time"
                data-label="最后数据"
                title={formatDateTime(row.lastPointMs)}
              >
                <strong className="stat-time">{relativeTime(row.lastPointMs)}</strong>
                <span className="stat-note mono">{formatDateTime(row.lastPointMs)}</span>
              </span>

            </button>
          ))}
        </div>
        {visible.length === 0 && allRows !== null && allRows.length > 0 && (
          <div className="empty-state">没有匹配的主机</div>
        )}
      </div>
      )}

      {visible.length === 0 && allRows !== null && allRows.length === 0 && (
        <div className="empty-state">没有可显示的主机</div>
      )}

      {!allRows && scanning && (
        <div className="skeleton-list" aria-hidden="true">
          {[0, 1, 2].map((index) => (
            <div className="skeleton-row" key={index}>
              <span />
              <span />
              <span />
              <span />
            </div>
          ))}
        </div>
      )}

      {copied === "manual" && (
        <div className="notice warn">
          <strong>当前为 http 内网地址，浏览器不允许自动写剪贴板</strong>
          <p>下面是可直接选中的 Markdown 摘要：</p>
          <pre className="summary-text">{buildSummary(allRows ?? [], from, to)}</pre>
        </div>
      )}

    </section>
  );
}
