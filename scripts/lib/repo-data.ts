/**
 * 仓库取数：一次 GraphQL 别名查询覆盖本轮所有插件的仓库信息、release 列表、
 * 附件哈希与 tag 指向的提交。
 *
 * 按 20 个仓库一批发出去，整轮只有这一套取数实现，没有备用路径。
 * 某个位置返回 null 说明那个仓库按名字查不到，再按 repoId 单独补一次。
 */

import { type GhAsset, type GhRelease, type RepoSummary, GitHubError, github, orNull } from "./github-client";
import { graphql } from "./github-graphql";
import { githubAssetUrl } from "./mirror";
import { errorMessage } from "./runtime";

// ---- 查询与窗口 ----

/** GitHub 单次查询 10 秒上限；20 个仓库一批，点数与报文都留了余量 */
const BATCH_SIZE = 20;
/** release 窗口：一页 50 个版本，与站点展示的版本上限同量级 */
const RELEASE_WINDOW = 50;
/** 附件窗口：一个 release 的附件数是个位数，50 足够覆盖 */
const ASSET_WINDOW = 50;
/** 502/504 是 GitHub 执行超时，退避一次再试 */
const RETRY_DELAY_MS = 1_000;

const REPO_FIELDS = `
    databaseId
    nameWithOwner
    url
    isPrivate
    isArchived
    isFork
    stargazerCount
    owner { login url }
    releases(first: ${RELEASE_WINDOW}, orderBy: { field: CREATED_AT, direction: DESC }) {
      nodes {
        databaseId
        tagName
        name
        isDraft
        isPrerelease
        immutable
        createdAt
        publishedAt
        updatedAt
        descriptionHTML
        tagCommit { oid }
        releaseAssets(first: ${ASSET_WINDOW}) {
          nodes { id name size downloadCount digest }
        }
      }
    }`;

interface RepoRequest {
  id: string;
  repo: string;
  repoId: number;
}

/** 一次取数的结果：拿到、查不到、取数失败三种，后续处理各不相同 */
export type RepoLoad =
  | { kind: "ok"; repo: RepoSummary; releases: GhRelease[] }
  /** 仓库查不到：改名、转移、删除、转私有都会走到这里 */
  | { kind: "missing"; byName: RepoSummary | null }
  /** 查询本身失败（网络、服务端异常），仓库可能还好好的 */
  | { kind: "failed"; error: string };

/** ReleaseAsset 只有 node id，没有 databaseId；数字 id 只有 REST 有 */
interface RawAsset {
  id: string;
  name: string;
  size: number;
  downloadCount: number;
  digest: string | null;
}

interface RawRelease {
  databaseId: number;
  tagName: string;
  name: string | null;
  isDraft: boolean;
  isPrerelease: boolean;
  immutable: boolean;
  createdAt: string;
  publishedAt: string | null;
  updatedAt: string;
  descriptionHTML: string | null;
  tagCommit: { oid: string } | null;
  releaseAssets: { nodes: RawAsset[] };
}

interface RawRepo {
  databaseId: number;
  nameWithOwner: string;
  url: string;
  isPrivate: boolean;
  isArchived: boolean;
  isFork: boolean;
  stargazerCount: number;
  owner: { login: string; url: string };
  releases: { nodes: RawRelease[] };
}

/** 别名写进查询语句，取值走变量；一条查询里有多少仓库就有多少对变量 */
function buildBatchQuery(count: number): string {
  const vars: string[] = [];
  const fields: string[] = [];
  for (let index = 0; index < count; index += 1) {
    vars.push(`$o${index}: String!`, `$n${index}: String!`);
    fields.push(`  r${index}: repository(owner: $o${index}, name: $n${index}) {${REPO_FIELDS}\n  }`);
  }
  return `query MarketData(${vars.join(", ")}) {\n${fields.join("\n")}\n}`;
}

// ---- 响应映射到内部类型 ----

/**
 * 哈希统一成 REST 的 `sha256:<hex>` 写法。
 * 两种情况来源不同，比得了才不会把没变过的附件判成被替换。
 */
function normalizeDigest(digest: string | null): string | null {
  if (digest === null || digest === "") return null;
  return digest.includes(":") ? digest : `sha256:${digest}`;
}

/** GraphQL 的附件按名字拼下载地址；站点索引里用的也是同一个地址 */
function toGhAsset(asset: RawAsset, fullName: string, tag: string): GhAsset {
  return {
    nodeId: asset.id,
    name: asset.name,
    size: asset.size,
    // GraphQL 只返回已经上传完的附件，没有 REST 的 state 字段
    state: "uploaded",
    download_count: asset.downloadCount,
    browser_download_url: githubAssetUrl(fullName, tag, asset.name),
    digest: normalizeDigest(asset.digest)
  };
}

function toGhRelease(raw: RawRelease, fullName: string): GhRelease {
  return {
    id: raw.databaseId,
    tag_name: raw.tagName,
    draft: raw.isDraft,
    prerelease: raw.isPrerelease,
    immutable: raw.immutable,
    created_at: raw.createdAt,
    published_at: raw.publishedAt,
    name: raw.name,
    updated_at: raw.updatedAt,
    body_html: raw.descriptionHTML ?? undefined,
    assets: raw.releaseAssets.nodes.map((asset) => toGhAsset(asset, fullName, raw.tagName)),
    commit: raw.tagCommit?.oid
  };
}

function toRepoSummary(raw: RawRepo): RepoSummary {
  return {
    id: raw.databaseId,
    full_name: raw.nameWithOwner,
    html_url: raw.url,
    private: raw.isPrivate,
    archived: raw.isArchived,
    fork: raw.isFork,
    stargazers_count: raw.stargazerCount,
    owner: { login: raw.owner.login, html_url: raw.owner.url }
  };
}

/**
 * 批量结果按名字定位，名字底下未必还是当初那个仓库。
 * id 对不上就按 id 再查一次：改名要跟过去，被别人占了才停。
 */
async function resolveSnapshot(entry: RepoRequest, raw: RawRepo): Promise<RepoLoad> {
  const snapshot = toSnapshot(raw);
  if (snapshot.repo.id === entry.repoId) return snapshot;
  return await loadOne(entry);
}

/** 列表口径与 REST 那版一致：草稿与非 `v` 开头的 tag 都不算 */
function toSnapshot(raw: RawRepo): Extract<RepoLoad, { kind: "ok" }> {
  const repo = toRepoSummary(raw);
  const releases = raw.releases.nodes
    .filter((release) => !release.isDraft && release.tagName.startsWith("v"))
    .map((release) => toGhRelease(release, repo.full_name));
  return { kind: "ok", repo, releases };
}

// ---- 查询 ----

function splitRepo(fullName: string): [string, string] {
  const [owner, name] = fullName.split("/");
  return [owner, name];
}

/** 一批仓库一次查完 顺序与入参一致 取不到的位置是 null */
async function queryBatch(names: string[]): Promise<(RawRepo | null)[]> {
  const variables: Record<string, string> = {};
  names.forEach((fullName, index) => {
    const [owner, name] = splitRepo(fullName);
    variables[`o${index}`] = owner;
    variables[`n${index}`] = name;
  });
  const result = await graphql<Record<string, RawRepo | null>>(buildBatchQuery(names.length), variables);
  // 整条查询被拒时 data 是 null：这里要报出来，别当成「这些仓库都不存在」
  if (result.data === null) {
    throw new Error(`graphql: ${result.errors.join("; ") || "no data"}`);
  }
  return names.map((_, index) => result.data?.[`r${index}`] ?? null);
}

/** 只有服务端超时、限流和连接层失败值得重试；本地 60 秒超时不重试，再等一轮只会把整轮拖长 */
function isTransient(error: unknown): boolean {
  if (error instanceof GitHubError) return error.status === 429 || error.status >= 502;
  return error instanceof TypeError;
}

/**
 * 查询本身被拒：字段在当前环境不存在、鉴权不对、GraphQL 直接回了 errors。
 * 这种情况重发同一条查询、或者拆成单个仓库重发，结果都一样，别白跑。
 */
function isRejected(error: unknown): boolean {
  if (error instanceof GitHubError) return error.status >= 400 && error.status < 500 && error.status !== 429;
  return error instanceof Error && error.message.startsWith("graphql:");
}

async function withRetry<T>(task: () => Promise<T>): Promise<T> {
  try {
    return await task();
  } catch (error) {
    if (!isTransient(error)) throw error;
    await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
    return await task();
  }
}

function chunk<T>(items: T[], size: number): T[][] {
  const batches: T[][] = [];
  for (let index = 0; index < items.length; index += size) batches.push(items.slice(index, index + size));
  return batches;
}

/**
 * 单仓库补查。
 *
 * 批量查询按名字定位，仓库改名后这个名字就查不到了，所以先按 repoId 反查现在的坐标：
 * 查得到说明只是改名，用新名字再取一次 release；查不到才当作失联。
 */
async function loadOne(entry: RepoRequest): Promise<RepoLoad> {
  let repo: RepoSummary | null;
  try {
    repo = await orNull(github<RepoSummary>(`/repositories/${entry.repoId}`));
  } catch (error) {
    return { kind: "failed", error: errorMessage(error) };
  }
  if (!repo || repo.private) {
    const byName = await orNull(github<RepoSummary>(`/repos/${entry.repo}`)).catch(() => null);
    return { kind: "missing", byName };
  }

  const fullName = repo.full_name;
  try {
    const [raw] = await withRetry(() => queryBatch([fullName]));
    // 刚按 id 查到仓库 这里却拿不到 说明这一轮取数有问题，不能当成「没有任何版本」
    if (!raw) return { kind: "failed", error: `no repository data for ${fullName}` };
    return toSnapshot(raw);
  } catch (error) {
    return { kind: "failed", error: errorMessage(error) };
  }
}

/**
 * 本轮所有插件的仓库数据。
 * 批量结果里某个仓库是 null 时单独补查一个；整批失败按错误性质决定要不要逐仓库重来。
 */
export async function loadRepoData(entries: RepoRequest[]): Promise<Map<string, RepoLoad>> {
  const loaded = new Map<string, RepoLoad>();
  const batches = chunk(entries, BATCH_SIZE);

  // 批次数只跟插件总数有关，几十个插件也就几批，直接并发发出去
  const results = await Promise.all(
    batches.map(async (batch) => {
      try {
        return { repos: await withRetry(() => queryBatch(batch.map((entry) => entry.repo))) };
      } catch (error) {
        return { repos: null, error, rejected: isRejected(error) };
      }
    })
  );

  for (const [index, batch] of batches.entries()) {
    const { repos, error, rejected } = results[index];
    for (const [offset, entry] of batch.entries()) {
      const raw = repos?.[offset] ?? null;
      if (raw) {
        loaded.set(entry.id, await resolveSnapshot(entry, raw));
        continue;
      }
      // 整批被拒（字段不存在、鉴权不对）：逐仓库重发同一条查询只会再错一遍
      if (repos === null && rejected) {
        loaded.set(entry.id, { kind: "failed", error: errorMessage(error) });
        continue;
      }
      loaded.set(entry.id, await loadOne(entry));
    }
  }
  return loaded;
}
