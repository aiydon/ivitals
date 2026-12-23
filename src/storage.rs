//! Single-writer storage: one OS thread drains the record channel and
//! appends JSONL lines to `data/{YYYY-MM-DD}/{alias}-{kind}.jsonl`.
//!
//! Guarantees (goal spec §8):
//! - `data/` holds only `YYYY-MM-DD` directories; files live inside them;
//! - the date is derived from each record's own `ts_ms` (UTC), so crossing
//!   UTC midnight flushes and closes the old day's files and opens the new
//!   day's — a single writer thread owns all open files;
//! - flushes every 5 s or every 32 records, whichever comes first;
//! - when the channel closes (Ctrl-C drops the sender) the writer drains
//!   the backlog, flushes everything, and exits;
//! - a disk write error is logged with a running count; ten consecutive
//!   failures stop the writer (main observes the dead join handle).

use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{self, BufReader, BufWriter, Write};
use std::path::{Path, PathBuf};
use std::sync::mpsc;
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use chrono::DateTime;
use chrono::Utc;
use flate2::read::GzDecoder;
use flate2::write::GzEncoder;
use flate2::Compression;

use crate::model::Record;

const FLUSH_INTERVAL: Duration = Duration::from_secs(5);
const FLUSH_RECORDS: u64 = 32;
const MAX_CONSECUTIVE_FAILURES: u32 = 10;
const COMPRESS_INTERVAL: Duration = Duration::from_secs(3600);
const GZIP_LEVEL: u32 = 6;

/// UTC date directory name (`YYYY-MM-DD`) for a record timestamp.
///
/// Pure function of `ts_ms`, unit-testable without a clock. Out-of-range
/// timestamps fall back to the Unix epoch day.
pub fn utc_date_str(ts_ms: i64) -> String {
    DateTime::<Utc>::from_timestamp_millis(ts_ms)
        .unwrap_or(DateTime::UNIX_EPOCH)
        .format("%Y-%m-%d")
        .to_string()
}

/// Strict `YYYY-MM-DD` directory-name parser: exactly 10 chars, digits in
/// the right places, and a real calendar date. Anything else is not ours.
fn parse_date_dir(name: &str) -> Option<chrono::NaiveDate> {
    let b = name.as_bytes();
    if b.len() != 10 || b[4] != b'-' || b[7] != b'-' {
        return None;
    }
    for (i, c) in b.iter().enumerate() {
        if i != 4 && i != 7 && !c.is_ascii_digit() {
            return None;
        }
    }
    chrono::NaiveDate::parse_from_str(name, "%Y-%m-%d").ok()
}

struct OpenFile {
    date: String,
    writer: BufWriter<File>,
}

struct Storage {
    data_dir: PathBuf,
    /// (alias, kind) -> file currently open, tagged with the UTC date it
    /// was opened for so day changes force a roll.
    files: HashMap<(String, &'static str), OpenFile>,
    since_flush: Instant,
    unflushed: u64,
    fail_streak: u32,
    flush_fail_streak: u32,
}

impl Storage {
    fn new(data_dir: PathBuf) -> Self {
        Self {
            data_dir,
            files: HashMap::new(),
            since_flush: Instant::now(),
            unflushed: 0,
            fail_streak: 0,
            flush_fail_streak: 0,
        }
    }

    fn path(&self, date: &str, alias: &str, kind: &str) -> PathBuf {
        self.data_dir
            .join(date)
            .join(format!("{alias}-{kind}.jsonl"))
    }

    /// File for this record, opened on first use and rolled when the
    /// record's UTC date differs from the date the file was opened under.
    fn file(
        &mut self,
        alias: &str,
        kind: &'static str,
        date: &str,
    ) -> io::Result<&mut BufWriter<File>> {
        let key = (alias.to_string(), kind);
        let stale = match self.files.get(&key) {
            Some(f) => f.date != date,
            None => true,
        };
        if stale {
            // Flush explicitly: BufWriter's Drop ignores errors, and a
            // failed flush at midnight must not silently lose the tail of
            // the old day's file.
            if let Some(old) = self.files.get_mut(&key) {
                if let Err(error) = old.writer.flush() {
                    log::error!(
                        "flush before day roll failed for {alias}-{kind} ({}): {error}",
                        old.date
                    );
                    return Err(error);
                }
            }
            self.files.remove(&key);
            fs::create_dir_all(self.data_dir.join(date))?;
            let f = File::options()
                .create(true)
                .append(true)
                .open(self.path(date, alias, kind))?;
            self.files.insert(
                key.clone(),
                OpenFile {
                    date: date.to_string(),
                    writer: BufWriter::new(f),
                },
            );
        }
        let entry = self
            .files
            .get_mut(&key)
            .ok_or_else(|| io::Error::other("storage file entry missing after open"))?;
        Ok(&mut entry.writer)
    }

    fn write(&mut self, rec: &Record) -> io::Result<()> {
        let date = utc_date_str(rec.ts_ms());
        let alias = rec.alias();
        let kind = rec.kind();
        let f = self.file(alias, kind, &date)?;
        let mut line = serde_json::to_string(rec)
            .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
        line.push('\n');
        f.write_all(line.as_bytes())?;
        self.unflushed += 1;
        if self.unflushed >= FLUSH_RECORDS {
            self.flush_all()?;
        }
        Ok(())
    }

    fn flush_all(&mut self) -> io::Result<()> {
        let mut first_error = None;
        for (alias, f) in self.files.iter_mut() {
            if let Err(e) = f.writer.flush() {
                log::error!("flush failed for {alias:?}: {e}");
                if first_error.is_none() {
                    first_error = Some(e);
                }
            }
        }
        if let Some(error) = first_error {
            self.flush_fail_streak += 1;
            return Err(error);
        }
        self.flush_fail_streak = 0;
        self.since_flush = Instant::now();
        self.unflushed = 0;
        Ok(())
    }
}

fn run(rx: mpsc::Receiver<Record>, data_dir: PathBuf) {
    let mut store = Storage::new(data_dir);
    'drain: loop {
        match rx.recv_timeout(Duration::from_millis(100)) {
            Ok(rec) => {
                if let Err(e) = store.write(&rec) {
                    store.fail_streak += 1;
                    log::error!(
                        "write failed ({}/{} in a row): {e}",
                        store.fail_streak,
                        MAX_CONSECUTIVE_FAILURES
                    );
                    if store.fail_streak >= MAX_CONSECUTIVE_FAILURES {
                        log::error!(
                            "giving up on storage after {MAX_CONSECUTIVE_FAILURES} consecutive failures"
                        );
                        break 'drain;
                    }
                } else {
                    store.fail_streak = 0;
                }
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {}
            Err(mpsc::RecvTimeoutError::Disconnected) => break 'drain,
        }
        if store.since_flush.elapsed() >= FLUSH_INTERVAL {
            if let Err(e) = store.flush_all() {
                log::error!(
                    "periodic flush failed ({}/{} in a row): {e}",
                    store.flush_fail_streak,
                    MAX_CONSECUTIVE_FAILURES
                );
                if store.flush_fail_streak >= MAX_CONSECUTIVE_FAILURES {
                    log::error!(
                        "giving up on storage after {MAX_CONSECUTIVE_FAILURES} consecutive flush failures"
                    );
                    break 'drain;
                }
            }
        }
    }
    // Final drain: flush everything so the last line on disk is complete.
    if let Err(e) = store.flush_all() {
        log::error!("final flush failed: {e}");
    }
}

/// Spawns the background compactor. It gzip-compresses completed UTC date
/// directories (anything older than today) and leaves the live day raw for
/// low-latency tail reads. Runs once at startup and then hourly.
pub fn spawn_compactor(data_dir: PathBuf) -> JoinHandle<()> {
    std::thread::Builder::new()
        .name("ivitals-compactor".into())
        .spawn(move || loop {
            compress_completed_days(&data_dir);
            std::thread::sleep(COMPRESS_INTERVAL);
        })
        .expect("spawn compactor thread")
}

fn compress_completed_days(data_dir: &Path) {
    let Ok(entries) = fs::read_dir(data_dir) else {
        return;
    };
    let today = Utc::now().date_naive();
    let mut dirs: Vec<PathBuf> = Vec::new();
    for entry in entries.flatten() {
        if !entry.path().is_dir() {
            continue;
        }
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if let Some(date) = parse_date_dir(&name) {
            if date < today {
                dirs.push(entry.path());
            }
        }
    }
    dirs.sort();
    for dir in dirs {
        let Ok(files) = fs::read_dir(&dir) else {
            continue;
        };
        for file in files.flatten() {
            let path = file.path();
            if path.extension().and_then(|e| e.to_str()) != Some("jsonl") {
                continue;
            }
            let gz = path.with_extension("jsonl.gz");
            let tmp = path.with_extension("jsonl.gz.tmp");
            // A previous compaction killed mid-write may leave a partial tmp.
            let _ = fs::remove_file(&tmp);
            if gz.exists() {
                if path.exists() {
                    let raw_m = fs::metadata(&path).and_then(|m| m.modified()).ok();
                    let gz_m = fs::metadata(&gz).and_then(|m| m.modified()).ok();
                    match (raw_m, gz_m) {
                        (Some(r), Some(g)) if r > g => {
                            // Raw gained records after the archive (out-of-order
                            // clock or a crash during compaction): merge both.
                            if let Err(error) = merge_gz_raw(&gz, &path, &tmp, &gz) {
                                let _ = fs::remove_file(&tmp);
                                log::warn!(
                                    "compactor: merge {} + {} failed: {error}",
                                    path.display(),
                                    gz.display()
                                );
                            }
                        }
                        _ => {
                            // Raw is the stale source of a completed archive.
                            if let Err(error) = fs::remove_file(&path) {
                                log::warn!(
                                    "compactor: remove stale raw {} failed: {error}",
                                    path.display()
                                );
                            }
                        }
                    }
                }
                continue;
            }
            if let Err(error) = compress_one(&path, &tmp, &gz) {
                let _ = fs::remove_file(&tmp);
                log::warn!("compactor: {} failed: {error}", path.display());
            }
        }
    }
}

fn merge_gz_raw(gz: &Path, raw: &Path, tmp: &Path, dst: &Path) -> io::Result<()> {
    let mut decoder = GzDecoder::new(BufReader::new(File::open(gz)?));
    let output = File::create(tmp)?;
    let mut encoder = GzEncoder::new(BufWriter::new(output), Compression::new(GZIP_LEVEL));
    io::copy(&mut decoder, &mut encoder)?;
    io::copy(&mut BufReader::new(File::open(raw)?), &mut encoder)?;
    let mut writer = encoder.finish()?;
    writer.flush()?;
    drop(writer);
    fs::rename(tmp, dst)?;
    fs::remove_file(raw)?;
    log::info!("compactor: merged {} into {}", raw.display(), gz.display());
    Ok(())
}

fn compress_one(src: &Path, tmp: &Path, dst: &Path) -> io::Result<()> {
    let input = File::open(src)?;
    let output = File::create(tmp)?;
    let mut encoder = GzEncoder::new(BufWriter::new(output), Compression::new(GZIP_LEVEL));
    let mut reader = BufReader::new(input);
    io::copy(&mut reader, &mut encoder)?;
    let mut writer = encoder.finish()?;
    writer.flush()?;
    drop(writer);
    fs::rename(tmp, dst)?;
    fs::remove_file(src)?;
    let raw_size = fs::metadata(dst)?.len();
    log::info!(
        "compactor: {} -> {} ({} bytes gz)",
        src.display(),
        dst.display(),
        raw_size
    );
    Ok(())
}

/// Spawns the writer thread. `rx` is the receiver half of the storage
/// channel; dropping the sender ends the thread after a final flush.
pub fn spawn_writer(rx: mpsc::Receiver<Record>, data_dir: PathBuf) -> io::Result<JoinHandle<()>> {
    std::thread::Builder::new()
        .name("ivitals-writer".into())
        .spawn(move || run(rx, data_dir))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Date derivation: mid-day, the 23:59:59/00:00:01 UTC midnight pair,
    /// and out-of-range fallback.
    #[test]
    fn compress_one_roundtrip() {
        let dir = std::env::temp_dir().join(format!("ivitals-compress-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let src = dir.join("a.jsonl");
        let tmp = dir.join("a.jsonl.gz.tmp");
        let dst = dir.join("a.jsonl.gz");
        let payload = "{\"a\":1}\n{\"a\":2}\n";
        fs::write(&src, payload).unwrap();
        compress_one(&src, &tmp, &dst).unwrap();
        assert!(!src.exists());
        assert!(!tmp.exists());
        let mut decoded = String::new();
        use std::io::Read;
        flate2::read::GzDecoder::new(File::open(&dst).unwrap())
            .read_to_string(&mut decoded)
            .unwrap();
        assert_eq!(decoded, payload);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn merge_gz_raw_preserves_old_and_new_lines() {
        let dir = std::env::temp_dir().join(format!("ivitals-merge-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let raw = dir.join("a.jsonl");
        let gz = dir.join("a.jsonl.gz");
        let tmp = dir.join("a.jsonl.gz.tmp");
        // Old archive has first line; raw has a later out-of-order line.
        fs::write(&raw, "{\"a\":1}\n").unwrap();
        compress_one(&raw, &tmp, &gz).unwrap();
        fs::write(&raw, "{\"a\":2}\n").unwrap();
        merge_gz_raw(&gz, &raw, &tmp, &gz).unwrap();
        assert!(!raw.exists());
        assert!(!tmp.exists());
        let mut decoded = String::new();
        use std::io::Read;
        flate2::read::GzDecoder::new(File::open(&gz).unwrap())
            .read_to_string(&mut decoded)
            .unwrap();
        assert_eq!(decoded, "{\"a\":1}\n{\"a\":2}\n");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn utc_date_str_derives_from_timestamp() {
        assert_eq!(utc_date_str(1_794_821_040_000), "2026-11-16");
        assert_eq!(utc_date_str(1_794_873_599_000), "2026-11-16"); // 23:59:59
        assert_eq!(utc_date_str(1_794_873_601_000), "2026-11-17"); // 00:00:01
        assert_eq!(utc_date_str(-1), "1969-12-31"); // 1 ms before the epoch
        assert_eq!(utc_date_str(0), "1970-01-01");
        assert_eq!(utc_date_str(i64::MAX), "1970-01-01"); // out of range -> epoch day
    }

    use crate::model::{
        CpuInfo, Extras, GpuStatus, MemoryInfo, MetricSample, ProcRow, ProcessSnapshot,
    };
    use crate::SCHEMA_VERSION;

    fn sample(server: &str, ts_ms: i64) -> MetricSample {
        MetricSample {
            schema_version: SCHEMA_VERSION,
            ts_ms,
            server: server.into(),
            mode: "local",
            collect_ms: 1,
            cpu: CpuInfo {
                global_percent: 1.0,
                core_count: 8,
                load_avg_1m: 0.1,
            },
            memory: MemoryInfo {
                total_bytes: 1000,
                used_bytes: 100,
                available_bytes: 900,
            },
            gpu: GpuStatus::Absent,
            extras: Extras::default(),
        }
    }

    fn snapshot(server: &str, ts_ms: i64) -> ProcessSnapshot {
        ProcessSnapshot {
            schema_version: SCHEMA_VERSION,
            ts_ms,
            server: server.into(),
            mode: "local",
            collect_ms: 1,
            top_n: 5,
            total_procs: Some(1),
            total_threads: Some(1),
            state_counts: None,
            gpu_processes: None,
            processes: vec![ProcRow {
                pid: 1,
                name: "init".into(),
                user: Some("root".into()),
                uid: Some(0),
                gid: Some(0),
                ppid: Some(0),
                parent_name: None,
                cmdline: Some("/sbin/init".into()),
                cwd: Some("/".into()),
                exe: Some("/sbin/init".into()),
                cpu_percent: 0.5,
                mem_percent: 0.1,
                rss_bytes: Some(4096),
                threads: Some(1),
                start_time_ms: Some(0),
                cum_cpu_ms: Some(10),
                state: Some('S'),
            }],
        }
    }

    #[test]
    fn writer_host_info_kind() {
        let dir = std::env::temp_dir().join(format!("ivitals-host-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let (tx, rx) = mpsc::channel();
        let handle = spawn_writer(rx, dir.clone()).unwrap();
        tx.send(Record::HostInfo(crate::model::HostInfo {
            schema_version: SCHEMA_VERSION,
            ts_ms: 1_794_821_040_000,
            server: "math2".into(),
            mode: "remote",
            hostname: Some("math2".into()),
            os: Some("Linux".into()),
            kernel: Some("6.1".into()),
            arch: Some("x86_64".into()),
            cpu_model: Some("EPYC".into()),
            core_count: 64,
            physical_cores: Some(32),
            mem_total_bytes: 1_000,
            boot_time_ms: Some(0),
            uptime_secs: Some(1),
            gpu_models: Some(vec!["L20".into()]),
        }))
        .unwrap();
        drop(tx);
        handle.join().unwrap();
        let path = dir.join("2026-11-16").join("math2-host.jsonl");
        let text = fs::read_to_string(&path).unwrap();
        let value: serde_json::Value = serde_json::from_str(text.lines().next().unwrap()).unwrap();
        assert_eq!(value["hostname"], "math2");
        assert_eq!(value["core_count"], 64);
        let _ = fs::remove_dir_all(&dir);
    }

    /// End-to-end writer contract: records land in
    /// `{data}/{utc date of ts_ms}/{alias}-{kind}.jsonl`, one line each,
    /// parseable as the record's own JSON (no wrapper), and a second UTC
    /// day rolls into its own directory.
    #[test]
    fn writer_partitions_by_utc_date_and_alias() {
        let dir = std::env::temp_dir().join(format!("ivitals-storage-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);

        let (tx, rx) = mpsc::channel();
        let handle = spawn_writer(rx, dir.clone()).unwrap();
        // Day 2026-11-16 (UTC)
        tx.send(Record::Metrics(Box::new(sample(
            "math2",
            1_794_821_040_000,
        ))))
        .unwrap();
        tx.send(Record::Processes(snapshot("math2", 1_794_821_040_000)))
            .unwrap();
        tx.send(Record::Metrics(Box::new(sample("amax", 1_794_821_045_000))))
            .unwrap();
        // Same server next UTC day -> new directory.
        tx.send(Record::Metrics(Box::new(sample(
            "math2",
            1_794_873_601_000,
        ))))
        .unwrap();
        drop(tx);
        handle.join().unwrap();

        let d1 = dir.join("2026-11-16");
        let d2 = dir.join("2026-11-17");
        let m1 = fs::read_to_string(d1.join("math2-metrics.jsonl")).unwrap();
        let p1 = fs::read_to_string(d1.join("math2-processes.jsonl")).unwrap();
        let a1 = fs::read_to_string(d1.join("amax-metrics.jsonl")).unwrap();
        let m2 = fs::read_to_string(d2.join("math2-metrics.jsonl")).unwrap();

        let m1: Vec<serde_json::Value> = m1
            .lines()
            .map(serde_json::from_str)
            .collect::<Result<_, _>>()
            .unwrap();
        assert_eq!(m1.len(), 1);
        assert_eq!(m1[0]["ts_ms"], 1_794_821_040_000_i64);
        assert_eq!(m1[0]["server"], "math2");
        assert_eq!(m1[0]["gpu"]["state"], "absent");
        assert!(m1[0].get("cpu_detail").is_none()); // no pseudo-values

        let p1: Vec<serde_json::Value> = p1
            .lines()
            .map(serde_json::from_str)
            .collect::<Result<_, _>>()
            .unwrap();
        assert_eq!(p1.len(), 1);
        assert_eq!(p1[0]["processes"][0]["pid"], 1);

        assert_eq!(a1.lines().count(), 1);
        let m2: Vec<serde_json::Value> = m2
            .lines()
            .map(serde_json::from_str)
            .collect::<Result<_, _>>()
            .unwrap();
        assert_eq!(m2.len(), 1);
        assert_eq!(m2[0]["ts_ms"], 1_794_873_601_000_i64);

        let _ = fs::remove_dir_all(&dir);
    }

    /// A record whose UTC day is *earlier* than the one currently open
    /// (out-of-order arrival) must reopen the earlier day's file in append
    /// mode instead of appending to the wrong day.
    #[test]
    fn writer_reopens_earlier_day() {
        let dir = std::env::temp_dir().join(format!("ivitals-rewrite-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);

        let (tx, rx) = mpsc::channel();
        let handle = spawn_writer(rx, dir.clone()).unwrap();
        tx.send(Record::Metrics(Box::new(sample("a", 1_794_821_040_000))))
            .unwrap(); // d1
        tx.send(Record::Metrics(Box::new(sample("a", 1_794_873_601_000))))
            .unwrap(); // d2
        tx.send(Record::Metrics(Box::new(sample("a", 1_794_821_050_000))))
            .unwrap(); // d1 again
        drop(tx);
        handle.join().unwrap();

        let d1 = fs::read_to_string(dir.join("2026-11-16").join("a-metrics.jsonl")).unwrap();
        let d2 = fs::read_to_string(dir.join("2026-11-17").join("a-metrics.jsonl")).unwrap();
        let d1: Vec<serde_json::Value> = d1
            .lines()
            .map(serde_json::from_str)
            .collect::<Result<_, _>>()
            .unwrap();
        assert_eq!(d1.len(), 2);
        assert_eq!(d1[0]["ts_ms"], 1_794_821_040_000_i64);
        assert_eq!(d1[1]["ts_ms"], 1_794_821_050_000_i64);
        assert_eq!(d2.lines().count(), 1);

        let _ = fs::remove_dir_all(&dir);
    }
}
