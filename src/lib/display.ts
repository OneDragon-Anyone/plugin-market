import type { PluginEntry, PluginRelease, MarketStatus } from "./types";

export const statusLabels: Record<MarketStatus, string> = {
  listed: "已上架",
  deprecated: "已弃用",
  hidden: "已隐藏",
  suspended: "已暂停",
  removed: "已移除"
};

export function primaryRelease(plugin: PluginEntry): PluginRelease | null {
  return plugin.latest ?? plugin.latestBeta;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export function formatDate(value: string): string {
  return new Date(value).toLocaleDateString("zh-CN", { year: "numeric", month: "2-digit", day: "2-digit" });
}

export function formatCount(value: number): string {
  return value >= 10000 ? `${(value / 1000).toFixed(1)}k` : String(value);
}
