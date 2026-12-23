//! Windows collector over WinRM (NTLM), executed by a bundled Python helper
//! using pywinrm. Powershell gathers metrics/processes/host info and emits
//! JSON matching the ivitals schema; the password lives in a local file
//! referenced by `winrm_password_file` (never in config.toml or argv).

use std::collections::BTreeMap;
use std::io::Write;
use std::process::{Command, Stdio};

use serde::Deserialize;

use crate::collector::{now_ms, CollectError, Collector};
use crate::model::{
    CpuInfo, Extras, GpuProcess, GpuStatus, HostInfo, MemoryInfo, MetricSample, ProcRow,
    ProcessSnapshot,
};
use crate::SCHEMA_VERSION;

const WINRM_PY: &str = include_str!("scripts/winrm_collect.py");

pub struct WinRmCollector {
    alias: String,
    host: String,
    port: u16,
    user: String,
    password_file: String,
    python: String,
    timeout_secs: u64,
    top_n: usize,
}

fn expand_tilde(path: &str) -> String {
    if let Some(rest) = path.strip_prefix("~/") {
        if let Some(home) = std::env::var_os("HOME") {
            return format!("{}/{}", home.to_string_lossy(), rest);
        }
    }
    path.to_string()
}

impl WinRmCollector {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        alias: &str,
        host: &str,
        port: u16,
        user: &str,
        password_file: &str,
        python: &str,
        timeout_secs: u64,
        top_n: usize,
    ) -> Self {
        Self {
            alias: alias.to_string(),
            host: host.to_string(),
            port,
            user: user.to_string(),
            password_file: password_file.to_string(),
            python: python.to_string(),
            timeout_secs: timeout_secs.max(20),
            top_n,
        }
    }

    fn run(&self, kind: &str) -> Result<String, CollectError> {
        let python = expand_tilde(&self.python);
        let password_file = expand_tilde(&self.password_file);
        let port = self.port.to_string();
        let top_n = self.top_n.to_string();
        let timeout = self.timeout_secs.to_string();
        let mut cmd = Command::new("timeout");
        cmd.args([
            "--signal=KILL",
            &format!("{}s", self.timeout_secs),
            &python,
            "-",
            "--host",
            &self.host,
            "--port",
            &port,
            "--user",
            &self.user,
            "--password-file",
            &password_file,
            "--alias",
            &self.alias,
            "--kind",
            kind,
            "--topn",
            &top_n,
            "--timeout",
            &timeout,
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
        let mut child = cmd.spawn().map_err(|e| CollectError::Classified {
            kind: "helper_spawn_failed".into(),
            message: format!("spawn winrm helper: {e}"),
        })?;
        if let Some(mut stdin) = child.stdin.take() {
            stdin.write_all(WINRM_PY.as_bytes())?;
        }
        let output = child
            .wait_with_output()
            .map_err(|e| CollectError::Remote(format!("wait winrm helper: {e}")))?;
        let stdout = String::from_utf8_lossy(&output.stdout);
        let stderr = String::from_utf8_lossy(&output.stderr);
        if !output.status.success() {
            let marker = "IVITALS_ERROR ";
            if let Some(line) = stderr.lines().find(|line| line.starts_with(marker)) {
                if let Ok(parsed) = serde_json::from_str::<serde_json::Value>(&line[marker.len()..])
                {
                    let error_kind = parsed
                        .get("kind")
                        .and_then(|v| v.as_str())
                        .unwrap_or("collection_failed");
                    let message = parsed
                        .get("message")
                        .and_then(|v| v.as_str())
                        .unwrap_or("winrm helper failed");
                    return Err(CollectError::Classified {
                        kind: error_kind.to_string(),
                        message: message.chars().take(400).collect(),
                    });
                }
            }
            let code = output.status.code();
            let error_kind = if matches!(code, Some(124) | Some(137)) {
                "timeout"
            } else {
                "collection_failed"
            };
            let message = stderr.trim();
            let message = if message.is_empty() {
                format!("winrm {kind} exited with status {code:?}")
            } else {
                message.chars().take(400).collect::<String>()
            };
            return Err(CollectError::Classified {
                kind: error_kind.to_string(),
                message,
            });
        }
        if stdout.trim().is_empty() {
            return Err(CollectError::Parse(format!("winrm {kind}: empty stdout")));
        }
        Ok(stdout.into_owned())
    }
}

#[derive(Debug, Deserialize)]
struct WinRmMetrics {
    schema_version: u32,
    ts_ms: i64,
    #[serde(default)]
    server: String,
    #[serde(default)]
    collect_ms: u32,
    cpu: CpuInfo,
    memory: MemoryInfo,
    gpu: GpuStatus,
    #[serde(flatten)]
    extras: Extras,
}

#[derive(Debug, Deserialize)]
struct WinRmProc {
    #[serde(default)]
    schema_version: Option<u32>,
    #[serde(default)]
    ts_ms: Option<i64>,
    #[serde(default)]
    server: Option<String>,
    #[serde(default)]
    collect_ms: Option<u32>,
    top_n: usize,
    total_procs: usize,
    #[serde(default)]
    total_threads: Option<u64>,
    #[serde(default)]
    state_counts: Option<BTreeMap<String, u32>>,
    #[serde(default)]
    gpu_processes: Option<Vec<GpuProcess>>,
    processes: Vec<ProcRow>,
}

#[derive(Debug, Deserialize)]
struct WinRmHost {
    #[serde(default)]
    schema_version: Option<u32>,
    #[serde(default)]
    ts_ms: Option<i64>,
    #[serde(default)]
    server: String,
    #[serde(default)]
    hostname: Option<String>,
    #[serde(default)]
    os: Option<String>,
    #[serde(default)]
    kernel: Option<String>,
    #[serde(default)]
    arch: Option<String>,
    #[serde(default)]
    cpu_model: Option<String>,
    #[serde(default)]
    core_count: usize,
    #[serde(default)]
    physical_cores: Option<usize>,
    #[serde(default)]
    mem_total_bytes: u64,
    #[serde(default)]
    uptime_secs: Option<u64>,
    #[serde(default)]
    gpu_models: Vec<String>,
}

impl Collector for WinRmCollector {
    fn metrics(&mut self) -> Result<MetricSample, CollectError> {
        let out = self.run("metrics")?;
        let raw: WinRmMetrics = serde_json::from_str(out.trim()).map_err(|e| {
            CollectError::Parse(format!(
                "metrics: {e} (line: {})",
                out.chars().take(200).collect::<String>()
            ))
        })?;
        Ok(MetricSample {
            schema_version: raw.schema_version,
            ts_ms: raw.ts_ms,
            server: if raw.server.is_empty() {
                self.alias.clone()
            } else {
                raw.server
            },
            mode: "winrm",
            collect_ms: raw.collect_ms,
            cpu: raw.cpu,
            memory: raw.memory,
            gpu: raw.gpu,
            extras: raw.extras,
        })
    }

    fn host_info(&mut self) -> Option<HostInfo> {
        let out = self.run("host").ok()?;
        let raw: WinRmHost = serde_json::from_str(out.trim()).ok()?;
        let ts_ms = raw.ts_ms.unwrap_or_else(now_ms);
        let uptime_secs = raw.uptime_secs;
        Some(HostInfo {
            schema_version: raw.schema_version.unwrap_or(SCHEMA_VERSION),
            ts_ms,
            server: if raw.server.is_empty() {
                self.alias.clone()
            } else {
                raw.server
            },
            mode: "winrm",
            hostname: raw.hostname.filter(|s| !s.is_empty()),
            os: raw.os.filter(|s| !s.is_empty()),
            kernel: raw.kernel.filter(|s| !s.is_empty()),
            arch: raw.arch.filter(|s| !s.is_empty()),
            cpu_model: raw
                .cpu_model
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty()),
            core_count: raw.core_count,
            physical_cores: raw.physical_cores.filter(|n| *n > 0),
            mem_total_bytes: raw.mem_total_bytes,
            boot_time_ms: uptime_secs.map(|up| ts_ms.saturating_sub((up as i64) * 1000)),
            uptime_secs,
            gpu_models: if raw.gpu_models.is_empty() {
                None
            } else {
                Some(raw.gpu_models)
            },
        })
    }

    fn processes(&mut self) -> Result<ProcessSnapshot, CollectError> {
        let out = self.run("processes")?;
        let raw: WinRmProc = serde_json::from_str(out.trim()).map_err(|e| {
            CollectError::Parse(format!(
                "processes: {e} (line: {})",
                out.chars().take(200).collect::<String>()
            ))
        })?;
        Ok(ProcessSnapshot {
            schema_version: raw.schema_version.unwrap_or(SCHEMA_VERSION),
            ts_ms: raw.ts_ms.unwrap_or_else(now_ms),
            server: raw
                .server
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| self.alias.clone()),
            mode: "winrm",
            collect_ms: raw.collect_ms.unwrap_or(0),
            top_n: raw.top_n,
            total_procs: Some(raw.total_procs),
            total_threads: raw.total_threads,
            state_counts: raw.state_counts,
            gpu_processes: raw.gpu_processes,
            processes: raw.processes,
        })
    }
}
