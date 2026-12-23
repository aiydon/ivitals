//! TOML configuration: schema, path resolution, startup validation.
//!
//! Zero CLI arguments by design — everything the daemon does is driven by
//! `config.toml` (see README). `[extras]` fields all have defaults: missing
//! keys behave exactly like the shipped `config.toml`.

use std::path::PathBuf;

use anyhow::{bail, Context, Result};
use serde::Deserialize;

/// One monitored server. Connection fields are intentionally protocol-neutral
/// and explicit so other tools can inspect `config.toml` and test a host:
///   local  -> runs on this machine
///   remote -> SSH to host:port as user (key_file/password_file optional)
///   winrm  -> WinRM/NTLM to host:port as user (password_file required)
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Server {
    pub alias: String,
    pub mode: Mode,
    #[serde(default)]
    pub host: Option<String>,
    #[serde(default)]
    pub port: Option<u16>,
    #[serde(default)]
    pub user: Option<String>,
    /// Private key file for SSH public-key auth.
    #[serde(default)]
    pub key_file: Option<String>,
    /// Local file containing the password. SSH uses it only as a fallback
    /// after public-key auth; WinRM requires it.
    #[serde(default)]
    pub password_file: Option<String>,
    #[serde(default = "default_connect_timeout")]
    pub connect_timeout_secs: u64,
    #[serde(default = "default_exec_timeout")]
    pub exec_timeout_secs: u64,
    /// Per-server metrics interval override (seconds). Defaults to global interval.
    #[serde(default)]
    pub interval_secs: Option<u64>,
    /// Free-form human note (placement/owner). Not used by the collector.
    #[serde(default)]
    pub note: Option<String>,
    /// Business/management/LAN addresses and MACs for ops lookup.
    #[serde(default)]
    pub network: Vec<NetworkAddress>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NetworkAddress {
    #[serde(default)]
    pub role: Option<String>,
    #[serde(default)]
    pub ip: Option<String>,
    #[serde(default)]
    pub mac: Option<String>,
}

fn default_connect_timeout() -> u64 {
    5
}
fn default_exec_timeout() -> u64 {
    15
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Mode {
    Local,
    /// Linux/Unix host collected over SSH.
    Remote,
    /// Windows host collected over WinRM (NTLM) by the bundled helper.
    #[serde(rename = "winrm")]
    WinRm,
}

impl Mode {
    pub fn as_str(self) -> &'static str {
        match self {
            Mode::Local => "local",
            Mode::Remote => "remote",
            Mode::WinRm => "winrm",
        }
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GpuDetailMode {
    /// Collect whatever is free (NVML-derived); no paid probing.
    #[default]
    Auto,
    /// Explicit opt-in to the costly DCGM path (dedicated refresh thread).
    Dcgm,
    Off,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SlurmMode {
    /// Probe for slurmctld; collect only when reachable.
    #[default]
    Auto,
    Off,
}

/// Optional extended metrics. Every field has a default, so a missing
/// `[extras]` section means: all proc-based extras on, gpu/slurm auto.
#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
#[serde(default, deny_unknown_fields)]
pub struct ExtrasConfig {
    pub cpu_detail: bool,
    pub memory_detail: bool,
    pub disk_io: bool,
    pub net: bool,
    pub gpu_detail: GpuDetailMode,
    pub slurm: SlurmMode,
    /// Pressure-Stall-Information flat keys (psi_*_some), from
    /// /proc/pressure/{cpu,memory,io}.
    pub psi: bool,
    /// Mounted filesystem capacity/usage (local statvfs / remote df).
    pub fs_space: bool,
}

impl Default for ExtrasConfig {
    fn default() -> Self {
        Self {
            cpu_detail: true,
            memory_detail: true,
            disk_io: true,
            net: true,
            gpu_detail: GpuDetailMode::Auto,
            slurm: SlurmMode::Auto,
            psi: true,
            fs_space: true,
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Global {
    pub interval_secs: u64,
    pub process_interval_secs: u64,
    pub top_n_processes: usize,
    pub data_dir: String,
    pub log_level: String,
    /// Python interpreter that has pywinrm installed (WinRM collector).
    #[serde(default)]
    pub winrm_python: Option<String>,
}

impl Default for Global {
    fn default() -> Self {
        Self {
            interval_secs: 5,
            process_interval_secs: 60,
            top_n_processes: 20,
            data_dir: "data".into(),
            log_level: "info".into(),
            winrm_python: None,
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Config {
    pub schema_version: u32,
    #[serde(default)]
    pub global: Global,
    #[serde(default)]
    pub extras: ExtrasConfig,
    #[serde(default)]
    pub servers: Vec<Server>,
}

impl Config {
    /// Load from the resolved config path and validate.
    pub fn load() -> Result<Self> {
        let path = resolve_config_path();
        let text = std::fs::read_to_string(&path)
            .with_context(|| format!("reading config {}", path.display()))?;
        let cfg: Config =
            toml::from_str(&text).with_context(|| format!("parsing config {}", path.display()))?;
        cfg.validate()?;
        Ok(cfg)
    }

    /// Startup validation; any failure is fatal (better to die at boot).
    pub fn validate(&self) -> Result<()> {
        if self.schema_version != crate::SCHEMA_VERSION {
            bail!(
                "unsupported schema_version {} (expected {})",
                self.schema_version,
                crate::SCHEMA_VERSION
            );
        }
        if self.global.interval_secs < 2 {
            bail!(
                "interval_secs must be >= 2, got {}",
                self.global.interval_secs
            );
        }
        if self.global.process_interval_secs < self.global.interval_secs {
            bail!(
                "process_interval_secs ({}) must be >= interval_secs ({})",
                self.global.process_interval_secs,
                self.global.interval_secs
            );
        }
        if self.global.top_n_processes == 0 {
            bail!("top_n_processes must be >= 1");
        }
        if self.global.data_dir.trim().is_empty() {
            bail!("data_dir must not be empty");
        }
        if self.servers.is_empty() {
            bail!("at least one [[servers]] entry is required");
        }
        let mut seen = std::collections::HashSet::new();
        for s in &self.servers {
            if !seen.insert(s.alias.as_str()) {
                bail!("duplicate server alias: {}", s.alias);
            }
            if !s
                .alias
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
            {
                bail!(
                    "alias {} must match [a-zA-Z0-9_-]+ (used in file names)",
                    s.alias
                );
            }
            if let Some(interval) = s.interval_secs {
                if !(2..=3600).contains(&interval) {
                    bail!("server {} interval_secs must be 2..=3600", s.alias);
                }
            }
            match s.mode {
                Mode::Local => {}
                Mode::Remote => {
                    if s.host.as_deref().unwrap_or("").is_empty() {
                        bail!("remote server {} requires host", s.alias);
                    }
                    if s.user.as_deref().unwrap_or("").is_empty() {
                        bail!("remote server {} requires user", s.alias);
                    }
                    if s.port == Some(0) {
                        bail!("remote server {} has invalid port 0", s.alias);
                    }
                }
                Mode::WinRm => {
                    if s.host.as_deref().unwrap_or("").is_empty() {
                        bail!("winrm server {} requires host", s.alias);
                    }
                    if s.user.as_deref().unwrap_or("").is_empty() {
                        bail!("winrm server {} requires user", s.alias);
                    }
                    if s.password_file.as_deref().unwrap_or("").is_empty() {
                        bail!("winrm server {} requires password_file", s.alias);
                    }
                    if s.port == Some(0) {
                        bail!("winrm server {} has invalid port 0", s.alias);
                    }
                    if s.exec_timeout_secs == 0 {
                        bail!("winrm server {} has invalid exec_timeout_secs 0", s.alias);
                    }
                }
            }
        }
        Ok(())
    }
}

/// Resolve the config path: `$IVITALS_CONFIG` > `$PWD/config.toml` >
/// `<exe dir>/config.toml`. The final fallback is the $PWD name so error
/// messages name the expected location.
pub fn resolve_config_path() -> PathBuf {
    if let Ok(p) = std::env::var("IVITALS_CONFIG") {
        if !p.is_empty() {
            return PathBuf::from(p);
        }
    }
    let cwd = PathBuf::from("config.toml");
    if cwd.is_file() {
        return cwd;
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            let p = dir.join("config.toml");
            if p.is_file() {
                return p;
            }
        }
    }
    PathBuf::from("config.toml")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample() -> String {
        r#"
schema_version = 2

[global]
interval_secs = 5
process_interval_secs = 60
top_n_processes = 20
data_dir = "data"
log_level = "info"

[[servers]]
alias = "local"
mode = "local"

[[servers]]
alias = "math2"
mode = "remote"
host = "math2"
user = "monitor"
network = [
  { role = "business", ip = "10.0.0.2", mac = "aa:bb:cc:dd:ee:ff" },
  { role = "management", ip = "10.0.0.3", mac = "aa:bb:cc:dd:ee:00" },
]
"#
        .to_string()
    }

    #[test]
    fn parses_and_validates_sample() {
        let cfg: Config = toml::from_str(&sample()).unwrap();
        cfg.validate().unwrap();
        assert_eq!(cfg.servers.len(), 2);
        assert_eq!(cfg.servers[1].network.len(), 2);
        assert_eq!(cfg.servers[1].network[0].role.as_deref(), Some("business"));
        assert!(cfg.extras.cpu_detail);
        assert_eq!(cfg.extras.gpu_detail, GpuDetailMode::Auto);
    }

    #[test]
    fn extras_defaults_when_section_missing() {
        let stripped: String = sample()
            .lines()
            .filter(|l| {
                let t = l.trim();
                !t.starts_with('#')
                    && !matches!(
                        t,
                        "cpu_detail = true"
                            | "memory_detail = true"
                            | "disk_io = true"
                            | "net = true"
                            | "gpu_detail = \"auto\""
                            | "slurm = \"auto\""
                    )
            })
            .collect::<Vec<_>>()
            .join("\n");
        let cfg: Config = toml::from_str(&stripped).unwrap();
        cfg.validate().unwrap();
        assert_eq!(cfg.extras, ExtrasConfig::default());
    }

    #[test]
    fn rejects_bad_intervals() {
        let bad = sample().replace("interval_secs = 5", "interval_secs = 1");
        let cfg: Config = toml::from_str(&bad).unwrap();
        assert!(cfg.validate().is_err());

        let bad2 = sample().replace("process_interval_secs = 60", "process_interval_secs = 3");
        let cfg: Config = toml::from_str(&bad2).unwrap();
        assert!(cfg.validate().is_err());
    }

    #[test]
    fn rejects_duplicate_aliases_and_missing_ssh_fields() {
        let mut cfg: Config = toml::from_str(&sample()).unwrap();
        cfg.servers.push(cfg.servers[0].clone());
        assert!(cfg.validate().is_err());

        let bad = sample().replace("user = \"monitor\"", "user = \"\"");
        let cfg: Config = toml::from_str(&bad).unwrap();
        assert!(cfg.validate().is_err());
    }
}
