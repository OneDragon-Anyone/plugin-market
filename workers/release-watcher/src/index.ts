/** 插件数据变更探测器：每分钟比对一次构建读到的上游数据，任何变化都触发一次市场构建。 */

interface Env {
  /** 每个仓库一份数据指纹，只用于防重复触发，不参与收录判断 */
  STATE: KVNamespace;
  /** 细粒度 PAT：自带公开仓只读，另在目标数据仓有 Actions 写权限 */
  GH_TOKEN: string;
  /** 数据仓的插件索引，用来取要盯的仓库列表 */
  INDEX_URL: string;
  /** 被触发的数据仓，形如 owner/repo */
  DATA_REPO: string;
  /** 数据仓里的工作流文件名 */
  WORKFLOW: string;
  /** 触发时使用的分支 */
  REF: string;
}

/** 仓库全名 → 数据指纹 */
type Seen = Record<string, string>;

const STATE_KEY = "fingerprints-v1";
const API = "https://api.github.com";
/** 与构建的取数窗口保持一致，超过窗口的变化交给整点构建 */
const RELEASE_WINDOW = 50;
const ASSET_WINDOW = 50;

const REPO_FIELDS = `
    databaseId
    nameWithOwner
    isPrivate
    isArchived
    isFork
    owner { login }
    releases(first: ${RELEASE_WINDOW}, orderBy: { field: CREATED_AT, direction: DESC }) {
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
        releaseAssets(first: ${ASSET_WINDOW}) {
          nodes { id name size digest }
        }
      }
    }`;

interface RawAsset {
  id: string;
  name: string;
  size: number;
  digest: string | null;
}

interface RawRelease {
  databaseId: number | null;
  tagName: string;
  isDraft: boolean;
  isPrerelease: boolean;
  immutable: boolean;
  createdAt: string;
  publishedAt: string | null;
  updatedAt: string;
  tagCommit: { oid: string } | null;
  releaseAssets: { nodes: RawAsset[] };
}

interface RawRepo {
  databaseId: number;
  nameWithOwner: string;
  isPrivate: boolean;
  isArchived: boolean;
  isFork: boolean;
  owner: { login: string };
  releases: { nodes: RawRelease[] };
}

export default {
  async scheduled(_controller, env, _ctx): Promise<void> {
    const repos = await loadRepos(env.INDEX_URL);
    const seen = await loadSeen(env.STATE);
    const found = await loadFingerprints(repos, env.GH_TOKEN);

    // 首次运行只建立基线，不触发
    if (Object.keys(seen).length === 0) {
      await saveSeen(env.STATE, found, {});
      return;
    }

    // 新出现的仓库（新收录、改名）是 push 或整点构建的结果，只登记不再触发
    if (!hasChanges(found, seen)) {
      if (Object.keys(found).some((repo) => !(repo in seen))) await saveSeen(env.STATE, found, seen);
      return;
    }

    await dispatchBuild(env);
    // 触发成功后才记账；失败时异常抛出，下一分钟自动重试
    await saveSeen(env.STATE, found, seen);
  },
} satisfies ExportedHandler<Env>;

async function loadRepos(url: string): Promise<string[]> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`读取插件索引失败：HTTP ${res.status}`);
  const entries = (await res.json()) as { repo?: unknown }[];
  const repos = new Set<string>();
  for (const entry of entries) {
    const repo = toRepoName(entry.repo);
    if (repo) repos.add(repo);
  }
  return [...repos];
}

/** 索引里存的是 GitHub 地址，统一成 owner/name；直接写 owner/name 也能认 */
function toRepoName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = value.trim().replace(/^https?:\/\/github\.com\//, "").replace(/\.git$/, "").replace(/\/+$/, "");
  return /^[^/\s]+\/[^/\s]+$/.test(text) ? text : null;
}

async function loadSeen(kv: KVNamespace): Promise<Seen> {
  const raw = await kv.get(STATE_KEY);
  if (!raw) return {};
  try {
    return JSON.parse(raw) as Seen;
  } catch {
    return {};
  }
}

/** 一次 GraphQL 批量取所有仓的上游数据，逐个算指纹 */
async function loadFingerprints(repos: string[], token: string): Promise<Seen> {
  if (repos.length === 0) return {};

  const variables: Record<string, string> = {};
  const fields = repos.map((repo, i) => {
    const [owner, name] = repo.split("/");
    variables[`o${i}`] = owner;
    variables[`n${i}`] = name;
    return `r${i}: repository(owner: $o${i}, name: $n${i}) {${REPO_FIELDS}\n  }`;
  });
  const query = `query(${repos.map((_, i) => `$o${i}: String!, $n${i}: String!`).join(", ")}) { ${fields.join(" ")} }`;

  const res = await fetch(`${API}/graphql`, {
    method: "POST",
    headers: {
      authorization: `bearer ${token}`,
      "content-type": "application/json",
      "user-agent": "release-watcher-plugin-data"
    },
    body: JSON.stringify({ query, variables })
  });
  if (!res.ok) throw new Error(`GraphQL 查询失败：HTTP ${res.status}`);

  const payload = (await res.json()) as { data?: Record<string, RawRepo | null>; errors?: unknown };
  if (!payload.data) throw new Error(`GraphQL 没有返回数据：${JSON.stringify(payload.errors ?? null)}`);

  const found: Seen = {};
  for (const [i, repo] of repos.entries()) {
    const raw = payload.data[`r${i}`];
    // 查不到的仓本轮跳过，指纹保持原样，下一轮再试
    if (raw) found[repo] = await fingerprint(raw);
  }
  return found;
}

/**
 * 上游数据指纹：覆盖构建会读、且会进锁文件或站点的字段。
 * 不含 star 数和下载数——它们持续变化，刷新节奏交给整点构建。
 */
async function fingerprint(raw: RawRepo): Promise<string> {
  const releases = raw.releases.nodes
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
      release.releaseAssets.nodes.map((asset) => [asset.id, asset.name, asset.size, asset.digest])
    ]);
  const data = [
    raw.databaseId,
    raw.nameWithOwner,
    raw.isPrivate,
    raw.isArchived,
    raw.isFork,
    raw.owner.login,
    releases
  ];
  return sha256(JSON.stringify(data));
}

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** 只比已经登记过的仓库：新仓库的出现本身已经是另一轮构建的结果 */
function hasChanges(found: Seen, seen: Seen): boolean {
  return Object.entries(found).some(([repo, fp]) => repo in seen && seen[repo] !== fp);
}

async function saveSeen(kv: KVNamespace, found: Seen, seen: Seen): Promise<void> {
  await kv.put(STATE_KEY, JSON.stringify({ ...seen, ...found }));
}

async function dispatchBuild(env: Env): Promise<void> {
  const res = await fetch(`${API}/repos/${env.DATA_REPO}/actions/workflows/${env.WORKFLOW}/dispatches`, {
    method: "POST",
    headers: {
      authorization: `bearer ${env.GH_TOKEN}`,
      accept: "application/vnd.github+json",
      "content-type": "application/json",
      "user-agent": "release-watcher-plugin-data",
      "x-github-api-version": "2022-11-28"
    },
    body: JSON.stringify({ ref: env.REF })
  });
  if (res.status !== 204) throw new Error(`触发构建失败：HTTP ${res.status} ${await res.text()}`);
}
