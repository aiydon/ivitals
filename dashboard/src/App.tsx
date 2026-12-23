import { useCallback, useEffect, useState } from "react";
import {
  Gauge,
  Grid3X3,
  LayoutDashboard,
  ListTree,
  Moon,
  RefreshCw,
  ShieldCheck,
  Sun,
  Timer,
} from "lucide-react";

import { api, login, setAuthToken } from "./api";
import { CorePanel } from "./components/CorePanel";
import { FleetPanel } from "./components/Fleet";
import { OverviewPanel } from "./components/Overview";
import { ProcessPanel } from "./components/ProcessPanel";
import { SeriesPanel } from "./components/SeriesPanel";
import { formatDateTime } from "./format";
import { estimateServerFlops, formatTflops } from "./shared/flops";
import { orderHosts } from "./shared/ordering";
import type { MetaResponse, OverviewResponse } from "./shared/types";
import { useTheme } from "./theme";

const HOST_TABS = ["overview", "telemetry", "cores", "processes"] as const;
type HostTab = (typeof HOST_TABS)[number];

const TAB_LABEL: Record<HostTab, string> = {
  overview: "概览",
  telemetry: "时序",
  cores: "多核",
  processes: "进程",
};

interface Route {
  view: "fleet" | "host";
  alias: string;
  tab: HostTab;
}

function isHostTab(value: string | undefined): value is HostTab {
  return value !== undefined && (HOST_TABS as readonly string[]).includes(value);
}

function parseRoute(): Route {
  const hash = decodeURIComponent(window.location.hash.replace("#", ""));
  if (!hash || hash === "fleet") return { view: "fleet", alias: "", tab: "overview" };
  const [alias, tab] = hash.split("/");
  return { view: "host", alias, tab: isHostTab(tab) ? tab : "overview" };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function StatusDot({ status }: { status: string }) {
  return <span className={`status-dot ${status}`} aria-hidden="true" />;
}

function readStoredToken(): string {
  let token = "";
  try {
    token = sessionStorage.getItem("ivitals-detail-token") ?? "";
  } catch {
    // Ignore storage failures.
  }
  setAuthToken(token);
  return token;
}

function DetailLogin({ alias, onLogin }: { alias: string; onLogin: (token: string) => void }) {
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    try {
      const token = await login(password);
      setError(null);
      onLogin(token);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="panel detail-login">
      <h2>查看 {alias} 详情</h2>
      <p className="section-sub">总览公开可见；主机详情需要密码。</p>
      <form className="login-form" onSubmit={submit}>
        <input
          className="fleet-search login-input"
          type="password"
          value={password}
          placeholder="请输入详情访问密码"
          aria-label="详情访问密码"
          autoFocus
          onChange={(event) => setPassword(event.target.value)}
        />
        <button type="submit" disabled={busy || password.length === 0}>
          {busy ? "验证中…" : "登录"}
        </button>
      </form>
      {error && <div className="notice error">{error}</div>}
    </section>
  );
}

interface HostRow {
  alias: string;
  status: string;
  hostMeta: { hostname: string | null } | null;
  location?: string;
  rack?: string;
  note?: string;
  mode?: string;
  flopsTotal?: number | null;
}

function hostRemark(host: HostRow): string {
  const parts = [
    host.location,
    host.rack && host.rack !== host.location ? host.rack : null,
  ].filter(Boolean);
  if (parts.length > 0) return parts.join(" · ");
  return host.note ?? host.hostMeta?.hostname ?? host.mode ?? "—";
}

export function App() {
  const [meta, setMeta] = useState<MetaResponse | null>(null);
  const [metaError, setMetaError] = useState<string | null>(null);
  const [overview, setOverview] = useState<OverviewResponse | null>(null);
  const [overviewError, setOverviewError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [nonce, setNonce] = useState(0);
  const [detailToken, setDetailToken] = useState(readStoredToken);
  const [route, setRoute] = useState<Route>(parseRoute);
  const [selected, setSelected] = useState(() => {
    const initial = parseRoute();
    if (initial.alias) return initial.alias;
    try {
      return localStorage.getItem("ivitals-host") ?? "";
    } catch {
      return "";
    }
  });
  const { theme, toggle } = useTheme();

  useEffect(() => {
    const onAuthRequired = () => {
      setDetailToken("");
      setAuthToken("");
      try {
        sessionStorage.removeItem("ivitals-detail-token");
      } catch {
        // Ignore storage failures.
      }
    };
    window.addEventListener("ivitals-auth-required", onAuthRequired);
    return () => window.removeEventListener("ivitals-auth-required", onAuthRequired);
  }, []);

  const handleLogin = (token: string) => {
    setDetailToken(token);
    setAuthToken(token);
    try {
      sessionStorage.setItem("ivitals-detail-token", token);
    } catch {
      // Ignore storage failures.
    }
  };

  const logoutDetail = () => {
    setDetailToken("");
    setAuthToken("");
    try {
      sessionStorage.removeItem("ivitals-detail-token");
    } catch {
      // Ignore storage failures.
    }
  };

  const refresh = useCallback(async () => {
    setBusy(true);
    try {
      const next = await api.meta();
      setMeta(next);
      setMetaError(null);
      setNonce((value) => value + 1);
    } catch (error) {
      setMetaError(errorText(error));
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    api
      .meta(controller.signal)
      .then((next) => {
        setMeta(next);
        setMetaError(null);
      })
      .catch((error) => {
        if (!controller.signal.aborted) setMetaError(errorText(error));
      });
    return () => controller.abort();
  }, []);

  useEffect(() => {
    if (!meta) return;
    const controller = new AbortController();
    api
      .overview(controller.signal)
      .then((next) => {
        setOverview(next);
        setOverviewError(null);
      })
      .catch((error) => {
        if (!controller.signal.aborted) setOverviewError(errorText(error));
      });
    return () => controller.abort();
  }, [meta, nonce]);

  useEffect(() => {
    if (!meta) return;
    const valid = meta.servers.some((server) => server.alias === selected);
    if (!valid) setSelected(meta.servers[0]?.alias ?? "");
  }, [meta, selected]);

  useEffect(() => {
    if (!selected) return;
    try {
      localStorage.setItem("ivitals-host", selected);
    } catch {
      // Ignore storage failures.
    }
  }, [selected]);

  useEffect(() => {
    const hash =
      route.view === "fleet" ? "#fleet" : `#${route.alias}/${route.tab}`;
    window.history.replaceState(null, "", hash);
    window.scrollTo({ top: 0, behavior: "smooth" });
  }, [route]);

  useEffect(() => {
    const onHashChange = () => setRoute(parseRoute());
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);

  const openFleet = () => setRoute({ view: "fleet", alias: selected, tab: "overview" });
  const openHost = (alias: string, tab: HostTab = "overview") => {
    setSelected(alias);
    setRoute({ view: "host", alias, tab });
  };

  if (!meta && metaError) {
    return (
      <main className="app-loading">
        <div className="notice error">
          <strong>看板初始化失败</strong>
          <p>{metaError}</p>
          <button onClick={refresh} disabled={busy}>重试</button>
        </div>
      </main>
    );
  }

  if (!meta) {
    return <main className="app-loading"><div className="empty-state">正在读取配置与数据目录</div></main>;
  }

  const hostRows: HostRow[] =
    overview?.servers.map((server) => ({
      alias: server.alias,
      status: server.status,
      hostMeta: server.hostMeta,
      location: server.location,
      rack: server.rack,
      note: server.note,
      mode: server.mode,
      flopsTotal: estimateServerFlops(server).totalTflops,
    })) ??
    meta.servers.map((server) => ({
      alias: server.alias,
      status: "no-data",
      hostMeta: null,
      location: server.location,
      rack: server.rack,
      note: server.note,
      mode: server.mode,
      flopsTotal: null,
    }));
  const visibleHosts = orderHosts(hostRows, (host) => host.flopsTotal);
  const selectedServer = overview?.servers.find((server) => server.alias === selected) ?? null;
  const generated = overview?.generatedAt ?? meta.generatedAt;
  const isFleet = route.view === "fleet";
  const selectedFlops = selectedServer ? estimateServerFlops(selectedServer) : null;

  const title = isFleet ? "服务器总览" : (selectedServer?.alias ?? "主机");

  return (
    <div className="shell">
      <aside className="sidebar">
        <a
          className="brand"
          href="#fleet"
          onClick={(event) => {
            event.preventDefault();
            openFleet();
          }}
        >
          <span className="brand-mark" aria-hidden="true">
            <span /><span /><span />
          </span>
          <span>
            <span className="wordmark">ivitals</span>
            <span className="brand-sub">Server telemetry</span>
          </span>
        </a>

        <nav className="side-nav" aria-label="Global">
          <button
            type="button"
            className={`nav-item ${isFleet ? "active" : ""}`}
            onClick={openFleet}
            aria-current={isFleet ? "page" : undefined}
          >
            <LayoutDashboard size={16} strokeWidth={1.5} aria-hidden="true" />
            <span>总览</span>
          </button>
        </nav>

        <div className="side-block">
          <div className="side-label">主机</div>
          <div className="host-list">
            {visibleHosts.map((host) => (
              <button
                type="button"
                className={`host-row ${!isFleet && host.alias === selected ? "active" : ""}`}
                key={host.alias}
                onClick={() => openHost(host.alias, route.tab)}
                aria-current={!isFleet && host.alias === selected ? "true" : undefined}
                aria-label={`选择主机 ${host.alias}`}
                title={`${host.alias} · ${hostRemark(host)}${host.hostMeta?.hostname ? ` · ${host.hostMeta.hostname}` : ""}`}
              >
                <span className="host-id">
                  <StatusDot status={host.status} />
                  <span>{host.alias}</span>
                </span>
                <span className="host-meta">
                  {hostRemark(host)}
                </span>
              </button>
            ))}
          </div>
        </div>

        <div className="side-footer">
          <div className="readonly">
            <ShieldCheck size={14} strokeWidth={1.5} aria-hidden="true" />
            <span>只读 · 手动刷新</span>
          </div>
          <div
            className="mono tiny"
            title="按本地日期统计，来自 data/ 下的 UTC 分区"
          >
            数据 {meta.dates.length} 天
          </div>
        </div>
      </aside>

      <main className="main">
        <header className="page-header">
          <div>
            {!isFleet && (
              <button type="button" className="breadcrumb" onClick={openFleet}>
                <LayoutDashboard size={13} strokeWidth={1.6} aria-hidden="true" />
                总览
                <span className="breadcrumb-sep" aria-hidden="true">/</span>
                <span className="breadcrumb-current">{selectedServer?.alias ?? "主机"}</span>
              </button>
            )}
            <h1>{title}</h1>
          </div>
          <div className="header-actions">
            {!isFleet && selectedServer && (
              <span
                className="compute-pill"
                title={selectedFlops?.basis ?? "理论 FP32 峰值估算"}
              >
                算力 ≈ {formatTflops(selectedFlops?.totalTflops ?? null)}
              </span>
            )}
            <div className="mono updated" title="仅手动刷新，不会自动重扫">
              <span>{formatDateTime(generated)}</span>
              <span className="muted">手动刷新</span>
            </div>
            {!isFleet && detailToken && (
              <button type="button" className="ghost" onClick={logoutDetail}>
                退出
              </button>
            )}
            <button
              className="ghost icon-button"
              onClick={toggle}
              aria-label={theme === "dark" ? "切换到浅色模式" : "切换到深色模式"}
              title={theme === "dark" ? "浅色模式" : "深色模式"}
            >
              {theme === "dark" ? (
                <Sun size={15} strokeWidth={1.6} aria-hidden="true" />
              ) : (
                <Moon size={15} strokeWidth={1.6} aria-hidden="true" />
              )}
            </button>
            <button onClick={refresh} disabled={busy}>
              <RefreshCw size={15} strokeWidth={1.6} aria-hidden="true" />
              {busy ? "刷新中" : "刷新"}
            </button>
          </div>
        </header>

        {!isFleet && (
          <div className="host-tabs" role="tablist" aria-label="主机视图">
            {HOST_TABS.map((tab) => {
              const Icon =
                tab === "overview"
                  ? Gauge
                  : tab === "telemetry"
                    ? Timer
                    : tab === "cores"
                      ? Grid3X3
                      : ListTree;
              return (
                <button
                  type="button"
                  role="tab"
                  key={tab}
                  className={`host-tab ${route.tab === tab ? "active" : ""}`}
                  aria-selected={route.tab === tab}
                  onClick={() => openHost(selected, tab)}
                >
                  <Icon size={14} strokeWidth={1.5} aria-hidden="true" />
                  {TAB_LABEL[tab]}
                </button>
              );
            })}
          </div>
        )}

        {meta.warnings.length > 0 && !isFleet && (
          <div className="notice warn">
            <strong>配置提示</strong>
            <ul>
              {meta.warnings.map((warning, index) => (
                <li key={`${index}-${warning}`}>{warning}</li>
              ))}
            </ul>
          </div>
        )}

        {(metaError || overviewError) && (
          <div className="notice error">
            <strong>看板服务未连接或读取失败</strong>
            <p>{metaError ?? overviewError}</p>

            <button className="ghost" onClick={refresh} disabled={busy}>
              立即重试
            </button>
          </div>
        )}

        {isFleet && (
          <FleetPanel
            overview={overview}
            meta={meta}
            loading={!overview && !overviewError}
            reloadToken={nonce}
            onRetry={refresh}
            onSelect={(alias) => openHost(alias, "overview")}
          />
        )}

        {!isFleet && meta.detailAuthRequired && !detailToken ? (
          <DetailLogin alias={selected} onLogin={handleLogin} />
        ) : (
          <>
            {!isFleet && route.tab === "overview" && (
              <OverviewPanel
                server={selectedServer}
                loading={!overview && !overviewError}
                error={null}
              />
            )}
            {!isFleet && route.tab === "telemetry" && (
              <SeriesPanel meta={meta} server={selected} reloadToken={nonce} />
            )}
            {!isFleet && route.tab === "cores" && (
              <CorePanel meta={meta} server={selected} reloadToken={nonce} />
            )}
            {!isFleet && route.tab === "processes" && (
              <ProcessPanel meta={meta} server={selected} reloadToken={nonce} />
            )}
          </>
        )}

      </main>
    </div>
  );
}
