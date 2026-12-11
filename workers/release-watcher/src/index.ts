/**
 * 插件数据变更探测器：每分钟比对一次构建读到的上游数据。
 * 变化要稳定一分钟才触发构建：发布后几十秒内常有二次编辑，等一轮能把两次变化并成一次。
 * 该工作流已有构建在排队或运行时跳过这一轮，避免和 push 触发的构建撞在一起。
 */

interface Env {
  /** 每个仓库一份数据指纹，只用于防重复触发，不参与收录判断 */
  STATE: KVNamespace;
  /** 细粒度 PAT：只用来读第三方公开仓的 release，不参与触发 */
  GH_TOKEN: string;
  /** 组织 GitHub App：用它的安装令牌触发构建，运行记录显示 App 而不是个人账号 */
  GITHUB_APP_ID: string;
  GITHUB_APP_INSTALLATION_ID: string;
  /** App 私钥（PKCS#8 PEM），通过 wrangler secret 写入 */
  GITHUB_APP_PRIVATE_KEY: string;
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

/** 待确认的指纹，附带第一次观察到这批变化的时间 */
interface Pending {
  at: string | null;
  seen: Seen;
}

const STATE_KEY = "fingerprints-v1";
/** 上一轮看到的指纹：连续两轮相同才派发，避免发布后的快速二次编辑各触发一次 */
const PENDING_KEY = "pending-fingerprints-v1";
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
    const pending = await loadPending(env.STATE);

    // 首次运行只建立基线，不触发
    if (Object.keys(seen).length === 0) {
      await saveSeen(env.STATE, found, {});
      if (pending) await env.STATE.delete(PENDING_KEY);
      return;
    }

    // 新出现的仓库（新收录、改名）是 push 或整点构建的结果，只登记不再触发
    if (!hasChanges(found, seen)) {
      if (Object.keys(found).some((repo) => !(repo in seen))) await saveSeen(env.STATE, found, seen);
      // 变化在确认期间自己消失了（比如作者又改回去），待确认指纹跟着作废
      if (pending) await env.STATE.delete(PENDING_KEY);
      return;
    }

    // 第一轮看到变化先按兵不动：release 发布后几十秒内常会被再编辑一次，
    // 等下一轮指纹仍然相同再派发，两次变化只建一次
    if (!sameFingerprints(found, pending?.seen ?? null)) {
      await savePending(env.STATE, found);
      return;
    }

    const token = await installationToken(env);
    const runs = await listRuns(env, token);
    // 已有构建在排队或运行时不派发：这一轮不动指纹，下一分钟再看
    if (runs.some((run) => ACTIVE_RUN_STATUSES.has(run.status ?? ""))) return;

    // 观察到变化之后已经有构建成功跑完，说明这批 release 已经被它抓走，不再补发
    if (coveredBy(runs, pending?.at ?? null)) {
      await saveSeen(env.STATE, found, seen);
      await env.STATE.delete(PENDING_KEY);
      return;
    }

    await dispatchBuild(env, token);
    // 触发成功后才记账；失败时异常抛出，待确认指纹保留，下一分钟自动重试
    await saveSeen(env.STATE, found, seen);
    await env.STATE.delete(PENDING_KEY);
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
 * 指纹内字段变化才有派发权：release 增删或编辑（updatedAt）、附件增删改、
 * tag 提交、仓库归档/私有/fork/改名；非 v release 只有挤进窗口、
 * 把 v 版本挤出去时才会间接改变指纹。
 * 窗口外的版本、新出现的仓库、查不到的仓库，以及 readme、统计、镜像等
 * 都不在指纹里，只能在别的构建里顺带发现。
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

async function loadPending(kv: KVNamespace): Promise<Pending | null> {
  const raw = await kv.get(PENDING_KEY);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<Pending> & Seen;
    // 旧值只存了指纹，没有时间：当作不知道什么时候看到的，退回按派发处理
    if (parsed && typeof parsed === "object" && parsed.seen) {
      return { at: typeof parsed.at === "string" ? parsed.at : null, seen: parsed.seen };
    }
    return { at: null, seen: parsed as Seen };
  } catch {
    return null;
  }
}

async function savePending(kv: KVNamespace, found: Seen): Promise<void> {
  await kv.put(PENDING_KEY, JSON.stringify({ at: new Date().toISOString(), seen: found } satisfies Pending));
}

/** 有没有一次成功的构建在观察到变化之后才开跑：那一次已经抓到这批 release */
function coveredBy(runs: WorkflowRun[], since: string | null): boolean {
  if (!since) return false;
  const observed = Date.parse(since);
  if (Number.isNaN(observed)) return false;
  return runs.some((run) => {
    if (run.conclusion !== "success" || !run.run_started_at) return false;
    const started = Date.parse(run.run_started_at);
    return !Number.isNaN(started) && started >= observed;
  });
}

/** 两份指纹是否完全一致：仓库集合相同，每个仓库的指纹也相同 */
function sameFingerprints(a: Seen, b: Seen | null): boolean {
  if (!b) return false;
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every((repo) => Object.prototype.hasOwnProperty.call(b, repo) && b[repo] === a[repo]);
}

/** 仓库改名后 GitHub 会对旧名字回 301，指向 /repositories/<id>；这里要手动跟，不能让 fetch 自己跟 */
const REDIRECT_CODES = [301, 307, 308];

/** 运行列表里用到的字段 */
interface WorkflowRun {
  status?: string;
  conclusion?: string | null;
  run_started_at?: string | null;
}

/** 排队、请求中、等待中、进行中：这些运行都会抓到同一批 release，不必再派发 */
const ACTIVE_RUN_STATUSES = new Set(["queued", "requested", "waiting", "pending", "in_progress"]);

/** 该工作流最近的几次运行，用来判断有没有构建正在跑、有没有已经覆盖这次变化 */
async function listRuns(env: Env, token: string): Promise<WorkflowRun[]> {
  const url = `${API}/repos/${env.DATA_REPO}/actions/workflows/${env.WORKFLOW}/runs?per_page=5`;
  let res = await getJson(url, token);
  if (REDIRECT_CODES.includes(res.status)) res = await getJson(redirectTarget(res), token);
  if (!res.ok) throw new Error(`查询构建状态失败：HTTP ${res.status} ${await res.text()}`);
  const data = (await res.json()) as { workflow_runs?: WorkflowRun[] };
  return data.workflow_runs ?? [];
}

function getJson(url: string, token: string): Promise<Response> {
  return fetch(url, {
    redirect: "manual",
    headers: {
      authorization: `bearer ${token}`,
      accept: "application/vnd.github+json",
      "user-agent": "release-watcher-plugin-data",
      "x-github-api-version": "2022-11-28"
    }
  });
}

async function dispatchBuild(env: Env, token: string): Promise<void> {
  const body = JSON.stringify({ ref: env.REF });
  const target = `${API}/repos/${env.DATA_REPO}/actions/workflows/${env.WORKFLOW}/dispatches`;

  let res = await postDispatch(target, token, body);
  if (REDIRECT_CODES.includes(res.status)) res = await postDispatch(redirectTarget(res), token, body);
  if (res.status !== 204) throw new Error(`触发构建失败：HTTP ${res.status} ${await res.text()}`);
}

/** 自己发 POST：fetch 自动跟随 301 时会退化成 GET，dispatch 会静默变成 404 */
function postDispatch(url: string, token: string, body: string): Promise<Response> {
  return fetch(url, {
    method: "POST",
    redirect: "manual",
    headers: {
      authorization: `bearer ${token}`,
      accept: "application/vnd.github+json",
      "content-type": "application/json",
      "user-agent": "release-watcher-plugin-data",
      "x-github-api-version": "2022-11-28"
    },
    body
  });
}

/** 重定向目标只认 GitHub API 自己，避免令牌被带到别的主机 */
function redirectTarget(res: Response): string {
  const location = res.headers.get("location");
  if (!location) throw new Error(`触发构建失败：HTTP ${res.status} 未给出跳转地址`);
  const target = new URL(location, API);
  if (target.origin !== new URL(API).origin) {
    throw new Error(`触发构建失败：跳转到了非预期主机 ${target.origin}`);
  }
  return target.toString();
}

/** 用 App 私钥签一个短时 JWT，再换安装令牌；令牌一小时有效，派发前换一次 */
async function installationToken(env: Env): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const claims = base64url(JSON.stringify({ iat: now - 60, exp: now + 540, iss: env.GITHUB_APP_ID }));
  const unsigned = `${base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${claims}`;
  const key = await crypto.subtle.importKey(
    "pkcs8",
    privateKeyDer(env.GITHUB_APP_PRIVATE_KEY),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(unsigned));

  const res = await fetch(`${API}/app/installations/${env.GITHUB_APP_INSTALLATION_ID}/access_tokens`, {
    method: "POST",
    headers: {
      authorization: `bearer ${unsigned}.${base64url(signature)}`,
      accept: "application/vnd.github+json",
      "user-agent": "release-watcher-plugin-data",
      "x-github-api-version": "2022-11-28"
    }
  });
  if (res.status !== 201) throw new Error(`换取安装令牌失败：HTTP ${res.status} ${await res.text()}`);
  return ((await res.json()) as { token: string }).token;
}

/** GitHub 下载的私钥是 PKCS#1，WebCrypto 只认 PKCS#8：导入前补上算法标识 */
function privateKeyDer(pem: string): Uint8Array {
  const bytes = pemToBytes(pem);
  return /BEGIN RSA PRIVATE KEY/.test(pem) ? pkcs1ToPkcs8(bytes) : bytes;
}

function pkcs1ToPkcs8(pkcs1: Uint8Array): Uint8Array {
  const version = new Uint8Array([0x02, 0x01, 0x00]);
  const rsaAlgorithm = new Uint8Array([0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00]);
  return derWrap(0x30, concat(version, rsaAlgorithm, derWrap(0x04, pkcs1)));
}

function derWrap(tag: number, content: Uint8Array): Uint8Array {
  const head = content.length < 0x80
    ? [tag, content.length]
    : content.length < 0x100
      ? [tag, 0x81, content.length]
      : [tag, 0x82, content.length >> 8, content.length & 0xff];
  const out = new Uint8Array(head.length + content.length);
  out.set(head);
  out.set(content, head.length);
  return out;
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function pemToBytes(pem: string): Uint8Array {
  const binary = atob(pem.replace(/-----(BEGIN|END) (RSA )?PRIVATE KEY-----/g, "").replace(/\s+/g, ""));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function base64url(value: string | ArrayBuffer): string {
  const bytes = typeof value === "string" ? new TextEncoder().encode(value) : new Uint8Array(value);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
