/**
 * ivitals dashboard API + static host.
 *
 * Read-only by construction: this process opens data/ for reading only and
 * never writes anywhere except the dashboard's own build output (done by
 * `bun build`, not at runtime).
 */
import { randomUUID, timingSafeEqual } from "node:crypto";
import { networkInterfaces } from "node:os";
import { join, resolve, sep } from "node:path";
import { Worker } from "node:worker_threads";

import index from "./index.html";
import {
  ALIAS_RE,
  DATA_DIR,
  PROJECT_ROOT,
  CONFIG_PATH,
  dataFile,
  dayStartMs,
  daysBetween,
  discoverAliases,
  fileSize,
  isValidDate,
  resolveDataFile,
  lastJsonRecordWithin,
  listDates,
  loadConfig,
  tailJsonRecord,
} from "./lib/ivitals";
import type { SeriesRequest, SeriesWorkerMessage, SeriesWorkerResult } from "./shared/series";
import type { CoresRequest, CoresWorkerMessage, CoresWorkerResult } from "./shared/cores";
import type {
  CoresResponse,
  FsInfo,
  GpuInfo,
  GpuProcess,
  GpuState,
  CollectorErrorInfo,
  HostMeta,
  MetaResponse,
  OverviewResponse,
  OverviewServer,
  ProcessesResponse,
  ProcRow,
  SeriesResponse,
  ServerInfo,
} from "./shared/types";

const PORT = Number(process.env.PORT ?? 8899);
const HOST = process.env.HOST ?? "0.0.0.0";
const PROD = process.env.NODE_ENV === "production";
const DIST = resolve(import.meta.dir, "../dist");
const DAY_MS = 86_400_000;
// The UI's "全部" may span the full available history
// while old data is still on disk). Large ranges are streamed in a worker;
// we bound total bytes/lines/time rather than an arbitrary calendar cap.
const MAX_SCAN_BYTES = 16 * (1 << 30); // 16 GiB per scan request
const MAX_SCAN_LINES = 5_000_000;
const SCAN_TIMEOUT_MS = 180_000;
const detailTokens = new Set<string>();

class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}

function text(message: string, status: number): Response {
  return new Response(message, {
    status,
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
  });
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object"
    ? (value as Record<string, unknown>)
    : {};
}

function finite(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function intParam(
  raw: string | null,
  fallback: number,
  min: number,
  max: number,
  label: string,
): number {
  if (raw === null || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || !Number.isInteger(value)) {
    throw new HttpError(400, `${label} 必须是整数`);
  }
  if (value < min || value > max) {
    throw new HttpError(400, `${label} 必须在 ${min}..${max} 之间`);
  }
  return value;
}

function dedupe(items: string[]): string[] {
  return [...new Set(items.filter(Boolean))];
}

async function guard(fn: () => Promise<unknown>): Promise<Response> {
  try {
    return json(await fn());
  } catch (error) {
    if (error instanceof HttpError) return json({ error: error.message }, error.status);
    console.error("[ivitals-dashboard]", error);
    return json(
      {
        error: `看板内部错误: ${error instanceof Error ? error.message : String(error)}`,
      },
      500,
    );
  }
}

async function buildMeta(url: URL): Promise<MetaResponse> {
  const tzOffset = readTz(url);
  const cfg = await loadConfig();
  const utcDates = await listDates();
  const dates = localDatesFromUtc(utcDates, tzOffset);
  const discovered = await discoverAliases(utcDates);
  const warnings = [...cfg.warnings];
  if (cfg.error) warnings.unshift(cfg.error);
  if (utcDates.length === 0) {
    warnings.push("数据目录中没有 YYYY-MM-DD 子目录: data/");
  }

  const byAlias = new Map(cfg.servers.map((s) => [s.alias, s]));
  const servers: ServerInfo[] = [...byAlias.values()].map((s) => ({
    alias: s.alias,
    mode: s.mode,
    host: s.host,
    configured: true,
    enabled: s.enabled,
    os: s.os,
    location: s.location,
    category: s.category,
    rack: s.rack,
    assetId: s.assetId,
    managementIp: s.managementIp,
    note: s.note,
    cpuModel: s.cpuModel,
    cpuCores: s.cpuCores,
    memoryGb: s.memoryGb,
    gpuModel: s.gpuModel,
    gpuCount: s.gpuCount,
    powerW: s.powerW,
  }));
  for (const alias of discovered) {
    if (byAlias.has(alias)) continue;
    servers.push({ alias, mode: "unknown", configured: false });
    warnings.push(`数据中发现配置外的服务器别名: ${alias}`);
  }

  return {
    generatedAt: Date.now(),
    dataDir: "data/",
    intervalSecs: cfg.intervalSecs,
    processIntervalSecs: cfg.processIntervalSecs,
    detailAuthRequired: Boolean(cfg.dashboardPassword),
    dates,
    servers,
    warnings: dedupe(warnings),
  };
}

interface LatestMetrics {
  date: string;
  tsMs: number;
  cpuPercent: number | null;
  coreCount: number | null;
  load1: number | null;
  memUsedPercent: number | null;
  memUsedBytes: number | null;
  memTotalBytes: number | null;
  iowaitPercent: number | null;
  perCoreMeanPercent: number | null;
  perCoreP95Percent: number | null;
  perCoreMaxPercent: number | null;
  coresOver50: number | null;
  coresOver90: number | null;
  gpu: OverviewServer["gpu"];
  gpus: GpuInfo[];
  filesystems: FsInfo[];
  diskReadBytesPerSec: number | null;
  diskWriteBytesPerSec: number | null;
  diskUtilPercent: number | null;
  hostMeta: HostMeta | null;
  mtimeMs: number;
}

function parseGpuList(value: unknown, detailValue?: unknown): GpuInfo[] {
  const detailMap = new Map<number, Record<string, unknown>>();
  if (Array.isArray(detailValue)) {
    for (const item of detailValue) {
      const detail = asRecord(item);
      const index = finite(detail.index);
      if (index !== null) detailMap.set(index, detail);
    }
  }
  if (!Array.isArray(value)) return [];
  const out: GpuInfo[] = [];
  for (const item of value) {
    const g = asRecord(item);
    const index = finite(g.index);
    if (index === null) continue;
    const memUsedMb = finite(g.mem_used_mb) ?? 0;
    const memTotalMb = finite(g.mem_total_mb) ?? 0;
    const detail = detailMap.get(index) ?? {};
    out.push({
      index,
      name: typeof g.name === "string" ? g.name : `GPU ${index}`,
      utilPercent: finite(g.util_percent) ?? 0,
      memUsedMb,
      memTotalMb,
      memUtilPercent:
        finite(g.mem_util_percent) ??
        (memTotalMb > 0 ? (memUsedMb / memTotalMb) * 100 : null),
      tempC: finite(g.temp_c) ?? 0,
      powerW: finite(g.power_w) ?? finite(detail.power_w),
      powerLimitW: finite(g.power_limit_w),
      fanPercent: finite(g.fan_percent) ?? finite(detail.fan_percent),
      smClockMhz: finite(g.sm_clock_mhz) ?? finite(detail.sm_clock_mhz),
      memClockMhz: finite(g.mem_clock_mhz) ?? finite(detail.mem_clock_mhz),
      pstate:
        typeof g.pstate === "string"
          ? g.pstate
          : typeof detail.pstate === "string"
            ? detail.pstate
            : null,
    });
  }
  return out;
}

function parseFilesystems(value: unknown): FsInfo[] {
  if (!Array.isArray(value)) return [];
  const out: FsInfo[] = [];
  for (const item of value) {
    const f = asRecord(item);
    const total = finite(f.total_bytes);
    const used = finite(f.used_bytes);
    const available = finite(f.available_bytes);
    if (total === null || used === null || available === null) continue;
    out.push({
      device: typeof f.device === "string" ? f.device : "",
      mount: typeof f.mount === "string" ? f.mount : "",
      fstype: typeof f.fstype === "string" ? f.fstype : "",
      totalBytes: total,
      usedBytes: used,
      availableBytes: available,
      usedPercent: finite(f.used_percent) ?? (total > 0 ? (used / total) * 100 : 0),
    });
  }
  return out;
}

function parseHostMeta(value: unknown): HostMeta | null {
  const host = asRecord(value);
  const coreCount = finite(host.core_count);
  const memTotalBytes = finite(host.mem_total_bytes);
  const gpus = Array.isArray(host.gpu_models)
    ? host.gpu_models.filter((item): item is string => typeof item === "string")
    : [];
  const hostname = typeof host.hostname === "string" ? host.hostname : null;
  const os = typeof host.os === "string" ? host.os : null;
  const cpuModel = typeof host.cpu_model === "string" ? host.cpu_model : null;
  if (!hostname && !os && !cpuModel && coreCount === null) return null;
  return {
    hostname,
    os,
    kernel: typeof host.kernel === "string" ? host.kernel : null,
    arch: typeof host.arch === "string" ? host.arch : null,
    cpuModel,
    coreCount,
    physicalCores: finite(host.physical_cores),
    memTotalBytes,
    bootTimeMs: finite(host.boot_time_ms),
    uptimeSecs: finite(host.uptime_secs),
    gpuModels: gpus,
  };
}

async function readLatestHost(alias: string, dates: string[]): Promise<HostMeta | null> {
  for (const date of dates) {
    const file = await resolveDataFile(date, alias, "host");
    if (!file) continue;
    const tail = await tailJsonRecord(file.path);
    if (!tail) continue;
    const parsed = parseHostMeta(tail.value);
    if (parsed) return parsed;
  }
  return null;
}

async function readLatestError(
  alias: string,
  dates: string[],
): Promise<CollectorErrorInfo | null> {
  for (const date of dates) {
    const file = await resolveDataFile(date, alias, "errors");
    if (!file) continue;
    const tail = await tailJsonRecord(file.path);
    if (!tail) continue;
    const value = asRecord(tail.value);
    const tsMs = finite(value.ts_ms);
    if (tsMs === null) continue;
    return {
      tsMs,
      source: typeof value.source === "string" ? value.source : "metrics",
      kind: typeof value.kind === "string" ? value.kind : "collection_failed",
      message: typeof value.message === "string" ? value.message : "",
    };
  }
  return null;
}

function parseLatestMetrics(value: unknown, date: string, mtimeMs: number): LatestMetrics | null {
  const sample = asRecord(value);
  const tsMs = finite(sample.ts_ms);
  if (tsMs === null) return null;
  const cpu = asRecord(sample.cpu);
  const memory = asRecord(sample.memory);
  const detail = asRecord(sample.cpu_detail);
  const total = finite(memory.total_bytes);
  const used = finite(memory.used_bytes);
  const gpuRaw = asRecord(sample.gpu);
  const rawState = gpuRaw.state;
  const state: GpuState = rawState === "ok" || rawState === "error" ? rawState : "absent";
  const gpus = parseGpuList(gpuRaw.gpus, sample.gpu_detail);
  const message = typeof gpuRaw.message === "string" ? gpuRaw.message : undefined;

  let diskRead: number | null = null;
  let diskWrite: number | null = null;
  let diskUtil: number | null = null;
  if (Array.isArray(sample.disk_io)) {
    let read = 0;
    let write = 0;
    let util = 0;
    let count = 0;
    for (const item of sample.disk_io) {
      const disk = asRecord(item);
      const r = finite(disk.read_bytes_per_s);
      const w = finite(disk.write_bytes_per_s);
      const u = finite(disk.util_percent);
      if (r !== null) read += r;
      if (w !== null) write += w;
      if (u !== null) util = Math.max(util, u);
      count += 1;
    }
    if (count > 0) {
      diskRead = read;
      diskWrite = write;
      diskUtil = util;
    }
  }

  return {
    date,
    tsMs,
    cpuPercent: finite(cpu.global_percent),
    coreCount: finite(cpu.core_count),
    load1: finite(cpu.load_avg_1m),
    memUsedPercent:
      used !== null && total !== null && total > 0
        ? Math.min(100, Math.max(0, (used / total) * 100))
        : null,
    memUsedBytes: used,
    memTotalBytes: total,
    iowaitPercent: finite(detail.iowait_percent),
    perCoreMeanPercent: finite(detail.per_core_mean_percent),
    perCoreP95Percent: finite(detail.per_core_p95_percent),
    perCoreMaxPercent: finite(detail.per_core_max_percent),
    coresOver50: finite(detail.cores_over_50),
    coresOver90: finite(detail.cores_over_90),
    gpu: { state, count: gpus.length, message },
    gpus,
    filesystems: parseFilesystems(sample.filesystems),
    diskReadBytesPerSec: diskRead,
    diskWriteBytesPerSec: diskWrite,
    diskUtilPercent: diskUtil,
    hostMeta: null,
    mtimeMs,
  };
}

async function readLatestMetrics(alias: string, dates: string[]): Promise<LatestMetrics | null> {
  for (const date of dates) {
    const file = await resolveDataFile(date, alias, "metrics");
    if (!file) continue;
    const tail = await tailJsonRecord(file.path);
    if (!tail) continue;
    const parsed = parseLatestMetrics(tail.value, date, tail.mtimeMs);
    if (parsed) return parsed;
  }
  return null;
}

async function buildOverview(): Promise<OverviewResponse> {
  const cfg = await loadConfig();
  const dates = await listDates();
  const discovered = await discoverAliases(dates);
  const warnings = [...cfg.warnings];
  if (cfg.error) warnings.unshift(cfg.error);
  if (dates.length === 0) warnings.push("数据目录为空或不可读: data/");

  interface Target {
    alias: string;
    mode: string;
    host?: string;
    configured: boolean;
    enabled: boolean;
    meta: Record<string, unknown>;
  }
  const configured: Target[] = cfg.servers.map((s) => ({
    alias: s.alias,
    mode: s.mode,
    host: s.host,
    configured: true,
    enabled: s.enabled,
    meta: {
      os: s.os,
      location: s.location,
      category: s.category,
      rack: s.rack,
      assetId: s.assetId,
      managementIp: s.managementIp,
      note: s.note,
      cpuModel: s.cpuModel,
      cpuCores: s.cpuCores,
      memoryGb: s.memoryGb,
      gpuModel: s.gpuModel,
      gpuCount: s.gpuCount,
      powerW: s.powerW,
    },
  }));
  const known = new Set(configured.map((s) => s.alias));
  const targets: Target[] = configured.length
    ? configured
    : discovered.map((alias) => ({
        alias,
        mode: "unknown",
        configured: false,
        enabled: true,
        meta: {},
      }));
  for (const alias of discovered) {
    if (!known.has(alias)) {
      targets.push({
        alias,
        mode: "unknown",
        host: undefined,
        configured: false,
        enabled: true,
        meta: {},
      });
    }
  }

  const staleAfterMs = Math.max(cfg.intervalSecs * 3000, 120_000);
  const now = Date.now();
  const servers: OverviewServer[] = [];

  for (const target of targets) {
    const isInventory = target.mode === "inventory" || !target.enabled;
    const host = await readLatestHost(target.alias, dates);
    const latest = await readLatestMetrics(target.alias, dates);
    const lastError = isInventory
      ? null
      : await readLatestError(target.alias, dates);
    const baseMeta = (target.meta ?? {}) as Record<string, unknown>;
    if (!latest) {
      servers.push({
        alias: target.alias,
        mode: target.mode,
        host: target.host,
        ...baseMeta,
        status: isInventory ? "inventory" : lastError ? "error" : "no-data",
        lastSeenMs: null,
        lastFileMtimeMs: null,
        date: null,
        cpuPercent: null,
        coreCount: null,
        load1: null,
        memUsedPercent: null,
        memUsedBytes: null,
        memTotalBytes: null,
        iowaitPercent: null,
        perCoreMeanPercent: null,
        perCoreP95Percent: null,
        perCoreMaxPercent: null,
        coresOver50: null,
        coresOver90: null,
        gpu: null,
        gpus: [],
        filesystems: [],
        diskReadBytesPerSec: null,
        diskWriteBytesPerSec: null,
        diskUtilPercent: null,
        hostMeta: host,
        error: undefined,
        lastError: lastError && lastError.tsMs > 0 ? lastError : null,
      } as OverviewServer);
      continue;
    }
    const age = Math.max(0, now - latest.tsMs);
    const fresh = age <= staleAfterMs;
    const activeError = lastError && lastError.tsMs > latest.tsMs ? lastError : null;
    servers.push({
      alias: target.alias,
      mode: target.mode,
      host: target.host,
      ...baseMeta,
      status: isInventory
        ? "inventory"
        : fresh
          ? "online"
          : activeError
            ? "error"
            : "stale",
      lastSeenMs: latest.tsMs,
      lastFileMtimeMs: latest.mtimeMs,
      date: latest.date,
      cpuPercent: latest.cpuPercent,
      coreCount: latest.coreCount,
      load1: latest.load1,
      memUsedPercent: latest.memUsedPercent,
      memUsedBytes: latest.memUsedBytes,
      memTotalBytes: latest.memTotalBytes,
      iowaitPercent: latest.iowaitPercent,
      perCoreMeanPercent: latest.perCoreMeanPercent,
      perCoreP95Percent: latest.perCoreP95Percent,
      perCoreMaxPercent: latest.perCoreMaxPercent,
      coresOver50: latest.coresOver50,
      coresOver90: latest.coresOver90,
      gpu: latest.gpu,
      gpus: latest.gpus,
      filesystems: latest.filesystems,
      diskReadBytesPerSec: latest.diskReadBytesPerSec,
      diskWriteBytesPerSec: latest.diskWriteBytesPerSec,
      diskUtilPercent: latest.diskUtilPercent,
      hostMeta: host,
      lastError: !fresh && activeError ? activeError : null,
    } as OverviewServer);
  }

  return { generatedAt: now, staleAfterMs, servers, warnings: dedupe(warnings) };
}

function runSeriesWorker(req: SeriesRequest): Promise<SeriesWorkerResult> {
  const { promise, resolve, reject } = Promise.withResolvers<SeriesWorkerResult>();
  const worker = new Worker(join(import.meta.dir, "series-worker.ts"));
  let settled = false;
  const finish = (fn: () => void) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    void worker.terminate();
    fn();
  };
  const timer = setTimeout(
    () =>
      finish(() =>
        reject(
          new HttpError(
            504,
            `扫描超时（>${SCAN_TIMEOUT_MS / 1000}s）；请缩小日期范围或服务器数量`,
          ),
        ),
      ),
    SCAN_TIMEOUT_MS,
  );
  worker.once("message", (message: SeriesWorkerMessage) =>
    finish(() =>
      message.ok
        ? resolve(message.result)
        : reject(new HttpError(500, `扫描失败: ${message.error}`)),
    ),
  );
  worker.once("error", (error) =>
    finish(() =>
      reject(
        new HttpError(
          500,
          `扫描 worker 失败: ${error instanceof Error ? error.message : String(error)}`,
        ),
      ),
    ),
  );
  worker.once("exit", (code) => {
    if (!settled) {
      finish(() => reject(new HttpError(500, `扫描 worker 提前退出 (code ${code})`)));
    }
  });
  worker.postMessage(req);
  return promise;
}

function runCoresWorker(req: CoresRequest): Promise<CoresWorkerResult> {
  const { promise, resolve, reject } = Promise.withResolvers<CoresWorkerResult>();
  const worker = new Worker(join(import.meta.dir, "cores-worker.ts"));
  let settled = false;
  const finish = (fn: () => void) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    void worker.terminate();
    fn();
  };
  const timer = setTimeout(
    () =>
      finish(() =>
        reject(
          new HttpError(
            504,
            `多核扫描超时（>${SCAN_TIMEOUT_MS / 1000}s）；请缩小日期范围`,
          ),
        ),
      ),
    SCAN_TIMEOUT_MS,
  );
  worker.once("message", (message: CoresWorkerMessage) =>
    finish(() =>
      message.ok
        ? resolve(message.result)
        : reject(new HttpError(500, `多核扫描失败: ${message.error}`)),
    ),
  );
  worker.once("error", (error) =>
    finish(() =>
      reject(
        new HttpError(
          500,
          `多核 worker 失败: ${error instanceof Error ? error.message : String(error)}`,
        ),
      ),
    ),
  );
  worker.once("exit", (code) => {
    if (!settled) {
      finish(() => reject(new HttpError(500, `多核 worker 提前退出 (code ${code})`)));
    }
  });
  worker.postMessage(req);
  return promise;
}

const TZ_LIMIT_MIN = 840;

/** Minutes east of UTC; the dashboard always works in local calendar days. */
function readTz(url: URL): number {
  const raw = url.searchParams.get("tzOffset");
  if (raw === null || raw === "") return 0;
  const value = Number(raw);
  if (!Number.isFinite(value) || Math.abs(value) > TZ_LIMIT_MIN) {
    throw new HttpError(400, "tzOffset 必须是 -840..840 的分钟数");
  }
  return Math.round(value);
}

/** UTC instant of local midnight for a local `YYYY-MM-DD`. */
function localDayStartMs(date: string, tzOffset: number): number {
  return dayStartMs(date) - tzOffset * 60_000;
}

/** Local calendar date of a UTC instant. */
function localDateOf(ms: number, tzOffset: number): string {
  return new Date(ms + tzOffset * 60_000).toISOString().slice(0, 10);
}

/** UTC partition directories that overlap a local date range. */
function utcDatesCovering(from: string, to: string, tzOffset: number): string[] {
  const start = localDayStartMs(from, tzOffset);
  const end = localDayStartMs(to, tzOffset) + DAY_MS;
  const out = new Set<string>();
  for (let t = Math.floor(start / DAY_MS) * DAY_MS; t < end; t += DAY_MS) {
    out.add(new Date(t).toISOString().slice(0, 10));
  }
  return [...out].sort();
}

/** Local dates touched by the available UTC partitions. */
function localDatesFromUtc(utcDates: string[], tzOffset: number): string[] {
  const out = new Set<string>();
  for (const date of utcDates) {
    const start = dayStartMs(date);
    out.add(localDateOf(start, tzOffset));
    out.add(localDateOf(start + DAY_MS - 1, tzOffset));
  }
  // A UTC partition that just started also "touches" tomorrow in local time,
  // but that day has no data yet; never offer future dates.
  const today = localDateOf(Date.now(), tzOffset);
  return [...out].filter((date) => date <= today).sort().reverse();
}

function localDays(from: string, to: string): string[] {
  const out: string[] = [];
  const end = dayStartMs(to);
  for (let t = dayStartMs(from); t <= end; t += DAY_MS) {
    out.push(new Date(t).toISOString().slice(0, 10));
  }
  return out;
}


async function buildSeries(url: URL): Promise<SeriesResponse> {
  const server = url.searchParams.get("server") ?? "";
  if (!ALIAS_RE.test(server)) throw new HttpError(400, "server 参数缺失或非法");
  const tzOffset = readTz(url);
  const utcDates = await listDates();
  if (utcDates.length === 0) throw new HttpError(404, "数据目录为空或不可读: data/");
  const localDates = localDatesFromUtc(utcDates, tzOffset);

  const to = url.searchParams.get("to") ?? localDates[0];
  const from = url.searchParams.get("from") ?? to;
  if (!isValidDate(from) || !isValidDate(to)) {
    throw new HttpError(400, "from/to 必须是 YYYY-MM-DD 日期");
  }
  const span = daysBetween(from, to);
  if (span < 0) throw new HttpError(400, "from 不能晚于 to");
  const maxPoints = intParam(url.searchParams.get("maxPoints"), 1200, 100, 4000, "maxPoints");

  const utcFiles = utcDatesCovering(from, to, tzOffset);
  const files = await Promise.all(
    utcFiles.map(async (date) => {
      const resolved = await resolveDataFile(date, server, "metrics");
      return {
        date,
        path: resolved?.path ?? dataFile(date, server, "metrics"),
      };
    }),
  );
  const sizes = await Promise.all(files.map((f) => fileSize(f.path)));
  const sizeByUtc = new Map(utcFiles.map((date, index) => [date, sizes[index]]));
  const existing = files.filter((_, index) => sizes[index] !== null);
  if (existing.length === 0) {
    throw new HttpError(404, "该主机在所选时间段暂无采集数据");
  }

  const fromMs = localDayStartMs(from, tzOffset);
  const toMs = localDayStartMs(to, tzOffset) + DAY_MS;
  const spanMs = toMs - fromMs;
  const bucketSecs = Math.max(5, Math.ceil(spanMs / maxPoints / 1000 / 5) * 5);
  const started = performance.now();
  const result = await runSeriesWorker({
    files,
    fromMs,
    toMs,
    bucketMs: bucketSecs * 1000,
    maxLines: MAX_SCAN_LINES,
    maxBytes: MAX_SCAN_BYTES,
  });

  const missingLocal = localDays(from, to).filter((date) =>
    utcDatesCovering(date, date, tzOffset).every((utc) => sizeByUtc.get(utc) === null),
  );

  return {
    server,
    from,
    to,
    bucketSecs,
    points: result.points,
    samples: result.samples,
    malformed: result.malformed,
    missingDates: missingLocal,
    truncated: result.truncated,
    scanMs: Math.round(performance.now() - started),
    warnings: result.warnings,
    gpuCount: result.gpuCount,
    latestGpus: result.latestGpus,
    gpuTracks: result.gpuTracks,
    expectedBuckets: result.expectedBuckets,
    coveredBuckets: result.coveredBuckets,
    coveragePercent: result.coveragePercent,
    gaps: result.gaps,
    largestGapSecs: result.largestGapSecs,
    lastSampleMs: result.lastSampleMs,
  };
}

async function buildProcesses(url: URL): Promise<ProcessesResponse> {
  const server = url.searchParams.get("server") ?? "";
  if (!ALIAS_RE.test(server)) throw new HttpError(400, "server 参数缺失或非法");
  const tzOffset = readTz(url);
  const utcDates = await listDates();
  const localDates = localDatesFromUtc(utcDates, tzOffset);
  const date = url.searchParams.get("date") ?? localDates[0] ?? "";
  if (!isValidDate(date)) throw new HttpError(400, "date 必须是 YYYY-MM-DD 日期");
  const topN = intParam(url.searchParams.get("top"), 20, 1, 100, "top");

  const startMs = localDayStartMs(date, tzOffset);
  const endMs = startMs + DAY_MS;
  let best: { tsMs: number; snapshot: Record<string, unknown> } | null = null;
  let sawFile = false;
  for (const utcDate of utcDatesCovering(date, date, tzOffset).reverse()) {
    const resolved = await resolveDataFile(utcDate, server, "processes");
    if (!resolved) continue;
    sawFile = true;
    const tail = await lastJsonRecordWithin(resolved.path, startMs, endMs);
    if (!tail) continue;
    const candidate = asRecord(tail.value);
    const ts = finite(candidate.ts_ms);
    if (ts === null || ts < startMs || ts >= endMs) continue;
    if (!best || ts > best.tsMs) best = { tsMs: ts, snapshot: candidate };
  }
  if (!best) {
    throw new HttpError(404, sawFile ? "该日期暂无完整进程快照" : "该日期暂无进程快照");
  }

  const snapshot = best.snapshot;
  const tsMs = best.tsMs;
  if (!Array.isArray(snapshot.processes)) {
    throw new HttpError(422, `${server} ${date} 的进程快照格式不正确`);
  }

  const processes: ProcRow[] = [];
  for (const item of snapshot.processes) {
    const row = asRecord(item);
    const pid = finite(row.pid);
    const name = typeof row.name === "string" ? row.name : "";
    const cpu = finite(row.cpu_percent);
    const mem = finite(row.mem_percent);
    if (pid === null || !name || cpu === null || mem === null) continue;
    const state = typeof row.state === "string" ? row.state.slice(0, 1) : null;
    processes.push({
      pid,
      name,
      user: typeof row.user === "string" && row.user ? row.user : null,
      uid: finite(row.uid),
      gid: finite(row.gid),
      ppid: finite(row.ppid),
      parentName:
        typeof row.parent_name === "string" && row.parent_name ? row.parent_name : null,
      cmdline: typeof row.cmdline === "string" && row.cmdline ? row.cmdline : null,
      cwd: typeof row.cwd === "string" && row.cwd ? row.cwd : null,
      exe: typeof row.exe === "string" && row.exe ? row.exe : null,
      cpuPercent: cpu,
      memPercent: mem,
      rssBytes: finite(row.rss_bytes),
      threads: finite(row.threads),
      cumCpuMs: finite(row.cum_cpu_ms),
      state,
    });
  }
  processes.sort((a, b) => b.cpuPercent - a.cpuPercent || b.memPercent - a.memPercent);

  const stateCountsRaw = asRecord(snapshot.state_counts);
  const stateCounts: Record<string, number> = {};
  for (const [key, value] of Object.entries(stateCountsRaw)) {
    const count = finite(value);
    if (count !== null) stateCounts[key] = count;
  }
  const gpuProcesses: GpuProcess[] = [];
  if (Array.isArray(snapshot.gpu_processes)) {
    for (const item of snapshot.gpu_processes) {
      const row = asRecord(item);
      const pid = finite(row.pid);
      if (pid === null) continue;
      gpuProcesses.push({
        gpuIndex: finite(row.gpu_index) ?? 0,
        gpuUuid: typeof row.gpu_uuid === "string" ? row.gpu_uuid : null,
        pid,
        name: typeof row.name === "string" ? row.name : "",
        memMb: finite(row.mem_mb),
        kind: typeof row.kind === "string" ? row.kind : null,
      });
    }
    gpuProcesses.sort((a, b) => (b.memMb ?? 0) - (a.memMb ?? 0));
  }

  return {
    server,
    date,
    tsMs,
    topN,
    totalProcs: finite(snapshot.total_procs),
    totalThreads: finite(snapshot.total_threads),
    stateCounts: Object.keys(stateCounts).length > 0 ? stateCounts : null,
    gpuProcesses,
    processes: processes.slice(0, topN),
  };
}

async function buildCores(url: URL): Promise<CoresResponse> {
  const server = url.searchParams.get("server") ?? "";
  if (!ALIAS_RE.test(server)) throw new HttpError(400, "server 参数缺失或非法");
  const tzOffset = readTz(url);
  const utcDates = await listDates();
  if (utcDates.length === 0) throw new HttpError(404, "数据目录为空或不可读: data/");
  const localDates = localDatesFromUtc(utcDates, tzOffset);

  const to = url.searchParams.get("to") ?? localDates[0];
  const from = url.searchParams.get("from") ?? to;
  if (!isValidDate(from) || !isValidDate(to)) {
    throw new HttpError(400, "from/to 必须是 YYYY-MM-DD 日期");
  }
  const span = daysBetween(from, to);
  if (span < 0) throw new HttpError(400, "from 不能晚于 to");
  const maxFrames = intParam(url.searchParams.get("maxFrames"), 240, 40, 800, "maxFrames");
  const utcFiles = utcDatesCovering(from, to, tzOffset);
  const files = await Promise.all(
    utcFiles.map(async (date) => {
      const resolved = await resolveDataFile(date, server, "metrics");
      return {
        date,
        path: resolved?.path ?? dataFile(date, server, "metrics"),
      };
    }),
  );
  const sizes = await Promise.all(files.map((f) => fileSize(f.path)));
  if (sizes.every((size) => size === null)) {
    throw new HttpError(404, "该主机在所选时间段暂无采集数据");
  }
  const sizeByUtc = new Map(utcFiles.map((date, index) => [date, sizes[index]]));

  const fromMs = localDayStartMs(from, tzOffset);
  const toMs = localDayStartMs(to, tzOffset) + DAY_MS;
  const spanMs = toMs - fromMs;
  const bucketSecs = Math.max(5, Math.ceil(spanMs / maxFrames / 1000 / 5) * 5);
  const started = performance.now();
  const result = await runCoresWorker({
    files,
    fromMs,
    toMs,
    bucketMs: bucketSecs * 1000,
    maxLines: MAX_SCAN_LINES,
    maxBytes: MAX_SCAN_BYTES,
  });
  const missingLocal = localDays(from, to).filter((date) =>
    utcDatesCovering(date, date, tzOffset).every((utc) => sizeByUtc.get(utc) === null),
  );

  return {
    server,
    from,
    to,
    bucketSecs,
    coreCount: result.coreCount,
    frames: result.frames,
    avg: result.avg,
    max: result.max,
    samples: result.samples,
    malformed: result.malformed,
    missingDates: missingLocal,
    truncated: result.truncated,
    scanMs: Math.round(performance.now() - started),
    warnings: result.warnings,
    expectedBuckets: result.expectedBuckets,
    coveredBuckets: result.coveredBuckets,
    coveragePercent: result.coveragePercent,
    gaps: result.gaps,
    largestGapSecs: result.largestGapSecs,
  };
}

async function serveDist(pathname: string): Promise<Response> {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return text("Bad request", 400);
  }
  const rel = decoded === "/" ? "/index.html" : decoded;
  const target = resolve(DIST, `.${rel}`);
  if (target !== DIST && !target.startsWith(DIST + sep)) return text("Not found", 404);
  const file = Bun.file(target);
  if (!(await file.exists())) return text("Not found", 404);
  return new Response(file, {
    headers: {
      "cache-control":
        rel === "/index.html" ? "no-cache" : "public, max-age=31536000, immutable",
      "x-content-type-options": "nosniff",
    },
  });
}

// Read-only guard: the dashboard never writes data and never talks to the
// monitored hosts. Only GET/HEAD are accepted; optional HTTP Basic auth is
// enabled when IVITALS_AUTH_USER and IVITALS_AUTH_PASS are both set.
function checkAccess(req: Request): Response | null {
  const url = new URL(req.url);
  const isLogin = req.method === "POST" && url.pathname === "/api/login";
  if (!isLogin && req.method !== "GET" && req.method !== "HEAD") {
    return new Response("read-only dashboard: only GET/HEAD are allowed", {
      status: 405,
      headers: { allow: "GET, HEAD", "content-type": "text/plain; charset=utf-8" },
    });
  }
  const user = process.env.IVITALS_AUTH_USER ?? "";
  const pass = process.env.IVITALS_AUTH_PASS ?? "";
  if (user || pass) {
    const expected = `Basic ${btoa(`${user}:${pass}`)}`;
    if (req.headers.get("authorization") !== expected) {
      return new Response("Authentication required", {
        status: 401,
        headers: {
          "www-authenticate": 'Basic realm="ivitals", charset="UTF-8"',
          "content-type": "text/plain; charset=utf-8",
        },
      });
    }
  }
  return null;
}

function guarded(
  handler: (req: Request) => Promise<Response> | Response,
): (req: Request) => Promise<Response> | Response {
  return (req) => checkAccess(req) ?? handler(req);
}

function sameSecret(actual: string, expected: string): boolean {
  const a = Buffer.from(actual);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

async function login(req: Request): Promise<Response> {
  if (req.method !== "POST") return json({ error: "仅支持 POST" }, 405);
  const cfg = await loadConfig();
  if (!cfg.dashboardPassword) return json({ token: "" });
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return json({ error: "请求格式错误" }, 400);
  }
  const password = asRecord(body).password;
  if (typeof password !== "string" || !sameSecret(password, cfg.dashboardPassword)) {
    return json({ error: "密码错误" }, 401);
  }
  const token = randomUUID();
  detailTokens.add(token);
  return json({ token });
}

function detailGuarded(
  handler: (req: Request) => Promise<Response> | Response,
): (req: Request) => Promise<Response> | Response {
  return async (req) => {
    const denied = checkAccess(req);
    if (denied) return denied;
    const cfg = await loadConfig();
    if (cfg.dashboardPassword) {
      const header = req.headers.get("authorization") ?? "";
      const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
      if (!token || !detailTokens.has(token)) {
        return json({ error: "需要密码登录" }, 401);
      }
    }
    return handler(req);
  };
}

const apiRoutes = {
  "/api/meta": guarded((req: Request) => guard(() => buildMeta(new URL(req.url)))),
  "/api/overview": guarded(() => guard(buildOverview)),
  "/api/login": guarded((req: Request) => login(req)),
  "/api/series": guarded((req: Request) => guard(() => buildSeries(new URL(req.url)))),
  "/api/cores": detailGuarded((req: Request) => guard(() => buildCores(new URL(req.url)))),
  "/api/processes": detailGuarded((req: Request) => guard(() => buildProcesses(new URL(req.url)))),
};

const server = Bun.serve({
  port: PORT,
  hostname: HOST,
  routes: PROD
    ? { ...apiRoutes, "/": guarded(() => serveDist("/")) }
    : { ...apiRoutes, "/": index },
  async fetch(req) {
    const denied = checkAccess(req);
    if (denied) return denied;
    const url = new URL(req.url);
    if (url.pathname.startsWith("/api/")) return json({ error: "API 路径不存在" }, 404);
    if (PROD) return serveDist(url.pathname);
    return text("Not found", 404);
  },
});

console.log(
  `ivitals dashboard (${PROD ? "production" : "dev"}) listening on ${server.hostname}:${server.port}`,
);
if (server.hostname === "0.0.0.0" || server.hostname === "::") {
  console.log(`  local:   http://127.0.0.1:${server.port}`);
  for (const [name, addrs] of Object.entries(networkInterfaces())) {
    for (const addr of addrs ?? []) {
      if (addr.family === "IPv4" && !addr.internal) {
        console.log(`  ${name}: http://${addr.address}:${server.port}`);
      }
    }
  }
  console.log(
    process.env.IVITALS_AUTH_USER || process.env.IVITALS_AUTH_PASS
      ? "  auth:    HTTP Basic auth enabled (read-only)"
      : "  note:    no authentication; expose only on a trusted network (set IVITALS_AUTH_USER/PASS to enable Basic auth)",
  );
}
console.log(`  project: ${PROJECT_ROOT.split("/").pop()}`);
console.log(`  config:  ${CONFIG_PATH.split("/").pop()}`);
console.log(`  data:    ${DATA_DIR.split("/").pop()} (read-only)`);
