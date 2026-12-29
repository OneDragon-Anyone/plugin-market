/**
 * 构建入口：读数据仓条目 → 一次批量取数 → 决策与下载校验 → 写出索引与封面 → 打印摘要。
 *
 * 分四段：
 * 1. 取数：一轮一次批量查询，拿到所有插件的仓库信息与 release 列表；
 * 2. 规划：纯计算，定下每个版本这一轮该怎么处理，新增版本登记成待下载；
 * 3. 校验：只有新增版本会下载安装包并跑校验脚本，并发 3；
 * 4. 落地：按条目顺序执行决策、拉 readme、写盘，日志也按这个顺序输出。
 * 索引写盘、索引镜像、上一版索引的回落各有各的文件，这里只留编排。
 */

import { notifyRevoked } from "./issues/revoked";
import { notifyRejected, type RejectedNotice } from "./issues/rejected";
import { notifyPrerelease } from "./issues/prerelease";
import { closeStaleIssue } from "./issues/stale";
import { carryOver, fallbackEntry, previousEntry } from "./lib/fallback";
import {
  absentAssetDetail,
  acceptedLine,
  adoptedLine,
  bannedOwnerLine,
  changedAssetDetail,
  goneLine,
  pulledLine,
  rejectedLine,
  RELEASE_GONE_TEXT,
  reportChanges,
  revokedLine,
  uncertainLine,
  unresolvedTagLine,
  unpublishedLine,
  windowLine
} from "./lib/changes";
import { formatSize, linked } from "./lib/format";
import { type GhAsset, type GhRelease, type RepoSummary, GitHubError, assetDigest, assetKey, github } from "./lib/github-client";
import { renderSafeHtml } from "./lib/html";
import { publishIndexMirror, readIndexTarget } from "./lib/index-mirror";
import { sortPlugins, writeApi, writeJson } from "./lib/index-writer";
import { createBuildContext, readLock, type BuiltPlugin, type LockPlugin, type BuildContext, type LockRelease } from "./lib/lock";
import { checkEntries, readEntryFiles, readPolicy } from "./lib/market";
import { lockUpstreamPath } from "./lib/paths";
import { UPSTREAM_FINGERPRINT_VERSION, type UpstreamState } from "../shared/upstream";
import { buildSources, githubAssetUrl, parseMirrors, type MirrorRepo } from "./lib/mirror";
import { fetchReadme, planReadme, pruneReadmeCache, writeReadmeCache, type ReadmePlan } from "./lib/readme";
import { loadRepoData, type RepoLoad } from "./lib/repo-data";
import { errorMessage, run, runGit, runPool, withTempDir } from "./lib/runtime";
import { StepSummary } from "./lib/summary";
import { downloadAndValidate, type ZipCheck } from "./lib/validator";
import { type MarketSourceEntry, type PluginCompatibility, type PluginEntry, type PluginWarning, type RiskTag, type PluginRelease, type WarningCode } from "@/lib/types";
import { copyFile, mkdir } from "node:fs/promises";
import { basename, join } from "node:path";

/** 下载与校验同时在跑的插件数：再多也只是抢同一条出口带宽 */
const VALIDATE_CONCURRENCY = 3;
/** readme 只在缓存失效时拉，首轮冷启动也不会拖太久 */
const README_CONCURRENCY = 4;

// ---- 入口：构建编排 ----

async function main(): Promise<void> {
  const policy = await readPolicy();
  const ctx = createBuildContext(policy, await readLock());

  // 配了索引镜像但凭证不全时 静默跳过会让人以为镜像在工作；主动关闭的不报
  if (
    policy.mirror?.enabled !== false &&
    policy.mirror?.index !== undefined &&
    readIndexTarget(policy) === null
  ) {
    ctx.report.push("- ⚠️ 已配置索引镜像但 repo / token 不完整，本次跳过");
  }
  const { entries, errors } = checkEntries(await readEntryFiles(), policy);
  if (errors.length > 0) throw new Error(`market entries are invalid:\n${errors.join("\n")}`);

  // 已移除的与封禁的整条跳过：既不查也不发版
  const active = entries.filter((entry) => entry.status !== "removed" && !policy.bannedRepoIds.includes(entry.repoId));

  // 整轮的仓库数据一次查完，后面的判断都基于这份快照
  const loads = await loadRepoData(active);

  const plans: Plan[] = [];
  for (const entry of active) plans.push(await planEntry(ctx, entry, loads.get(entry.id)!));

  const outcomes = await withTempDir("market-", async (workDir) => {
    await validatePending(ctx, plans, workDir);
    return applyAll(ctx, plans);
  });

  // readme 与下载校验互不相干，落盘后再统一补，稳态下全是本地读
  await loadReadmes(outcomes);
  // 数据仓里已经删掉的插件，readme 缓存不该继续留在 lock 分支上（那边是 git add -A，只增不减）
  try {
    const dropped = await pruneReadmeCache(new Set(entries.map((entry) => entry.id)));
    if (dropped.length > 0) ctx.report.push(`- 🧹 清掉已移除插件的 readme 缓存：${dropped.join("、")}`);
  } catch (error) {
    ctx.report.push(`- ⚠️ readme 缓存清理失败（${errorMessage(error)}），下轮再试`);
  }
  for (const outcome of outcomes) ctx.report.push(...outcome.lines);

  const built = outcomes.flatMap((outcome) =>
    outcome.tail ? [finalize(outcome.tail)] : outcome.plugin ? [outcome.plugin] : []
  );
  const sorted = sortPlugins(built);
  await writeApi(ctx, sorted);
  await publishIndexMirror(ctx);
  await writeJson(ctx.lockPath, ctx.lock);
  await writeUpstreamState(active, loads);

  const summary = await renderSummary(ctx, sorted.length, entries.length);
  console.log(summary.text());
  await summary.write();
}

// ---- 上游指纹：供探测器判断变化是否已被构建带走 ----

/**
 * 记录这一轮实际取到的上游指纹，供探测器判断变化是否已被某次成功构建取到。
 * 内容只跟上游数据有关：数据没变时文件不变，锁分支也不会多出提交。
 */
async function writeUpstreamState(entries: MarketSourceEntry[], loads: Map<string, RepoLoad>): Promise<void> {
  const fingerprints: Record<string, string> = {};
  for (const entry of entries) {
    const load = loads.get(entry.id);
    if (load?.kind === "ok") fingerprints[entry.repo] = load.fingerprint;
  }
  const state: UpstreamState = {
    version: UPSTREAM_FINGERPRINT_VERSION,
    fingerprints: Object.fromEntries(Object.entries(fingerprints).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
  };
  await writeJson(lockUpstreamPath, state);
}

// ---- 单个插件的结果：取数与规划 ----

/** 这一个版本这一轮该怎么处理。规划阶段只定性质，落地阶段才动 lock */
type Decision =
  /** 附件被重传但内容一致 认下新的附件 id，版本照常收录 */
  | { kind: "adopt"; tag: string; assetId: string }
  | { kind: "revoke"; tag: string; code: "asset_changed" | "missing_asset"; detail: string }
  /** 只进站点告警 不进构建日志（缺附件、已拒绝过的同一份包） */
  | { kind: "warn"; version: string; code: WarningCode; message: string }
  /** 只进构建日志 不影响站点展示 */
  | { kind: "note"; tag: string; text: string }
  | { kind: "reject"; tag: string; version: string; assetId: string; sha256: string | null; code: WarningCode; message: string }
  /** 新增版本：要下载安装包并跑校验 */
  | { kind: "accept"; tag: string; version: string; asset: GhAsset; commit: string };

interface Job {
  entry: MarketSourceEntry;
  lines: string[];
  repo: RepoSummary;
  releases: GhRelease[];
  lock: LockPlugin;
  mirrors: MirrorRepo[];
  warnings: PluginWarning[];
  decisions: Decision[];
  /** 下载校验的结果，按 tag 存；封面文件名要用到下载时的临时路径 */
  checks: Map<string, CheckedRelease>;
  /** 下载或校验脚本抛异常：整条同步失败，这个插件本轮不发布 */
  failure?: unknown;
}

interface CheckedRelease {
  check: ZipCheck;
  /** 校验脚本导出的封面，文件名前缀去掉后拼成索引里的名字 */
  coverStem: string;
}

interface Plan {
  entry: MarketSourceEntry;
  lines: string[];
  /** 仓库取不到这类情况当场就有结论：null 表示这一轮不发布 */
  done?: BuiltPlugin | null;
  job?: Job;
}

/** 决策执行完、readme 补齐之前的中间态 */
interface Tail {
  entry: MarketSourceEntry;
  lines: string[];
  repo: RepoSummary;
  lock: LockPlugin;
  warnings: PluginWarning[];
  accepted: PluginRelease[];
  /** 索引里实际展示的版本：按配置截断 */
  visible: PluginRelease[];
  latest: PluginRelease | null;
  latestBeta: PluginRelease | null;
  primary: PluginRelease;
  downloads: number;
  readme: ReadmePlan;
}

interface Outcome {
  lines: string[];
  plugin?: BuiltPlugin;
  tail?: Tail;
}

function freshLock(entry: MarketSourceEntry): LockPlugin {
  return { repoId: entry.repoId, repo: entry.repo, maxVersionCode: 0, releases: {}, rejected: {} };
}

/** 取数与决策：这一段只算，不下载，也不改索引产物 */
async function planEntry(ctx: BuildContext, entry: MarketSourceEntry, load: RepoLoad): Promise<Plan> {
  const lines: string[] = [];
  // repoId 变了说明这个 id 换了个仓库，旧的收录记录不能再用
  if (ctx.lock[entry.id]?.repoId !== entry.repoId) ctx.lock[entry.id] = freshLock(entry);
  const lock = ctx.lock[entry.id];

  if (load.kind === "failed") {
    lines.push(`- ❌ ${linked(entry.id, repoPage(entry.repo))} sync failed: ${load.error}`);
    const previous = await previousEntry(ctx, entry.id);
    return { entry, lines, done: previous ? await carryOver(ctx, previous, parseMirrors(entry.mirror)) : null };
  }

  if (load.kind === "missing") {
    const warning: PluginWarning =
      load.byName && load.byName.id !== entry.repoId
        ? { code: "repo_identity_changed", message: `${entry.repo} 现在指向另一个仓库（repoId ${load.byName.id}），已停止同步` }
        : { code: "repo_unreachable", message: "仓库暂时无法访问，展示上一次同步的数据" };
    return { entry, lines, done: await fallbackEntry(ctx, entry, lock, warning, lines) };
  }

  const repo = load.repo;
  // 按名字取回来的仓库未必还是当初那一个：id 对不上就当仓库换了人，停止同步
  if (repo.id !== entry.repoId) {
    const warning: PluginWarning = {
      code: "repo_identity_changed",
      message: `${entry.repo} 现在指向另一个仓库（repoId ${repo.id}），已停止同步`
    };
    return { entry, lines, done: await fallbackEntry(ctx, entry, lock, warning, lines) };
  }
  if (ctx.policy.bannedUsers.includes(repo.owner.login)) {
    if (lock.bannedOwner !== repo.owner.login) {
      lines.push(bannedOwnerLine(entry.id, repo.html_url, repo.owner.login));
      lock.bannedOwner = repo.owner.login;
    }
    return { entry, lines, done: null };
  }
  delete lock.bannedOwner;

  if (lock.staleIssue !== undefined) {
    try {
      await closeStaleIssue(entry, ctx.issueTarget, lock.staleIssue, (line) => lines.push(line));
      delete lock.staleIssue;
    } catch (error) {
      lines.push(`- ⚠️ ${linked(entry.id, repo.html_url)} stale 通知关闭失败: ${errorMessage(error)}`);
    }
  }
  delete lock.unreachableSince;
  lock.repo = repo.full_name;

  const warnings: PluginWarning[] = [];
  const decisions = planReleases(entry, load.releases, lock, ctx.policy.maxZipBytes, repo.html_url);
  return {
    entry,
    lines,
    job: {
      entry,
      lines,
      repo,
      releases: load.releases,
      lock,
      mirrors: parseMirrors(entry.mirror),
      warnings,
      decisions,
      checks: new Map()
    }
  };
}

/**
 * 定下每个版本这一轮的处理方式。
 *
 * 已收录版本先看附件 id：没换过就直接跳过，换过才比哈希定去留——
 * 哈希一致认下新附件，哈希变了就下架。未收录版本里带安装包的要下载校验，这里只登记，不下载。
 */
function planReleases(
  entry: MarketSourceEntry,
  releases: GhRelease[],
  lock: LockPlugin,
  maxZipBytes: number,
  repoUrl: string
): Decision[] {
  const assetName = `${entry.id}.zip`;
  const ascending = [...releases].sort((a, b) => publishedAt(a).localeCompare(publishedAt(b)));
  const newest = ascending.at(-1);
  const decisions: Decision[] = [];

  for (const release of ascending) {
    const tag = release.tag_name;
    const version = tag.slice(1);
    const asset = release.assets.find((item) => item.name === assetName && item.state === "uploaded");
    const locked = lock.releases[tag];

    if (locked) {
      // 下架就是终局：附件传回来也不再收录
      if (locked.revokedAt) continue;
      if (!asset) {
        decisions.push({ kind: "revoke", tag, code: "missing_asset", detail: absentAssetDetail(assetName) });
        continue;
      }
      // id 没变说明附件没换过，内容必然一致
      if (assetKey(asset) === locked.assetId) continue;
      const digest = assetDigest(asset);
      if (digest !== null && digest === locked.sha256) {
        // 哈希一致，只是重传了同一份包，认下新 id 才能继续统计下载量
        decisions.push({ kind: "adopt", tag, assetId: assetKey(asset) });
      } else {
        decisions.push({ kind: "revoke", tag, code: "asset_changed", detail: changedAssetDetail(assetName) });
      }
      continue;
    }

    if (!asset) {
      // 只有最新一版缺附件才值得提醒：老版本没包是作者自己的选择
      if (release === newest) {
        decisions.push({ kind: "warn", version, code: "missing_asset", message: `${tag} 缺少 ${assetName} 附件` });
      }
      continue;
    }

    // 同一份包不重复校验；作者重建后内容变了，就当没收录过重新走一遍
    const rejected = lock.rejected[tag];
    if (rejected) {
      if (rejected.assetId === assetKey(asset)) {
        decisions.push({ kind: "warn", version, code: rejected.code, message: rejected.message });
        continue;
      }
      const digest = assetDigest(asset);
      if (digest !== null && digest === rejected.sha256) {
        decisions.push({ kind: "warn", version, code: rejected.code, message: rejected.message });
        continue;
      }
    }
    if (asset.size > maxZipBytes) {
      decisions.push({
        kind: "reject",
        tag,
        version,
        assetId: assetKey(asset),
        sha256: assetDigest(asset),
        code: "invalid_package",
        message: `${assetName} 大小 ${formatSize(asset.size)} 超过上限 ${formatSize(maxZipBytes)}`
      });
      continue;
    }
    // tag 指向的提交定位不到，readme 与 changelog 的相对地址就无从补全，这一轮先不收
    const commit = release.commit ?? "";
    if (commit === "") {
      decisions.push({ kind: "note", tag, text: unresolvedTagLine(entry.id, repoUrl, tag) });
      continue;
    }
    if (lock.unresolvedNotified?.includes(tag)) {
      const still = lock.unresolvedNotified.filter((item) => item !== tag);
      if (still.length === 0) delete lock.unresolvedNotified;
      else lock.unresolvedNotified = still;
    }
    decisions.push({ kind: "accept", tag, version, asset, commit });
  }

  return decisions;
}

// ---- 待下载版本：并发校验 ----

interface PendingCheck {
  job: Job;
  decision: Extract<Decision, { kind: "accept" }>;
}

/** 只有出现新增版本才会走到这里，常规轮次一个包都不下载 */
async function validatePending(ctx: BuildContext, plans: Plan[], workDir: string): Promise<void> {
  const tasks: PendingCheck[] = [];
  for (const plan of plans) {
    if (!plan.job) continue;
    for (const decision of plan.job.decisions) {
      if (decision.kind === "accept") tasks.push({ job: plan.job, decision });
    }
  }

  await runPool(tasks, VALIDATE_CONCURRENCY, async ({ job, decision }) => {
    const { entry } = job;
    const coverStem = join(workDir, `${entry.id}-${decision.tag}-cover`);
    try {
      const check = await downloadAndValidate(decision.asset.browser_download_url, join(workDir, `${entry.id}-${decision.tag}.zip`), {
        expectId: entry.id,
        expectTag: decision.tag,
        policy: ctx.policy,
        coverOut: coverStem
      });
      job.checks.set(decision.tag, { check, coverStem });
    } catch (error) {
      // 同一条同步失败就够了，后面不再为它继续下载
      job.failure ??= error;
    }
  });
}

// ---- 决策落地：按条目顺序 ----

async function applyAll(ctx: BuildContext, plans: Plan[]): Promise<Outcome[]> {
  const outcomes: Outcome[] = [];
  for (const plan of plans) {
    const outcome: Outcome = { lines: plan.lines };
    outcomes.push(outcome);

    if (plan.done !== undefined) {
      if (plan.done) outcome.plugin = plan.done;
      continue;
    }
    const job = plan.job!;
    try {
      if (job.failure !== undefined) throw job.failure;
      const tail = await applyJob(ctx, job);
      if (tail) outcome.tail = tail;
    } catch (error) {
      outcome.lines.push(`- ❌ ${linked(plan.entry.id, job.repo.html_url)} sync failed: ${errorMessage(error)}`);
      const previous = await previousEntry(ctx, plan.entry.id);
      if (previous) outcome.plugin = await carryOver(ctx, previous, job.mirrors);
    }
  }
  return outcomes;
}

async function applyJob(ctx: BuildContext, job: Job): Promise<Tail | null> {
  const { entry, lock, lines, warnings } = job;
  const assetName = `${entry.id}.zip`;
  const rejectedBefore = new Set(Object.keys(lock.rejected));
  const handled = new Set<string>();

  for (const decision of job.decisions) {
    switch (decision.kind) {
      case "adopt": {
        handled.add(decision.tag);
        const release = lock.releases[decision.tag];
        // 编号口径不同不代表内容变了，哈希已经证明一致，不必当成重传来报
        const previous: unknown = release.assetId;
        release.assetId = decision.assetId;
        if (typeof previous !== "number") {
          lines.push(adoptedLine(entry.id, job.repo.html_url, decision.tag));
        }
        break;
      }
      case "revoke":
        handled.add(decision.tag);
        revokeRelease(ctx, entry.id, job.repo.html_url, decision.tag, lock.releases[decision.tag], decision.code, decision.detail, warnings, lines);
        break;
      case "warn":
        warnings.push({ code: decision.code, message: decision.message, version: decision.version });
        break;
      case "note":
        if (!(lock.unresolvedNotified ?? []).includes(decision.tag)) {
          lines.push(decision.text);
          lock.unresolvedNotified = [...(lock.unresolvedNotified ?? []), decision.tag];
        }
        break;
      case "reject":
        handled.add(decision.tag);
        rejectRelease(lock, decision.tag, {
          assetId: decision.assetId,
          sha256: decision.sha256,
          code: decision.code,
          message: decision.message,
          version: decision.version
        }, warnings, lines, entry.id, job.repo.html_url);
        break;
      case "accept":
        handled.add(decision.tag);
        await acceptRelease(ctx, job, decision, assetName);
        break;
    }
  }

  // 列表里没有的已收录版本：整个 release 可能被删了、改成了草稿，也可能只是超出 50 条的列表窗口。
  // 只探这几个 tag，正常插件一个额外请求都不会发。
  const batch = [...job.releases];
  const batched = new Set(batch.map((release) => release.tag_name));
  if (lock.windowedNotified) {
    const still = lock.windowedNotified.filter((tag) => !batched.has(tag));
    if (still.length === 0) delete lock.windowedNotified;
    else lock.windowedNotified = still;
  }
  const coveredByAcceptedProbe = new Set(
    Object.entries(lock.releases)
      .filter(([tag, locked]) => !batched.has(tag) && !locked.revokedAt)
      .map(([tag]) => tag)
  );
  for (const [tag, locked] of Object.entries(lock.releases)) {
    if (batched.has(tag) || locked.revokedAt) continue;
    let found: GhRelease | null = null;
    try {
      found = await github<GhRelease>(`/repos/${job.repo.full_name}/releases/tags/${tag}`);
    } catch (error) {
      if (!(error instanceof GitHubError && error.status === 404)) {
        lines.push(uncertainLine(entry.id, job.repo.html_url, tag, errorMessage(error)));
        continue;
      }
    }
    if (found) {
      job.releases.push(found);
      if (!(lock.windowedNotified ?? []).includes(tag)) {
        lines.push(pulledLine(entry.id, job.repo.html_url, tag));
        lock.windowedNotified = [...(lock.windowedNotified ?? []), tag];
      }
      continue;
    }
    revokeRelease(ctx, entry.id, job.repo.html_url, tag, locked, "missing_asset", RELEASE_GONE_TEXT, warnings, lines);
  }

  // 未收录或已下架的版本掉出列表没人会去探：悄悄消失还是被删，摘要里得说清楚，
  // 否则探测器那轮构建就成了没有原因的运行。
  for (const [tag, previous] of Object.entries(lock.observed?.releases ?? {})) {
    if (previous.absent || batched.has(tag) || coveredByAcceptedProbe.has(tag)) continue;
    let found = false;
    try {
      await github<GhRelease>(`/repos/${job.repo.full_name}/releases/tags/${tag}`);
      found = true;
    } catch (error) {
      if (!(error instanceof GitHubError && error.status === 404)) {
        lines.push(uncertainLine(entry.id, job.repo.html_url, tag, errorMessage(error)));
        continue;
      }
    }
    lines.push(found ? windowLine(entry.id, job.repo.html_url, tag) : goneLine(entry.id, job.repo.html_url, tag));
  }

  const live = new Map(job.releases.map((release) => [release.tag_name, release]));
  lines.push(...reportChanges(entry.id, lock, job.repo, batch, new Set(live.keys()), handled));
  const accepted = Object.entries(lock.releases)
    .filter(([tag, locked]) => live.has(tag) && !locked.revokedAt)
    .map(([tag, locked]) => toRelease(tag, locked, live.get(tag)!, job.repo, job.mirrors))
    .sort((a, b) => b.versionCode - a.versionCode);

  // 通知发不出去不该影响这轮构建 单独兜住
  try {
    await notifyRevoked({
      target: ctx.issueTarget,
      entry,
      repo: job.repo,
      releases: job.releases,
      listed: accepted.length > 0,
      lock,
      log: (line) => lines.push(line)
    });
  } catch (error) {
    lines.push(`- ⚠️ ${linked(entry.id, job.repo.html_url)} 下架通知发送失败: ${errorMessage(error)}`);
  }

  // 只提醒最新一版：初次收录回溯历史时，老版本被拒是常态，不值得挨个喊
  const newest = [...job.releases].sort((a, b) => publishedAt(a).localeCompare(publishedAt(b))).at(-1);
  const freshRejects: RejectedNotice[] = [];
  for (const [tag, record] of Object.entries(lock.rejected)) {
    if (rejectedBefore.has(tag) || tag !== newest?.tag_name) continue;
    freshRejects.push({ tag, message: record.message, publishedAt: publishedAt(newest) });
  }
  try {
    await notifyRejected({
      target: ctx.issueTarget,
      entry,
      repo: job.repo,
      releases: job.releases,
      accepted,
      fresh: freshRejects,
      lock,
      log: (line) => lines.push(line)
    });
  } catch (error) {
    lines.push(`- ⚠️ ${linked(entry.id, job.repo.html_url)} 校验未通过通知发送失败: ${errorMessage(error)}`);
  }

  if (accepted.length === 0) {
    lines.push(unpublishedLine(entry.id, job.repo.html_url));
    return null;
  }

  try {
    await notifyPrerelease({
      target: ctx.issueTarget,
      entry,
      repo: job.repo,
      accepted,
      lock,
      log: (line) => lines.push(line)
    });
  } catch (error) {
    lines.push(`- ⚠️ ${linked(entry.id, job.repo.html_url)} 正式版提醒发送失败: ${errorMessage(error)}`);
  }

  const latest = accepted.find((release) => !release.prerelease) ?? null;
  const latestBeta =
    accepted.find((release) => release.prerelease && (!latest || release.versionCode > latest.versionCode)) ?? null;
  const primary = latest ?? latestBeta!;

  return {
    entry,
    lines,
    repo: job.repo,
    lock,
    warnings,
    accepted,
    visible: accepted.slice(0, ctx.policy.keepReleases),
    latest,
    latestBeta,
    primary,
    downloads: countDownloads(job.releases, lock),
    readme: await planReadme(entry.id, lock, primary.commit)
  };
}

/** 新增版本校验通过：封面落到 lock 目录 版本写进索引 */
async function acceptRelease(
  ctx: BuildContext,
  job: Job,
  decision: Extract<Decision, { kind: "accept" }>,
  assetName: string
): Promise<void> {
  const { entry, lock, lines, warnings } = job;
  const { tag, version, asset, commit } = decision;
  const checked = job.checks.get(tag);
  if (!checked) throw new Error(`missing validation result for ${tag}`);

  const reject = (code: WarningCode, message: string) =>
    rejectRelease(lock, tag, { assetId: assetKey(asset), sha256: checked.check.sha256, code, message, version }, warnings, lines, entry.id, job.repo.html_url);

  const { check, coverStem } = checked;
  if (!check.result.ok) {
    const codes = check.result.errors.map((error) => `${error.code} ${error.detail}`).join("; ");
    reject(check.result.errors.some((error) => error.code === "ID_MISMATCH") ? "id_mismatch" : "invalid_package", codes);
    return;
  }
  const versionCode = check.result.manifest.versionCode as number;
  if (versionCode <= lock.maxVersionCode) {
    reject("version_not_increased", `${tag} 的 versionCode ${versionCode} 未大于已收录的 ${lock.maxVersionCode}`);
    return;
  }

  let cover = "";
  if (check.result.coverFile) {
    cover = `${entry.id}-${versionCode}${basename(check.result.coverFile).slice(basename(coverStem).length)}`;
    await mkdir(ctx.lockCoversDir, { recursive: true });
    await copyFile(check.result.coverFile, join(ctx.lockCoversDir, cover));
  }

  lock.releases[tag] = {
    version,
    versionCode,
    commit,
    assetId: assetKey(asset),
    assetName,
    size: check.size,
    sha256: check.sha256,
    verifiedAt: ctx.now.toISOString(),
    hasAppSetting: check.result.hasAppSetting,
    cover,
    manifest: check.result.manifest
  };
  delete lock.rejected[tag];
  lock.maxVersionCode = versionCode;
  lines.push(acceptedLine(entry.id, job.repo.html_url, tag, versionCode, check.sha256));
}

/** 校验没通过：记下这份附件，同一份不再下载复查，换包后重新校验 */
function rejectRelease(
  lock: LockPlugin,
  tag: string,
  rejection: { assetId: string; sha256: string | null; code: WarningCode; message: string; version: string },
  warnings: PluginWarning[],
  lines: string[],
  entryId: string,
  repoUrl: string
): void {
  lock.rejected[tag] = { assetId: rejection.assetId, code: rejection.code, message: rejection.message };
  if (rejection.sha256 !== null) lock.rejected[tag].sha256 = rejection.sha256;
  warnings.push({ code: rejection.code, message: rejection.message, version: rejection.version });
  lines.push(rejectedLine(entryId, repoUrl, tag, rejection.message));
}

/** 发布时间取不到时回落到创建时间 */
function publishedAt(release: GhRelease): string {
  return release.published_at ?? release.created_at;
}

/** 把这个版本标记为下架：下架时间只写一次 之后每轮只重复告警 */
function revokeRelease(
  ctx: BuildContext,
  entryId: string,
  repoUrl: string,
  tag: string,
  release: LockRelease,
  code: "asset_changed" | "missing_asset",
  detail: string,
  warnings: PluginWarning[],
  lines: string[]
): void {
  if (!release.revokedAt) {
    release.revokedAt = ctx.now.toISOString();
    release.revokedReason = code;
  }
  warnings.push({ code, message: `${detail}，该版本已下架`, version: release.version });
  lines.push(revokedLine(entryId, repoUrl, tag, detail));
}

// ---- readme：只拉缓存失效的那些 ----

async function loadReadmes(outcomes: Outcome[]): Promise<void> {
  const pending: Tail[] = [];
  for (const outcome of outcomes) if (outcome.tail?.readme.fetch) pending.push(outcome.tail);
  await runPool(pending, README_CONCURRENCY, async (tail) => {
    const commit = tail.readme.fetch!;
    const result = await fetchReadme(tail.repo.full_name, commit);
    tail.readme.html = result.html;
    if (!result.cacheable) {
      // 网络类的失败不写缓存：写了就等于把这个偶发结果当成这版 readme 的定论
      tail.lines.push(`- ⚠️ ${linked(tail.entry.id, tail.repo.html_url)} readme 拉取失败，本轮留空，下轮重试`);
      return;
    }
    // 缓存写不进去只影响下一轮要不要重拉，不能让整轮构建失败
    try {
      await writeReadmeCache(tail.entry.id, result.html);
      tail.lock.readmeCommit = commit;
    } catch (error) {
      tail.lines.push(`- ⚠️ ${linked(tail.entry.id, tail.repo.html_url)} readme 缓存写入失败（${errorMessage(error)}），下轮重试`);
    }
  });
}

function finalize(tail: Tail): BuiltPlugin {
  const { entry, repo, primary } = tail;
  const primaryLock = tail.lock.releases[primary.tag];
  const manifest = primaryLock.manifest;
  const author = (manifest.author ?? {}) as { name?: string; url?: string };

  return {
    id: entry.id,
    name: String(manifest.name),
    summary: String(manifest.summary),
    repo: repo.html_url,
    repoId: repo.id,
    author: { name: author.name ?? repo.owner.login, url: author.url ?? repo.owner.html_url },
    cover: primaryLock.cover ? `covers/${primaryLock.cover}` : "",
    stars: repo.stargazers_count,
    downloads: tail.downloads,
    stale: false,
    // 缓存的是拉取结果 清洗每轮照做：规则改了能立刻生效
    readmeHtml: renderSafeHtml(tail.readme.html ?? "", repo.full_name, primary.commit),
    tags: entry.tags,
    risk: [...new Set([...((manifest.risk as RiskTag[]) ?? []), ...(entry.extraRisk ?? [])])],
    status: entry.status as PluginEntry["status"],
    pinned: entry.pinned ?? false,
    warnings: tail.warnings,
    compatibility: manifest.compatibility as PluginCompatibility,
    capabilities: {
      hasAppSetting: primaryLock.hasAppSetting,
      defaultGroup: Boolean(manifest.defaultGroup),
      needNotify: Boolean(manifest.needNotify)
    },
    latest: tail.latest,
    latestBeta: tail.latestBeta,
    releases: tail.visible,
    updatedAt: [tail.latest, tail.latestBeta].filter(Boolean).map((release) => release!.publishedAt).sort().at(-1)!
  };
}

/** 索引里每个版本给出的下载地址：GitHub 原址打底 再并上作者声明的镜像 */
function toRelease(
  tag: string,
  locked: LockRelease,
  live: GhRelease,
  repo: RepoSummary,
  mirrors: MirrorRepo[]
): PluginRelease {
  const asset = live.assets.find((item) => item.name === locked.assetName);
  const githubUrl = asset?.browser_download_url ?? githubAssetUrl(repo.full_name, tag, locked.assetName);
  return {
    version: locked.version,
    versionCode: locked.versionCode,
    tag,
    commit: locked.commit,
    prerelease: live.prerelease,
    immutable: live.immutable ?? false,
    publishedAt: publishedAt(live),
    changelogHtml: renderSafeHtml(live.body_html, repo.full_name, locked.commit),
    downloadUrl: githubUrl,
    sources: buildSources(mirrors, tag, locked.assetName, githubUrl),
    assetName: locked.assetName,
    size: locked.size,
    sha256: locked.sha256
  };
}

/** 已收录版本的 GitHub 附件下载量 下架的版本不再分发 一并剔除 */
function countDownloads(releases: GhRelease[], lock: LockPlugin): number {
  const counted = new Set(
    Object.values(lock.releases)
      .filter((release) => !release.revokedAt)
      .map((release) => release.assetId)
  );
  return releases
    .flatMap((release) => release.assets)
    .filter((asset) => counted.has(assetKey(asset)))
    .reduce((total, asset) => total + asset.download_count, 0);
}

// ---- 构建摘要 ----

interface SourceVersion {
  /** 仓库短名 三行 owner 都一样 不必重复 */
  name: string;
  /** 仓库坐标 owner/repo 用来拼链接 */
  repo: string;
  /** tag 或分支名 取不到就留空 */
  version: string;
  /** 提交 SHA */
  sha: string;
}

/** 结果在前 版本信息垫底 免得每次都要先划过三行不变的内容 */
async function renderSummary(ctx: BuildContext, published: number, total: number): Promise<StepSummary> {
  const summary = new StepSummary("Market build").paragraph(`Published ${published} / ${total} plugins.`);
  summary.raw(ctx.report);
  const sources = await sourceVersions(ctx);
  if (sources.length > 0) summary.section("Built from").bullets(sources);
  return summary;
}

/** 一次构建由数据 / 市场 / 工具三份代码共同决定 摘要里按调用链顺序列全 */
async function sourceVersions(ctx: BuildContext): Promise<string[]> {
  const lines: string[] = [];

  const data = dataVersion();
  const market = marketVersion();
  const toolsRepo = (process.env.TOOLS_REPOSITORY ?? "").trim();
  const tools: SourceVersion = {
    name: shortRepo(toolsRepo) || "tools",
    repo: toolsRepo,
    version: (process.env.TOOLS_REF ?? "").trim(),
    sha: await toolsCommit(ctx)
  };

  for (const source of [data, market, tools]) {
    const line = sourceLine(source);
    if (line !== "") lines.push(line);
  }

  return lines;
}

/** 一行一项 形如 [`plugin-market@v1`](tag) ([`1f6da8b`](commit)) 点名和版本合成一个链接 */
function sourceLine(source: SourceVersion): string {
  // 本地直接跑脚本时这些环境变量都不存在 拼出来只会剩 data / market / tools 三个空壳
  if (source.repo === "") return "";
  const base = repoPage(source.repo);
  const commit = source.sha === "" ? "" : linked(source.sha.slice(0, 7), `${base}/commit/${source.sha}`);
  const target = source.version === "" ? source.name : `${source.name}@${source.version}`;
  const head = linked(target, source.version === "" ? base : `${base}/tree/${source.version}`);
  return commit === "" ? head : `${head} (${commit})`;
}

function repoPage(repo: string): string {
  const server = (process.env.GITHUB_SERVER_URL ?? "https://github.com").replace(/\/+$/, "");
  return `${server}/${repo}`;
}

/** owner/repo 只留 repo 省得三行都在重复同一个 owner */
function shortRepo(repo: string): string {
  return repo.split("/").filter(Boolean).pop() ?? "";
}

function shortRef(rawRef: string): string {
  return rawRef.trim().replace(/^refs\/(tags|heads)\//, "");
}

/** 数据仓就是调用方 三个值都是 Actions 自带的环境变量 */
function dataVersion(): SourceVersion {
  const repo = (process.env.GITHUB_REPOSITORY ?? "").trim();
  return {
    name: shortRepo(repo) || "data",
    repo,
    version: shortRef(process.env.GITHUB_REF ?? ""),
    sha: (process.env.GITHUB_SHA ?? "").trim()
  };
}

/** 市场是 reusable workflow 自己 坐标和提交由 job.workflow_* 直接给，ref 只取最后一段 */
function marketVersion(): SourceVersion {
  const ref = (process.env.MARKET_REF ?? "").trim();
  const sha = (process.env.MARKET_SHA ?? "").trim();
  const repo = (process.env.MARKET_REPOSITORY ?? "").trim();
  const version = ref.includes("@") ? shortRef(ref.slice(ref.lastIndexOf("@") + 1)) : "";
  return { name: shortRepo(repo) || "market", repo, version, sha };
}

/** 工具仓当前检出的提交 拿不到就留空 不让摘要因此失败 */
async function toolsCommit(ctx: BuildContext): Promise<string> {
  try {
    const { stdout } = await runGit("git", ["rev-parse", "HEAD"], { cwd: ctx.toolsDir });
    return stdout.trim();
  } catch {
    return "";
  }
}

// ---- 启动 ----

run(main);
