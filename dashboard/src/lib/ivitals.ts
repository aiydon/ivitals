/**
 * Read-only access to the ivitals runtime: config.toml plus data/.
 * Every filesystem operation here is a read; the dashboard never writes
 * under the project root.
 */
import { createReadStream } from "node:fs";
import { open, readdir, stat } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { createGunzip } from "node:zlib";

export const DASHBOARD_ROOT = resolve(import.meta.dir, "../..");
export const PROJECT_ROOT = resolve(DASHBOARD_ROOT, "..");

function envPath(name: string, fallback: string): string {
  const value = process.env[name];
  if (!value) return fallback;
  return isAbsolute(value) ? value : resolve(PROJECT_ROOT, value);
}

export const CONFIG_PATH = envPath(
  "IVITALS_CONFIG",
  join(PROJECT_ROOT, "config.toml"),
);
export const DATA_DIR = envPath("IVITALS_DATA_DIR", join(PROJECT_ROOT, "data"));

export const ALIAS_RE = /^[A-Za-z0-9_-]{1,64}$/;
export const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const FILE_RE = /^([A-Za-z0-9_-]{1,64})-(metrics|processes|host|errors)\.jsonl(?:\.gz)?$/;

export interface ConfigServer {
  alias: string;
  mode: string;
  host?: string;
  enabled: boolean;
  os?: string;
  location?: string;
  category?: string;
  rack?: string;
  assetId?: string;
  managementIp?: string;
  note?: string;
  cpuModel?: string;
  cpuCores?: number;
  memoryGb?: number;
  gpuModel?: string;
  gpuCount?: number;
  powerW?: number;
}

export interface ConfigInfo {
  path: string;
  servers: ConfigServer[];
  intervalSecs: number;
  processIntervalSecs: number;
  topN: number;
  warnings: string[];
  error?: string;
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object"
    ? (value as Record<string, unknown>)
    : {};
}

function positiveInt(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : fallback;
}

/** Parses the same subset of config.toml the dashboard needs. */
export async function loadConfig(): Promise<ConfigInfo> {
  const fallback: ConfigInfo = {
    path: CONFIG_PATH,
    servers: [],
    intervalSecs: 5,
    processIntervalSecs: 60,
    topN: 20,
    warnings: [],
  };
  let text: string;
  try {
    text = await Bun.file(CONFIG_PATH).text();
  } catch (error) {
    return {
      ...fallback,
      error: `无法读取配置 config.toml: ${
        error instanceof Error ? error.message : String(error)
      }`,
    };
  }
  let raw: Record<string, unknown>;
  try {
    raw = record(Bun.TOML.parse(text));
  } catch (error) {
    return {
      ...fallback,
      error: `配置文件解析失败 config.toml: ${
        error instanceof Error ? error.message : String(error)
      }`,
    };
  }

  const global = record(raw.global);
  const warnings: string[] = [];
  const servers: ConfigServer[] = [];
  const seen = new Set<string>();
  const rawServers = Array.isArray(raw.servers) ? raw.servers : [];
  for (const item of rawServers) {
    const s = record(item);
    const alias = typeof s.alias === "string" ? s.alias.trim() : "";
    if (!ALIAS_RE.test(alias)) {
      warnings.push(`忽略非法服务器别名: ${JSON.stringify(s.alias)}`);
      continue;
    }
    if (seen.has(alias)) {
      warnings.push(`忽略重复服务器别名: ${alias}`);
      continue;
    }
    seen.add(alias);
    const host = typeof s.ssh_host === "string" && s.ssh_host ? s.ssh_host : undefined;
    const str = (key: string) =>
      typeof s[key] === "string" && (s[key] as string).trim()
        ? (s[key] as string).trim()
        : undefined;
    const numField = (key: string) =>
      typeof s[key] === "number" && Number.isFinite(s[key] as number)
        ? (s[key] as number)
        : undefined;
    const mode = typeof s.mode === "string" ? s.mode : "local";
    servers.push({
      alias,
      mode,
      host,
      enabled: s.enabled === false ? false : true,
      os: str("os"),
      location: str("location"),
      category: str("category"),
      rack: str("rack"),
      assetId: str("asset_id"),
      managementIp: str("management_ip"),
      note: str("note"),
      cpuModel: str("cpu_model"),
      cpuCores: numField("cpu_cores"),
      memoryGb: numField("memory_gb"),
      gpuModel: str("gpu_model"),
      gpuCount: numField("gpu_count"),
      powerW: numField("power_w"),
    });
  }

  return {
    path: CONFIG_PATH,
    servers,
    intervalSecs: positiveInt(global.interval_secs, 5),
    processIntervalSecs: positiveInt(global.process_interval_secs, 60),
    topN: positiveInt(global.top_n_processes, 20),
    warnings,
    error: servers.length === 0 ? "配置中没有可用的服务器条目" : undefined,
  };
}

export function isValidDate(value: string): boolean {
  if (!DATE_RE.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number);
  const dt = new Date(Date.UTC(year, month - 1, day));
  return (
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() === month - 1 &&
    dt.getUTCDate() === day
  );
}

/** UTC date directories, newest first. Ignores everything that is not YYYY-MM-DD. */
export async function listDates(): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(DATA_DIR, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((e) => e.isDirectory() && isValidDate(e.name))
    .map((e) => e.name)
    .sort((a, b) => (a < b ? 1 : -1));
}

/** Aliases that have data files, including aliases no longer in config.toml. */
export async function discoverAliases(dates: string[]): Promise<string[]> {
  const found = new Set<string>();
  for (const date of dates.slice(0, 62)) {
    let entries;
    try {
      entries = await readdir(join(DATA_DIR, date), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const match = FILE_RE.exec(entry.name);
      if (match) found.add(match[1]);
    }
  }
  return [...found].sort();
}

export function dataFile(
  date: string,
  alias: string,
  kind: "metrics" | "processes" | "host" | "errors",
): string {
  if (!isValidDate(date)) throw new Error(`非法日期: ${date}`);
  if (!ALIAS_RE.test(alias)) throw new Error(`非法服务器别名: ${alias}`);
  return join(DATA_DIR, date, `${alias}-${kind}.jsonl`);
}

export interface ResolvedDataFile {
  path: string;
  compressed: boolean;
}

/** Finds either the live `.jsonl` file or its gzip archive `.jsonl.gz`. */
export async function resolveDataFile(
  date: string,
  alias: string,
  kind: "metrics" | "processes" | "host" | "errors",
): Promise<ResolvedDataFile | null> {
  const base = dataFile(date, alias, kind);
  const candidates = await Promise.all(
    ([base, `${base}.gz`] as const).map(async (path, index) => {
      try {
        const st = await stat(path);
        return st.isFile()
          ? { path, compressed: index === 1, mtimeMs: st.mtimeMs }
          : null;
      } catch {
        return null;
      }
    }),
  );
  const existing = candidates.filter(
    (item): item is { path: string; compressed: boolean; mtimeMs: number } => item !== null,
  );
  if (existing.length === 0) return null;
  existing.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return { path: existing[0].path, compressed: existing[0].compressed };
}

export async function fileSize(path: string): Promise<number | null> {
  try {
    const st = await stat(path);
    return st.isFile() ? st.size : null;
  } catch {
    return null;
  }
}

export interface TailRecord {
  value: unknown;
  line: string;
  mtimeMs: number;
  size: number;
}

/**
 * Reads the tail of a JSONL file and returns the last parseable line.
 * A partially-flushed final line (the daemon buffers writes) is skipped
 * instead of being reported as corruption.
 */
async function readTailWindow(
  path: string,
  maxBytes: number,
): Promise<{ text: string; mtimeMs: number; size: number; truncated: boolean } | null> {
  let st;
  try {
    st = await stat(path);
  } catch {
    return null;
  }
  if (!st.isFile() || st.size === 0) return null;

  if (path.endsWith(".gz")) {
    let tail = Buffer.alloc(0);
    let total = 0;
    const stream = createReadStream(path).pipe(createGunzip());
    try {
      for await (const chunk of stream) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buf.length;
        if (buf.length >= maxBytes) {
          tail = buf.subarray(buf.length - maxBytes);
        } else {
          tail = tail.length > 0 ? Buffer.concat([tail, buf]) : buf;
          if (tail.length > maxBytes) tail = tail.subarray(tail.length - maxBytes);
        }
      }
    } catch {
      // A corrupt archive must not take down the overview for every host.
      return null;
    } finally {
      stream.destroy();
    }
    return {
      text: tail.toString("utf8"),
      mtimeMs: st.mtimeMs,
      size: st.size,
      truncated: total > maxBytes,
    };
  }

  const start = Math.max(0, st.size - maxBytes);
  const length = st.size - start;
  const fh = await open(path, "r");
  try {
    const buf = Buffer.alloc(length);
    const { bytesRead } = await fh.read(buf, 0, length, start);
    return {
      text: buf.toString("utf8", 0, bytesRead),
      mtimeMs: st.mtimeMs,
      size: st.size,
      truncated: start > 0,
    };
  } finally {
    await fh.close();
  }
}

export async function tailJsonRecord(
  path: string,
  maxBytes = 256 * 1024,
): Promise<TailRecord | null> {
  const read = await readTailWindow(path, maxBytes);
  if (!read) return null;
  const lines = read.text.split("\n");
  // When the window starts mid-file, its first segment is a partial line.
  const first = read.truncated ? 1 : 0;
  for (let i = lines.length - 1; i >= first; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    try {
      return {
        value: JSON.parse(line),
        line,
        mtimeMs: read.mtimeMs,
        size: read.size,
      };
    } catch {
      // Partial or corrupt line: keep walking backwards.
    }
  }
  return null;
}

/**
 * Reads backwards from the end of a JSONL (or JSONL.gz) file and returns
 * the newest record whose `ts_ms` falls inside `[startMs, endMs)`.
 *
 * Needed because a local calendar day straddles two UTC partitions: the tail
 * of the later file is usually *after* the local day ends, so the day's last
 * snapshot sits earlier in that same file.
 */
export async function lastJsonRecordWithin(
  path: string,
  startMs: number,
  endMs: number,
  maxBytes = 16 * 1024 * 1024,
): Promise<TailRecord | null> {
  const read = await readTailWindow(path, maxBytes);
  if (!read) return null;
  const lines = read.text.split("\n");
  const first = read.truncated ? 1 : 0;
  for (let i = lines.length - 1; i >= first; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      continue;
    }
    const record = value as { ts_ms?: unknown };
    const ts = typeof record.ts_ms === "number" ? record.ts_ms : null;
    if (ts === null) continue;
    if (ts >= startMs && ts < endMs) {
      return { value, line, mtimeMs: read.mtimeMs, size: read.size };
    }
    if (ts < startMs) break;
  }
  return null;
}

export function dayStartMs(date: string): number {
  const [year, month, day] = date.split("-").map(Number);
  return Date.UTC(year, month - 1, day);
}

export function daysBetween(from: string, to: string): number {
  return Math.round((dayStartMs(to) - dayStartMs(from)) / 86_400_000);
}
