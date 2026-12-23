//! Collectors: one per configured server, local or remote.

pub mod extras;
pub mod local;
pub mod nvml;
pub mod remote;
pub mod winrm;

use crate::model::{HostInfo, MetricSample, ProcessSnapshot};

/// Error types for a single collection attempt. A failure never takes the
/// daemon down: the scheduler logs (rate-limited) and skips the tick for
/// that server.
#[derive(Debug)]
pub enum CollectError {
    Io(std::io::Error),
    Parse(String),
    Remote(String),
    /// Structured collector failure with a stable diagnostic kind
    /// (e.g. auth_failed, connect_timeout, port_closed, powershell_failed).
    Classified {
        kind: String,
        message: String,
    },
}

fn classify_remote(message: &str) -> &'static str {
    let lower = message.to_ascii_lowercase();
    if lower.starts_with("resolve ") {
        return "dns_error";
    }
    if lower.starts_with("connect ") {
        if lower.contains("timed out") {
            return "connect_timeout";
        }
        if lower.contains("refused") {
            return "port_closed";
        }
        if lower.contains("unreachable") || lower.contains("network") {
            return "network_unreachable";
        }
    }
    if lower.contains("auth as ") {
        return "auth_failed";
    }
    "remote"
}

impl CollectError {
    pub fn kind(&self) -> &str {
        match self {
            CollectError::Io(_) => "io",
            CollectError::Parse(_) => "parse",
            CollectError::Remote(message) => classify_remote(message),
            CollectError::Classified { kind, .. } => kind,
        }
    }

    /// Message without the duplicate `kind:` prefix for structured storage.
    pub fn message(&self) -> String {
        match self {
            CollectError::Classified { message, .. } => message.clone(),
            CollectError::Remote(message) => message.clone(),
            other => other.to_string(),
        }
    }
}

impl std::fmt::Display for CollectError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            CollectError::Io(e) => write!(f, "io error: {e}"),
            CollectError::Parse(msg) => write!(f, "parse error: {msg}"),
            CollectError::Remote(msg) => write!(f, "remote error: {msg}"),
            CollectError::Classified { kind, message } => write!(f, "{kind}: {message}"),
        }
    }
}

impl std::error::Error for CollectError {}

impl From<std::io::Error> for CollectError {
    fn from(e: std::io::Error) -> Self {
        CollectError::Io(e)
    }
}

/// Both calls are synchronous and blocking; the scheduler invokes them via
/// `spawn_blocking`. Instances are long-lived and reused across ticks so
/// CPU-usage deltas and (later) NVML handles stay warm.
pub trait Collector: Send {
    fn metrics(&mut self) -> Result<MetricSample, CollectError>;
    fn processes(&mut self) -> Result<ProcessSnapshot, CollectError>;
    /// Optional one-time identity record. Default: not supported.
    fn host_info(&mut self) -> Option<HostInfo> {
        None
    }
}

/// Milliseconds since the Unix epoch.
pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}
