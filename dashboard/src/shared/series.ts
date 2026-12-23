import type { DataGap, GpuInfo, GpuTrack, SeriesPoint } from "./types";

export interface SeriesFile {
  date: string;
  path: string;
}

export interface SeriesRequest {
  files: SeriesFile[];
  fromMs: number;
  toMs: number;
  bucketMs: number;
  maxLines: number;
  maxBytes: number;
}

export interface SeriesWorkerResult {
  points: SeriesPoint[];
  samples: number;
  malformed: number;
  missingDates: string[];
  truncated: boolean;
  scanMs: number;
  bytesRead: number;
  warnings: string[];
  gpuCount: number;
  latestGpus: GpuInfo[];
  gpuTracks: GpuTrack[];
  expectedBuckets: number;
  coveredBuckets: number;
  coveragePercent: number;
  gaps: DataGap[];
  largestGapSecs: number;
  lastSampleMs: number | null;
}

export type SeriesWorkerMessage =
  | { ok: true; result: SeriesWorkerResult }
  | { ok: false; error: string };
