//! ivitals — config-driven resident resource monitoring daemon.
//!
//! Collects resource metrics and process snapshots from a local host and SSH
//! remote hosts on a fixed interval, writing date-partitioned JSONL files.
//! The collector has no hot reload and records data only; the read-only
//! dashboard lives in `dashboard/` and consumes these files separately.
//!
//! Modules are introduced incrementally:
//! - [`config`] — TOML configuration schema, path resolution, validation
//! - [`model`] — stable core schema plus flat, extensible extras
//! - [`collector`] — local (sysinfo/NVML) and remote (ssh2 + embedded script)
//! - [`storage`] — single-writer thread, UTC date-partitioned files, compression
//! - [`scheduler`] — two-worker tokio tick loop with rate-limited warnings

/// Data schema version written into every record.
pub const SCHEMA_VERSION: u32 = 2;

pub mod collector;
pub mod config;
pub mod model;
pub mod scheduler;
pub mod storage;
