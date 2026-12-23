/**
 * Theoretical peak FLOPS estimator (FP32 dense), shared by API and UI.
 *
 * These are rough upper bounds from vendor specs / core counts and clocks,
 * NOT benchmark results. CPU uses physical cores × base clock × FLOPs per
 * cycle; GPU uses published FP32 dense TFLOPS per card. Runtime host info
 * always wins over the static inventory fields so repaired/replaced GPUs or
 * a reinstalled OS are reflected automatically.
 */

import type { GpuInfo, OverviewServer } from "./types";

export interface FlopsInput {
  cpuModel?: string | null;
  /** Physical cores across all sockets; falls back to threads / 2 when absent. */
  cpuCores?: number | null;
  /** Per-card GPU model names (runtime), preferred over gpuModel/gpuCount. */
  gpuModels?: string[] | null;
  gpuModel?: string | null;
  gpuCount?: number | null;
}

export interface FlopsEstimate {
  cpuTflops: number | null;
  gpuTflops: number | null;
  totalTflops: number | null;
  gpuCount: number;
  cpuCores: number | null;
  basis: string;
}

interface CpuSpec {
  match: RegExp;
  ghz: number;
  flopsPerCycle: number;
  label: string;
}

const CPU_SPECS: CpuSpec[] = [
  { match: /EPYC\s+9754/i, ghz: 2.25, flopsPerCycle: 32, label: "Zen4c AVX-512" },
  { match: /EPYC\s+9755/i, ghz: 2.7, flopsPerCycle: 64, label: "Zen5 AVX-512" },
  { match: /EPYC\s+9575F/i, ghz: 3.3, flopsPerCycle: 64, label: "Zen5 AVX-512" },
  { match: /EPYC\s+9654/i, ghz: 2.4, flopsPerCycle: 32, label: "Zen4 AVX-512" },
  { match: /EPYC/i, ghz: 2.4, flopsPerCycle: 32, label: "EPYC 估算" },
  { match: /Platinum\s+8268/i, ghz: 2.9, flopsPerCycle: 64, label: "Cascade Lake AVX-512" },
  { match: /Platinum\s+8336C/i, ghz: 2.3, flopsPerCycle: 64, label: "Ice Lake AVX-512" },
  { match: /Silver\s+4410Y/i, ghz: 2.0, flopsPerCycle: 64, label: "Sapphire Rapids AVX-512" },
  { match: /Xeon/i, ghz: 2.5, flopsPerCycle: 32, label: "Xeon 估算" },
  { match: /i9-14900K/i, ghz: 3.2, flopsPerCycle: 32, label: "Raptor Lake AVX2" },
  { match: /i7-6700/i, ghz: 3.4, flopsPerCycle: 32, label: "Skylake AVX2" },
  { match: /Ryzen\s+7\s+5800H/i, ghz: 3.2, flopsPerCycle: 32, label: "Zen3 AVX2" },
];

const GPU_TFLOPS: Array<{ match: RegExp; tflops: number }> = [
  { match: /L20/i, tflops: 59.8 },
  { match: /RTX\s+PRO\s+5000/i, tflops: 73.7 },
  { match: /RTX\s+PRO\s+6000/i, tflops: 125 },
  { match: /A100.*40/i, tflops: 19.5 },
  { match: /A100/i, tflops: 19.5 },
  { match: /TITAN\s+V/i, tflops: 14.9 },
  { match: /5070\s*Ti/i, tflops: 43.9 },
  { match: /4090/i, tflops: 82.6 },
  { match: /3090/i, tflops: 35.6 },
];

function roundTflops(value: number | null, digits = 2): number | null {
  if (value === null || !Number.isFinite(value)) return null;
  const f = 10 ** digits;
  return Math.round(value * f) / f;
}

export function estimateFlops(input: FlopsInput): FlopsEstimate {
  const cpuModel = input.cpuModel?.trim() ?? "";
  const cpuCores =
    input.cpuCores && input.cpuCores > 0 ? Math.round(input.cpuCores) : null;
  let cpuTflops: number | null = null;
  let cpuNote = "CPU 型号未知";
  if (cpuModel && cpuCores) {
    const spec = CPU_SPECS.find((candidate) => candidate.match.test(cpuModel));
    if (spec) {
      cpuTflops = (cpuCores * spec.ghz * spec.flopsPerCycle) / 1000;
      cpuNote = `${spec.label} ${spec.ghz}GHz × ${cpuCores} 核 × ${spec.flopsPerCycle} FLOPs/cycle`;
    }
  }

  const gpuNames =
    input.gpuModels && input.gpuModels.length > 0
      ? input.gpuModels
      : input.gpuModel
        ? Array.from(
            { length: Math.max(0, Math.floor(input.gpuCount ?? 0)) },
            () => input.gpuModel as string,
          )
        : [];
  let gpuTflops: number | null = null;
  const perCard: string[] = [];
  for (const name of gpuNames) {
    const spec = GPU_TFLOPS.find((candidate) => candidate.match.test(name));
    if (!spec) continue;
    gpuTflops = (gpuTflops ?? 0) + spec.tflops;
    perCard.push(`${name} ${spec.tflops} TFLOPS`);
  }

  const totalTflops =
    cpuTflops === null && gpuTflops === null
      ? null
      : (cpuTflops ?? 0) + (gpuTflops ?? 0);
  const due = (value: number | null) =>
    value === null ? "n/a" : `${roundTflops(value)} TFLOPS`;
  return {
    cpuTflops: roundTflops(cpuTflops),
    gpuTflops: roundTflops(gpuTflops),
    totalTflops: roundTflops(totalTflops),
    gpuCount: gpuNames.length,
    cpuCores,
    basis: [
      `CPU: ${due(cpuTflops)} (${cpuNote})`,
      `GPU: ${due(gpuTflops)}${perCard.length ? ` (${perCard.join("; ")})` : gpuNames.length ? " (型号未知)" : ""}`,
      "理论 FP32 峰值估算，非实测基准",
    ].join("\n"),
  };
}

export function formatTflops(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "—";
  if (value >= 1000) return `${(value / 1000).toFixed(2)} PFLOPS`;
  return `${value.toFixed(1)} TFLOPS`;
}

export function formatTflopsShort(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "—";
  if (value >= 1000) return `${(value / 1000).toFixed(2)}P`;
  return `${value.toFixed(1)}T`;
}


/**
 * Estimate a configured host's compute from runtime data when available,
 * otherwise from static config metadata. Offline hosts with no metrics yet
 * still use the inventory values so they can be sorted consistently.
 */
export function estimateServerFlops(
  server: OverviewServer,
  latestGpus: GpuInfo[] = [],
): FlopsEstimate {
  const inventory =
    server.status === "inventory" ||
    server.mode === "inventory" ||
    server.enabled === false;
  const host = server.hostMeta;
  const cpuModel = host?.cpuModel ?? server.cpuModel ?? null;
  const cpuCores =
    host?.physicalCores ??
    server.cpuCores ??
    (host?.coreCount ? Math.round(host.coreCount / 2) : null);
  if (inventory || server.gpu === null) {
    return estimateFlops({
      cpuModel,
      cpuCores,
      gpuModels: server.gpuModel ? undefined : host?.gpuModels,
      gpuModel: server.gpuModel ?? null,
      gpuCount: server.gpuCount ?? host?.gpuModels.length ?? 0,
    });
  }
  const effectiveGpus = latestGpus.length > 0 ? latestGpus : server.gpus;
  return estimateFlops({
    cpuModel,
    cpuCores,
    gpuModels: effectiveGpus.map((gpu) => gpu.name),
  });
}
