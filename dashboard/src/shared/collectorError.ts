/** Stable collector error kinds written by the Go/Rust/Python collectors. */
const ERROR_KIND_LABEL: Record<string, string> = {
  auth_failed: "认证失败",
  connect_timeout: "连接超时",
  dns_error: "DNS 解析失败",
  port_closed: "端口未开放",
  network_unreachable: "网络不可达",
  timeout: "采集超时",
  powershell_failed: "PowerShell 执行失败",
  powershell_empty: "PowerShell 无输出",
  winrm_transport_error: "WinRM 传输错误",
  helper_spawn_failed: "采集辅助程序启动失败",
  helper_timeout: "采集超时",
  collection_failed: "采集失败",
  remote: "远程采集失败",
  parse: "数据解析失败",
  io: "本地 I/O 错误",
};

export function errorKindLabel(kind: string): string {
  return ERROR_KIND_LABEL[kind] ?? kind.replaceAll("_", " ");
}

export function collectorErrorSummary(kind: string, message = ""): string {
  const label = errorKindLabel(kind);
  const text = message.trim();
  if (!text) return label;
  const compact = text.replace(/\s+/g, " ");
  return `${label} · ${compact.length > 120 ? `${compact.slice(0, 120)}…` : compact}`;
}
