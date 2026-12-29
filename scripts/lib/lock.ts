/** 构建状态：锁文件结构，以及一次构建共享的上下文。 */

import { apiDir, lockCoversDir, lockPath, toolsDir } from "./paths";
import { type MarketPolicy, type PluginEntry, type PluginStats, type WarningCode } from "@/lib/types";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";

// ---- 共享状态与锁文件结构 ----

/** 构建产物：条目 + 每轮都会变的统计值，写盘时分开存 */
export type BuiltPlugin = PluginEntry & PluginStats;

/** 一次构建的共享状态与落盘路径 */
export interface BuildContext {
  now: Date;
  report: string[];
  policy: MarketPolicy;
  lock: Lock;
  lockPath: string;
  lockCoversDir: string;
  apiDir: string;
  previousApiUrl: string;
  toolsDir: string;
  issueTarget: string;
  /** 上一版 stats.json 只拉一次，null 表示还没读 */
  previousStatsCache: Record<string, PluginStats> | null;
}

export async function readLock(): Promise<Lock> {
  return existsSync(lockPath) ? (JSON.parse(await readFile(lockPath, "utf-8")) as Lock) : {};
}

export function createBuildContext(policy: MarketPolicy, lock: Lock): BuildContext {
  const previousApiBase = (process.env.PREVIOUS_API_URL ?? "").trim();
  return {
    now: new Date(),
    report: [],
    policy,
    lock,
    lockPath,
    lockCoversDir,
    apiDir,
    /** 统一补上结尾斜杠 相对地址才能正确拼到上一版目录下 */
    previousApiUrl: previousApiBase === "" ? "" : `${previousApiBase.replace(/\/+$/, "")}/`,
    toolsDir,
    /** 自动 issue 要写进去的仓库 空串表示这轮不发（本地跑默认不发） */
    issueTarget:
      process.env.MARKET_OPEN_ISSUES === "true" ? (process.env.GITHUB_REPOSITORY ?? "").trim() : "",
    previousStatsCache: null
  };
}

/** 已收录版本在 lock 里的记录 */
export interface LockRelease {
  version: string;
  versionCode: number;
  commit: string;
  /** 附件身份，见 assetKey()。编号对不上不代表内容变了，哈希一致就静默改写 */
  assetId: string;
  assetName: string;
  size: number;
  sha256: string;
  verifiedAt: string;
  hasAppSetting: boolean;
  cover: string;
  manifest: Record<string, unknown>;
  /** 附件内容与收录记录不一致 或附件被删除 该版本不再发布 记录保留 免得被当成新版本重新收录 */
  revokedAt?: string;
  revokedReason?: "asset_changed" | "missing_asset";
}

/** 上次观察到的仓库状态：构建摘要据此说明变化，不参与发布决策 */
export interface ObservedRepo {
  /** 当前的 owner/name：改名后就与数据源里写的不一致了 */
  fullName: string;
  archived: boolean;
  fork: boolean;
  private: boolean;
}

/** 上次观察到的 release：构建摘要据此说明变化，不参与发布决策 */
export interface ObservedRelease {
  releaseId: number;
  /** 发布标题：索引不展示，但改动会触发构建 */
  name: string;
  bodyHash: string;
  /** 安装包以外的附件指纹：多传或删掉资料也会让指纹变化 */
  assetsHash: string;
  prerelease: boolean;
  immutable: boolean;
  publishedAt: string;
  /** GitHub 最后编辑时间：其它字段都没变时用来兜底说明 */
  updatedAt: string;
  /** tag 当前指向的提交：与收录时不同说明 tag 被移动过 */
  tagCommit: string;
  /** 安装包（`<id>.zip`）的名称、大小与摘要指纹：重传、替换、删除都靠它判断；旧记录没有 */
  zipHash?: string;
  /** 安装包摘要原文：同内容重传时用来说明内容一致 */
  zipDigest?: string;
  /** 暂时从列表里消失：再出现时说明一句 */
  absent?: boolean;
}

/** 一个插件上次观察到的上游状态 */
export interface Observed {
  repo: ObservedRepo;
  /** 按 tag 记录，含未收录与已下架版本 */
  releases: Record<string, ObservedRelease>;
}

/** 校验没通过的版本：同一份包不再下载复查，内容变了才重新校验 */
interface LockRejection {
  /** 被拒那份包的身份与哈希：重传原样包不重复下载，重建后哈希不同才重新校验 */
  assetId?: string;
  sha256?: string;
  code: WarningCode;
  message: string;
}

export interface LockPlugin {
  repoId: number;
  repo: string;
  maxVersionCode: number;
  releases: Record<string, LockRelease>;
  rejected: Record<string, LockRejection>;
  /** readme 缓存对应的提交：对不上就说明这个版本换了 readme，缓存要重新拉 */
  readmeCommit?: string;
  unreachableSince?: string;
  staleIssue?: number;
  /** 下架通知发过的那条 issue 后续新下架的版本以评论追加 */
  revokedIssue?: number;
  /** 已经写进 issue 的版本 避免每次构建重复通知 */
  revokedNotified?: string[];
  /** 附件删掉、issue 关掉之后记下的记号 免得每轮重复关 */
  revokedResolved?: string;
  /** 新版本校验未通过发过的那条 issue */
  rejectedIssue?: number;
  /** 那条 issue 里点过名的版本：作者把它们删掉就算处理完了 */
  rejectedTags?: string[];
  /** 最近一次被拒版本的发布时间，用来判断作者是否已经发了更新的版本 */
  rejectedPublishedAt?: string;
  /** issue 关掉之后记下的记号 免得每轮重复关 */
  rejectedResolved?: boolean;
  /** 只有预发布版本、还没有正式版时发过的那条 issue */
  prereleaseIssue?: number;
  /** 发布正式版、issue 关掉之后记下的记号 免得每轮重复关 */
  prereleaseResolved?: boolean;
  /** 已经提醒过解析不到提交的 tag：只提醒一次，能解析到提交后清掉 */
  unresolvedNotified?: string[];
  /** 已经说明过掉出 50 条窗口的已收录版本：只说明一次，回到窗口内清掉 */
  windowedNotified?: string[];
  /** 已经提醒过封禁的账号：账号解封后清掉 */
  bannedOwner?: string;
  /** 上次观察到的仓库与版本状态：只用来解释这次构建改了什么 */
  observed?: Observed;
}

type Lock = Record<string, LockPlugin>;
