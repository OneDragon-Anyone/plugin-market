/**
 * 上游数据的唯一观察口径：查询字段、映射、指纹和状态文件格式都在这里。
 *
 * 构建与探测器用同一套查询字段和指纹算法；构建把结果写进锁分支，
 * 探测器据此判断变化是否已经被某次成功构建取到。
 * 字段或顺序改动时必须提升 UPSTREAM_FINGERPRINT_VERSION，旧记录自动失效。
 */

/** 构建与探测器共用的取数窗口；release 一页 50 个，附件数是个位数，50 足够覆盖 */
export const UPSTREAM_RELEASE_WINDOW = 50;
export const UPSTREAM_ASSET_WINDOW = 50;

export const UPSTREAM_FINGERPRINT_VERSION = 1;

/** 构建写在锁分支上的文件名 */
export const UPSTREAM_STATE_FILE = "sources.upstream.json";

export interface UpstreamAssetNode {
  id: string;
  name: string;
  size: number;
  digest: string | null;
}

export interface UpstreamReleaseNode {
  databaseId: number;
  tagName: string;
  isDraft: boolean;
  isPrerelease: boolean;
  immutable: boolean;
  createdAt: string;
  publishedAt: string | null;
  updatedAt: string;
  tagCommit: { oid: string } | null;
  releaseAssets: { nodes: UpstreamAssetNode[] };
}

export interface UpstreamRepoNode {
  databaseId: number;
  nameWithOwner: string;
  isPrivate: boolean;
  isArchived: boolean;
  isFork: boolean;
  owner: { login: string };
  releases: { nodes: UpstreamReleaseNode[] };
}

/**
 * 指纹相关字段的唯一出处；两端都从这里拼查询，字段和顺序不会各写一份。
 * 构建另有需要的字段通过 extras 追加，只加不改已有字段。
 */
export function upstreamRepoSelection(extras: { repo?: string; owner?: string; release?: string; asset?: string } = {}): string {
  return `
    databaseId
    nameWithOwner
    isPrivate
    isArchived
    isFork
    ${extras.repo ?? ""}
    owner { login ${extras.owner ?? ""} }
    releases(first: ${UPSTREAM_RELEASE_WINDOW}, orderBy: { field: CREATED_AT, direction: DESC }) {
      nodes {
        databaseId
        tagName
        isDraft
        isPrerelease
        immutable
        createdAt
        publishedAt
        updatedAt
        tagCommit { oid }
        ${extras.release ?? ""}
        releaseAssets(first: ${UPSTREAM_ASSET_WINDOW}) {
          nodes { id name size digest ${extras.asset ?? ""} }
        }
      }
    }`;
}

/** 锁分支上的状态：哪一版口径、每个仓库的指纹；取数之后失败的构建不会留下它 */
export interface UpstreamState {
  version: number;
  fingerprints: Record<string, string>;
}

/**
 * 上游指纹：覆盖构建会读、且会进锁文件或站点的字段。
 * 指纹内字段变化才有派发权：release 增删或编辑（updatedAt）、附件增删改、
 * tag 提交、仓库归档/私有/fork/改名；非 v release 只有挤进窗口、
 * 把 v 版本挤出去时才会间接改变指纹。
 * 窗口外的版本、新出现的仓库、查不到的仓库，以及 readme、统计、镜像等
 * 都不在指纹里，只能在别的构建里顺带发现。
 * 不含 star 数和下载数——它们持续变化，刷新节奏交给整点构建。
 */
export async function upstreamFingerprint(repo: UpstreamRepoNode): Promise<string> {
  const releases = repo.releases.nodes
    .filter((release) => !release.isDraft && release.tagName.startsWith("v"))
    .map((release) => [
      release.databaseId,
      release.tagName,
      release.isPrerelease,
      release.immutable,
      release.createdAt,
      release.publishedAt,
      release.updatedAt,
      release.tagCommit?.oid ?? null,
      release.releaseAssets.nodes.map((asset) => [asset.id, asset.name, asset.size, normalizeDigest(asset.digest)])
    ]);
  const data = [repo.databaseId, repo.nameWithOwner, repo.isPrivate, repo.isArchived, repo.isFork, repo.owner.login, releases];
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(data)));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** 统一成 `sha256:<hex>`：GraphQL 与 REST 只有这一处写法差异，不统一会把没变的附件判成变了 */
function normalizeDigest(digest: string | null): string | null {
  if (digest === null || digest === "") return null;
  return digest.includes(":") ? digest : `sha256:${digest}`;
}
