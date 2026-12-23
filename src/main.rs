//! ivitals binary entry point.
//!
//! Zero command-line arguments. The only input is `config.toml`, resolved
//! in the order `$IVITALS_CONFIG` -> `$PWD/config.toml` -> `<exe dir>/config.toml`.

use std::collections::HashMap;
use std::sync::mpsc;

use ivitals::collector::local::LocalCollector;
use ivitals::collector::remote::RemoteCollector;
use ivitals::collector::winrm::WinRmCollector;
use ivitals::collector::Collector;
use ivitals::config::{Config, Mode};
use ivitals::model::Record;
use ivitals::scheduler::Scheduler;

fn main() -> anyhow::Result<()> {
    let cfg = Config::load()?;
    init_logger(&cfg.global.log_level);
    let monitored: Vec<&ivitals::config::Server> = cfg
        .servers
        .iter()
        .filter(|s| s.enabled && s.mode.is_monitored())
        .collect();
    log::info!(
        "ivitals starting: {} monitored servers ({:?}) of {} configured, interval={}s process_interval={}s data_dir={}",
        monitored.len(),
        monitored
            .iter()
            .map(|s| s.alias.as_str())
            .collect::<Vec<_>>()
            .join(", "),
        cfg.servers.len(),
        cfg.global.interval_secs,
        cfg.global.process_interval_secs,
        cfg.global.data_dir,
    );

    // One slow SSH host must not starve the others: every host runs its own
    // task on the blocking pool, so size that pool with headroom for the
    // configured fleet instead of relying on the default 512 thread cap.
    let blocking_threads = (cfg.servers.len() * 2 + 32).clamp(64, 1024);
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .max_blocking_threads(blocking_threads)
        .enable_all()
        .build()?;
    log::info!("runtime: 2 async workers, {blocking_threads} blocking threads");
    runtime.block_on(run(cfg))
}

async fn run(cfg: Config) -> anyhow::Result<()> {
    // Storage channel + single writer thread: appends JSONL under
    // data/{YYYY-MM-DD}/{alias}-{kind}.jsonl, flushes every 5s/32 records
    // and on channel close (Ctrl-C). Completed UTC days are gzip-compressed
    // in a background thread; the live day stays uncompressed.
    let (tx, rx) = mpsc::channel::<Record>();
    ivitals::storage::spawn_compactor(cfg.global.data_dir.clone().into());
    let writer = ivitals::storage::spawn_writer(rx, cfg.global.data_dir.clone().into())?;

    let mut collectors: HashMap<String, Box<dyn Collector>> = HashMap::new();
    let extras_flags = ivitals::collector::extras::Flags::from_config(&cfg.extras);
    for server in cfg
        .servers
        .iter()
        .filter(|s| s.enabled && s.mode.is_monitored())
    {
        match server.mode {
            Mode::Local => {
                collectors.insert(
                    server.alias.clone(),
                    Box::new(LocalCollector::new(
                        &server.alias,
                        cfg.global.top_n_processes,
                        extras_flags,
                    )),
                );
            }
            Mode::Remote => {
                let host = server.ssh_host.clone().unwrap_or_default();
                let user = server.ssh_user.clone().unwrap_or_default();
                collectors.insert(
                    server.alias.clone(),
                    Box::new(RemoteCollector::new(
                        &server.alias,
                        &host,
                        &user,
                        server.ssh_key.clone(),
                        server.ssh_password_file.clone(),
                        server.ssh_port,
                        server.connect_timeout_secs,
                        server.exec_timeout_secs,
                        cfg.global.top_n_processes,
                        extras_flags,
                    )),
                );
            }
            Mode::WinRm => {
                let host = server.ssh_host.clone().unwrap_or_default();
                let user = server.winrm_user.clone().unwrap_or_default();
                let password_file = server.winrm_password_file.clone().unwrap_or_default();
                let python = cfg
                    .global
                    .winrm_python
                    .clone()
                    .unwrap_or_else(|| "python3".into());
                collectors.insert(
                    server.alias.clone(),
                    Box::new(WinRmCollector::new(
                        &server.alias,
                        &host,
                        server.winrm_port.unwrap_or(5985),
                        &user,
                        &password_file,
                        &python,
                        server.winrm_timeout_secs.unwrap_or(45),
                        cfg.global.top_n_processes,
                    )),
                );
            }
            Mode::Inventory => {}
        }
    }

    let sched = Scheduler::new(&cfg, collectors, tx);
    let sched_task = tokio::spawn(async move { sched.run().await });

    let ctrl_c = tokio::signal::ctrl_c();
    tokio::pin!(ctrl_c);
    let mut fatal: Option<String> = None;
    loop {
        tokio::select! {
            signal = &mut ctrl_c => {
                signal?;
                log::info!("ctrl-c: shutting down");
                break;
            }
            _ = tokio::time::sleep(std::time::Duration::from_secs(1)) => {
                if writer.is_finished() {
                    fatal = Some("storage writer terminated; stopping to avoid silent data loss".into());
                    break;
                }
            }
        }
    }
    sched_task.abort(); // drops every sender; writer drains and flushes
    if let Err(e) = writer.join() {
        log::error!("writer thread ended abnormally: {e:?}");
    }
    if let Some(message) = fatal {
        anyhow::bail!("{message}");
    }
    Ok(())
}

fn init_logger(level: &str) {
    let mut builder =
        env_logger::Builder::from_env(env_logger::Env::default().default_filter_or("info"));
    // RUST_LOG (if set) wins over the configured level.
    if std::env::var("RUST_LOG").is_err() {
        builder.filter_level(parse_level(level));
    }
    builder.init();
}

fn parse_level(level: &str) -> log::LevelFilter {
    match level.to_ascii_lowercase().as_str() {
        "error" => log::LevelFilter::Error,
        "warn" => log::LevelFilter::Warn,
        "info" => log::LevelFilter::Info,
        "debug" => log::LevelFilter::Debug,
        "trace" => log::LevelFilter::Trace,
        _ => log::LevelFilter::Info,
    }
}
