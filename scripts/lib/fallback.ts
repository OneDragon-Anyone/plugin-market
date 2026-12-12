/** 回落上一版索引：这一轮同步不了的插件沿用线上已有条目，统计值以 stats.json 为准。 */

import { openStaleIssue } from "../issues/stale";
import { linked } from "./format";
import { type BuildContext, type BuiltPlugin, type LockPlugin } from "./lock";
import { buildSources, githubAssetUrl, parseMirrors, type MirrorRepo } from "./mirror";
import { errorMessage, requestTimeout } from "./runtime";
import {
  type MarketSourceEntry,
  type PluginEntry,
  type PluginRelease,
  type PluginStats,
  type PluginWarning
} from "@/lib/types";

// ---- 回落上一版索引 ----

/** 上一次构建写出的条目 统计字段由 stats.json 单独提供 */
type PreviousEntry = PluginEntry & Partial<PluginStats>;

/** 上一次构建的统计值 读一次就缓存 还没有 stats.json 时按空表处理 */
async function previousStats(ctx: BuildContext): Promise<Record<string, PluginStats>> {
  if (ctx.previousStatsCache !== null) return ctx.previousStatsCache;
  let loaded: Record<string, PluginStats> = {};
  if (ctx.previousApiUrl) {
    try {
      const response = await fetch(new URL("stats.json", ctx.previousApiUrl), { signal: requestTimeout() });
      if (response.ok) {
        loaded = ((await response.json()) as Record<string, PluginStats>) ?? {};
      } else if (response.status !== 404) {
        // 404 就是还没发过 属于正常情况 不用提醒
        ctx.report.push(`- ⚠️ 读不到上一版 stats.json（HTTP ${response.status}），本轮同步失败的插件统计会归零`);
      }
    } catch (error) {
      ctx.report.push(`- ⚠️ 读取上一版 stats.json 失败（${errorMessage(error)}），本轮同步失败的插件统计会归零`);
    }
  }
  ctx.previousStatsCache = loaded;
  return loaded;
}

/** 沿用上一次构建的统计值 免得同步失败的插件被清零 */
async function previousStatsFor(ctx: BuildContext, id: string): Promise<PluginStats> {
  return (await previousStats(ctx))[id] ?? { stars: 0, downloads: 0 };
}

export async function previousEntry(ctx: BuildContext, id: string): Promise<PreviousEntry | null> {
  if (!ctx.previousApiUrl) return null;
  try {
    const response = await fetch(new URL(`plugins/${id}.json`, ctx.previousApiUrl), { signal: requestTimeout() });
    return response.ok ? ((await response.json()) as PreviousEntry) : null;
  } catch {
    return null;
  }
}

/** 整条沿用上一次构建的结果：下载地址重排为「GitHub 原址 + 作者声明」，统计值以 stats.json 为准 */
export async function carryOver(
  ctx: BuildContext,
  previous: PreviousEntry,
  mirrors: MirrorRepo[]
): Promise<BuiltPlugin> {
  const entry = { ...previous };
  delete entry.stars;
  delete entry.downloads;
  const normalize = (release: PluginRelease): PluginRelease => {
    const kept = release.sources?.github;
    const githubUrl =
      kept !== undefined && kept.startsWith("https://github.com/")
        ? kept
        : githubAssetUrl(entry.repo, release.tag, release.assetName);
    return {
      ...release,
      downloadUrl: githubUrl,
      sources: buildSources(mirrors, release.tag, release.assetName, githubUrl)
    };
  };
  return {
    ...entry,
    releases: (entry.releases ?? []).map(normalize),
    latest: entry.latest ? normalize(entry.latest) : null,
    latestBeta: entry.latestBeta ? normalize(entry.latestBeta) : null,
    ...(await previousStatsFor(ctx, entry.id))
  };
}

/** 仓库这次同步不了：按天计 stale，能拿到上一版就整条沿用 */
export async function fallbackEntry(
  ctx: BuildContext,
  entry: MarketSourceEntry,
  lock: LockPlugin,
  warning: PluginWarning,
  lines: string[]
): Promise<BuiltPlugin | null> {
  lock.unreachableSince ??= ctx.now.toISOString();
  const days = (ctx.now.getTime() - new Date(lock.unreachableSince).getTime()) / 86_400_000;
  const stale = days >= ctx.policy.repoUnreachableDays;
  if (stale && !lock.staleIssue) {
    lock.staleIssue = await openStaleIssue(entry, ctx.policy.repoUnreachableDays, ctx.issueTarget);
  }
  lines.push(`- ⚠️ ${linked(entry.id, `https://github.com/${entry.repo}`)} ${warning.code}: ${warning.message}${stale ? "（stale）" : ""}`);

  const previous = await previousEntry(ctx, entry.id);
  if (!previous) return null;
  return {
    ...(await carryOver(ctx, previous, parseMirrors(entry.mirror))),
    status: entry.status as PluginEntry["status"],
    pinned: entry.pinned ?? false,
    tags: entry.tags,
    risk: [...new Set([...(previous.risk ?? []), ...(entry.extraRisk ?? [])])],
    stale,
    warnings: [warning]
  };
}
