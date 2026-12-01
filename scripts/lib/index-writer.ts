/** 索引产物：把构建结果拆成索引、统计、搜索索引与单插件文件，封面一并拷进站点目录。 */

import { type BuildContext, type BuiltPlugin } from "./lock";
import { type MarketIndex, type PluginEntry, type PluginStats, type SearchEntry } from "@/lib/types";
import { existsSync } from "node:fs";
import { copyFile, mkdir, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

export async function writeJson(path: string, data: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(data, null, 2)}\n`, "utf-8");
}

const STATUS_RANK: Record<PluginEntry["status"], number> = {
  listed: 0,
  deprecated: 1,
  hidden: 2,
  suspended: 3
};

export function sortPlugins<T extends PluginEntry>(plugins: T[]): T[] {
  return plugins.sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    const statusDiff = STATUS_RANK[a.status] - STATUS_RANK[b.status];
    if (statusDiff !== 0) return statusDiff;
    return b.updatedAt.localeCompare(a.updatedAt);
  });
}

function toSearchEntry(plugin: PluginEntry): SearchEntry {
  return {
    id: plugin.id,
    name: plugin.name,
    summary: plugin.summary,
    author: plugin.author.name,
    tags: plugin.tags,
    risk: plugin.risk
  };
}

/** 索引里不放每次构建都会变的统计字段 写盘前拆成两份 */
function splitStats(plugins: BuiltPlugin[]): { entries: PluginEntry[]; stats: Record<string, PluginStats> } {
  const stats: Record<string, PluginStats> = {};
  const entries = plugins.map(({ stars, downloads, ...entry }) => {
    stats[entry.id] = { stars, downloads };
    return entry;
  });
  return { entries, stats };
}

/** 把封面复制到索引目录 源文件缺失时清掉地址 免得索引里留下指向空文件的链接 */
async function syncCovers(ctx: BuildContext, entries: PluginEntry[]): Promise<void> {
  for (const plugin of entries) {
    if (!plugin.cover) continue;
    const source = join(ctx.lockCoversDir, basename(plugin.cover));
    if (!existsSync(source)) {
      plugin.cover = "";
      continue;
    }
    await mkdir(join(ctx.apiDir, "covers"), { recursive: true });
    await copyFile(source, join(ctx.apiDir, plugin.cover));
  }
}

export async function writeApi(ctx: BuildContext, plugins: BuiltPlugin[]): Promise<void> {
  await rm(ctx.apiDir, { recursive: true, force: true });
  await mkdir(join(ctx.apiDir, "plugins"), { recursive: true });

  const { entries, stats } = splitStats(plugins);
  await syncCovers(ctx, entries);

  const index: MarketIndex = {
    schemaVersion: 1,
    generatedAt: ctx.now.toISOString(),
    buildId: process.env.GITHUB_SHA ?? "local",
    pluginCount: entries.length
  };
  await writeJson(join(ctx.apiDir, "index.json"), index);
  await writeJson(join(ctx.apiDir, "stats.json"), stats);
  await writeJson(join(ctx.apiDir, "plugins.json"), entries);
  await writeJson(
    join(ctx.apiDir, "search-index.json"),
    entries.filter((plugin) => plugin.status === "listed" || plugin.status === "deprecated").map(toSearchEntry)
  );
  for (const plugin of entries) {
    await writeJson(join(ctx.apiDir, "plugins", `${plugin.id}.json`), plugin);
  }
}
