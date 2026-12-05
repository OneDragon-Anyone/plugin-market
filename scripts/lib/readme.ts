/**
 * readme 缓存：拉到的 GitHub 原始 HTML 按插件存一份，跟着 primary.commit 失效。
 *
 * 缓存的是拉取结果，不是渲染结果：`renderSafeHtml` 每轮照常执行，
 * 清洗规则改了能立刻生效。每个插件只留一个文件，覆盖写，不随版本数增长。
 */

import { lockReadmeDir, readmeCachePath } from "./paths";
import { GitHubError, githubText } from "./github-client";
import type { LockPlugin } from "./lock";
import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

/** 本轮 readme 怎么拿：命中缓存直接读，否则记下要拉的提交 */
export interface ReadmePlan {
  html: string | null;
  /** 需要重新拉取的提交；命中缓存或没有版本时为 null */
  fetch: string | null;
}

export async function planReadme(id: string, lock: LockPlugin, commit: string): Promise<ReadmePlan> {
  if (commit === "") return { html: "", fetch: null };
  const path = readmeCachePath(id);
  // commit 对得上 + 文件读得出来 才算命中；文件缺失或被清过都重新拉
  if (lock.readmeCommit === commit && existsSync(path)) {
    try {
      return { html: await readFile(path, "utf-8"), fetch: null };
    } catch {
      return { html: null, fetch: commit };
    }
  }
  return { html: null, fetch: commit };
}

interface ReadmeResult {
  html: string;
  /** 这份结果能不能写进缓存：网络类失败不写，免得把偶发失败固化下来 */
  cacheable: boolean;
}

export async function fetchReadme(fullName: string, commit: string): Promise<ReadmeResult> {
  try {
    const html = await githubText(
      `/repos/${fullName}/readme?ref=${encodeURIComponent(commit)}`,
      "application/vnd.github.html+json"
    );
    return { html, cacheable: true };
  } catch (error) {
    // 404 就是这个版本没有 readme：缓存一个空文件，免得每轮都问一次
    if (error instanceof GitHubError && error.status === 404) return { html: "", cacheable: true };
    return { html: "", cacheable: false };
  }
}

export async function writeReadmeCache(id: string, html: string): Promise<void> {
  const path = readmeCachePath(id);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, html, "utf-8");
}

/**
 * 清掉本轮已不在数据仓里的插件缓存。
 *
 * lock 分支是 `git add -A` 提交的，只增不减：插件下线后 readme 会一直躺着。
 * 这里按本轮的 id 集合收一遍，下次再上线重拉一次就好。
 */
export async function pruneReadmeCache(keep: Set<string>): Promise<string[]> {
  // 数据仓读到 0 个条目基本是故障而不是真把插件删光了，这时候留缓存比清空安全
  if (keep.size === 0) return [];
  let names: string[];
  try {
    names = await readdir(lockReadmeDir);
  } catch {
    // 目录还不存在（首轮）就没什么可清的
    return [];
  }
  const removed: string[] = [];
  for (const name of names) {
    if (!name.endsWith(".html") || keep.has(name.slice(0, -".html".length))) continue;
    await rm(join(lockReadmeDir, name), { force: true });
    removed.push(name.slice(0, -".html".length));
  }
  return removed;
}
