/** GitHub REST / GraphQL 客户端与 issue、标签写操作：token、错误类型、数据类型、标签表。 */

import { requestTimeout } from "./runtime";

// ---- 客户端 ----

// 坐标由 Actions 注入，本地与测试时可以指到别的地址
const API = (process.env.GITHUB_API_URL ?? "https://api.github.com").replace(/\/+$/, "");
const GRAPHQL = (process.env.GITHUB_GRAPHQL_URL ?? `${API}/graphql`).replace(/\/+$/, "");
const USER_AGENT = "plugin-market";

function token(): string | undefined {
  return process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN;
}

export class GitHubError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
  }
}

interface RequestOptions {
  method?: string;
  body?: unknown;
  accept?: string;
}

async function request(path: string, options: RequestOptions = {}): Promise<Response> {
  const method = options.method ?? "GET";
  const bearer = token();
  const response = await fetch(path.startsWith("https://") ? path : `${API}${path}`, {
    method,
    headers: {
      Accept: options.accept ?? "application/vnd.github+json",
      "User-Agent": USER_AGENT,
      "X-GitHub-Api-Version": "2022-11-28",
      ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
      ...(options.body !== undefined ? { "Content-Type": "application/json" } : {})
    },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    signal: requestTimeout()
  });
  if (!response.ok) {
    const text = (await response.text()).slice(0, 300);
    throw new GitHubError(response.status, `${method} ${path} -> ${response.status} ${text}`);
  }
  return response;
}

export async function github<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const response = await request(path, options);
  if (response.status === 204) return undefined as T;
  const text = await response.text();
  return (text ? JSON.parse(text) : undefined) as T;
}

export async function githubText(path: string, accept: string): Promise<string> {
  return (await request(path, { accept })).text();
}

/** GraphQL 的错误分两种：部分字段取不到仍带 data，整条失败时 data 为 null */
interface GraphQlResult<T> {
  data: T | null;
  errors: string[];
}

export async function graphql<T>(query: string, variables: Record<string, string>): Promise<GraphQlResult<T>> {
  const bearer = token();
  const response = await fetch(GRAPHQL, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "User-Agent": USER_AGENT,
      ...(bearer ? { Authorization: `Bearer ${bearer}` } : {})
    },
    body: JSON.stringify({ query, variables }),
    signal: requestTimeout()
  });
  const text = await response.text();
  if (!response.ok) {
    throw new GitHubError(response.status, `POST graphql -> ${response.status} ${text.slice(0, 300)}`);
  }
  const payload = JSON.parse(text) as { data?: T | null; errors?: { message: string }[] };
  return { data: payload.data ?? null, errors: (payload.errors ?? []).map((error) => error.message) };
}

export async function orNull<T>(promise: Promise<T>): Promise<T | null> {
  try {
    return await promise;
  } catch (error) {
    if (error instanceof GitHubError && error.status === 404) return null;
    throw error;
  }
}

interface GhOwner {
  login: string;
  type: "User" | "Organization";
  html_url: string;
}

export interface GhRepo {
  id: number;
  full_name: string;
  html_url: string;
  private: boolean;
  archived: boolean;
  fork: boolean;
  default_branch: string;
  stargazers_count: number;
  owner: GhOwner;
}

/**
 * 构建侧真正会用到的仓库字段。
 *
 * 取数是 GraphQL，拿不到 default_branch 和 owner.type，所以这里根本不声明它们：
 * 以后谁要在构建链路里读，编译期就会报错，而不是拿到空串或恒为 "User" 的假值。
 */
export interface RepoSummary {
  id: number;
  full_name: string;
  html_url: string;
  private: boolean;
  archived: boolean;
  fork: boolean;
  stargazers_count: number;
  owner: { login: string; html_url: string };
}

export interface GhAsset {
  /** REST 返回的数字 id；走 GraphQL 取数时没有这个字段 */
  id?: number;
  /** GraphQL 的 node id（`RA_...`）。两种口径不通用，统一用 assetKey() 当身份 */
  nodeId?: string;
  name: string;
  size: number;
  state: string;
  download_count: number;
  browser_download_url: string;
  digest?: string | null;
}

/**
 * 附件的身份：REST 与 GraphQL 给的不是同一个东西，只有它两边都认。
 * 只用来判断「还是不是当初那一个附件」，不出现在索引里。
 */
export function assetKey(asset: GhAsset): string {
  return asset.nodeId ?? (asset.id === undefined ? "" : String(asset.id));
}

export interface GhRelease {
  id: number;
  tag_name: string;
  draft: boolean;
  prerelease: boolean;
  immutable?: boolean;
  created_at: string;
  published_at: string | null;
  body_html?: string;
  assets: GhAsset[];
  /** tag 指向的提交：批量取数时一起拿回来，新版本收录就不用再单独查一次 */
  commit?: string;
}

/**
 * 附件内容哈希：GitHub 直接给 sha256，不用下载就能比对。
 * 老附件没有这个字段，返回 null 表示比不了。
 */
export function assetDigest(asset: GhAsset): string | null {
  const digest = asset.digest ?? "";
  return /^sha256:[0-9a-f]{64}$/i.test(digest) ? digest.slice(7).toLowerCase() : null;
}

/**
 * 这个版本的安装包现在还挂不挂在 releases 页上。
 * 列表里没有的不等于删了（一次只给 50 条），单独问一次这个 tag，404 才是真删了。
 */
export async function releaseAssetStillThere(
  repo: string,
  releases: GhRelease[],
  assetName: string,
  tag: string
): Promise<boolean> {
  const release =
    releases.find((item) => item.tag_name === tag) ??
    (await orNull(github<GhRelease>(`/repos/${repo}/releases/tags/${tag}`)));
  if (!release) return false;
  return release.assets.some((item) => item.name === assetName && item.state === "uploaded");
}

/** 校验流程用它看最新一版 release，构建流程走批量取数，不走这里 */
export async function listReleases(fullName: string): Promise<GhRelease[]> {
  const releases = await github<GhRelease[]>(`/repos/${fullName}/releases?per_page=50`, {
    accept: "application/vnd.github.html+json"
  });
  return releases.filter((release) => !release.draft && release.tag_name.startsWith("v"));
}

export async function downloadBytes(url: string, maxBytes: number): Promise<Buffer> {
  // 不套统一的请求超时：安装包大、链路慢是常态，尺寸上限已经挡住过大的响应
  const response = await fetch(url, { headers: { "User-Agent": USER_AGENT }, redirect: "follow" });
  if (!response.ok) throw new Error(`download ${url} -> ${response.status}`);
  const declared = Number(response.headers.get("content-length") ?? 0);
  if (declared > maxBytes) throw new Error(`asset is ${declared} bytes, limit ${maxBytes}`);
  const data = Buffer.from(await response.arrayBuffer());
  if (data.length > maxBytes) throw new Error(`asset is ${data.length} bytes, limit ${maxBytes}`);
  return data;
}

// ---- 标签与 issue 写操作 ----

/**
 * 本次 Actions 运行的日志地址。
 * issue 和评论都只在工作流里发，所以开 issue、发评论这两个出口统一补上链接，
 * 谁调都漏不掉；不在工作流里跑时没有这些变量，就不带。
 */
function runLogUrl(): string {
  const repo = (process.env.GITHUB_REPOSITORY ?? "").trim();
  const runId = (process.env.GITHUB_RUN_ID ?? "").trim();
  if (!repo || !runId) return "";
  const server = (process.env.GITHUB_SERVER_URL ?? "https://github.com").replace(/\/+$/, "");
  // 重跑过就是同一个 run 下的第 N 次尝试，不带上会打开第一次的日志
  const attempt = (process.env.GITHUB_RUN_ATTEMPT ?? "").trim();
  const base = `${server}/${repo}/actions/runs/${runId}`;
  return attempt && attempt !== "1" ? `${base}/attempts/${attempt}` : base;
}

const RUN_LOG_URL = runLogUrl();
const RUN_WORKFLOW = (process.env.GITHUB_WORKFLOW ?? "").trim();

/**
 * 指向运行页的链接片段：标题只作定位，summary 才是可点的那段
 * （运行页默认停在 Summary 页签）。
 * 标题就是工作流自己的名字，运行记录里带着，不拼调用方的 job 名——
 * 那个名字在别的仓里，我们看不到，也不该跟着它跑。
 */
export function runLink(workflowName: string, url: string): string {
  return workflowName ? `${workflowName} [summary](${url})` : `[summary](${url})`;
}

/** 正文末尾附上这一轮运行的 summary，读的人不用再去 Actions 里翻 */
export function withRunLog(body: string): string {
  if (!RUN_LOG_URL) return body;
  return `${body}\n\n${runLink(RUN_WORKFLOW, RUN_LOG_URL)}`;
}

/** GitHub 正文上限，留一段余量给平台计数差异 */
const BODY_LIMIT = 65536;
const BODY_HEADROOM = 512;

/** 固定段落占掉多少后，扫描明细还能用多少字符；run log 链接也算正文 */
export function scanBudget(fixedLength: number): number {
  return Math.max(0, BODY_LIMIT - BODY_HEADROOM - fixedLength - withRunLog("").length);
}

/**
 * 仓库用到的标签，一处定义。
 * 提交机器人靠它建标签、打标签，构建流程开自动 issue 时也用它，
 * 免得同一个标签两边各写一份，改了一处忘了另一处。
 */
export const LABELS: Record<string, { color: string; description: string }> = {
  submission: { color: "1d76db", description: "插件收录申请" },
  pending: { color: "fbca04", description: "校验通过，等待维护者审核 PR" },
  approved: { color: "0e8a16", description: "已收录" },
  rejected: { color: "d93f0b", description: "校验未通过或审核拒绝" },
  "needs-review": { color: "c5def5", description: "需要维护者人工确认后才会处理" },
  spam: { color: "000000", description: "格式不符的 Issue" },
  transfer: { color: "5319e7", description: "插件转移申请" },
  report: { color: "b60205", description: "插件举报" },
  appeal: { color: "bfd4f2", description: "申诉" },
  stale: { color: "cccccc", description: "插件仓库长期无法访问" },
  revoked: { color: "e99695", description: "已收录版本的安装包与市场记录不一致" }
};

/** 已存在的标签 GitHub 返回 422，当成功处理 */
async function ensureLabel(repo: string, name: string): Promise<void> {
  try {
    await github(`/repos/${repo}/labels`, { method: "POST", body: { name, ...LABELS[name] } });
  } catch (error) {
    if (!(error instanceof GitHubError && error.status === 422)) throw error;
  }
}

/** 开 issue 前先把要用的标签备好，不然带上不存在的标签会被拒 */
export async function ensureLabels(repo: string, names: string[]): Promise<void> {
  for (const name of names) await ensureLabel(repo, name);
}

interface IssueDraft {
  title: string;
  body: string;
  /** 顺带打上的标签 不存在会先建出来 */
  labels?: string[];
}

/** 开一条新 issue 返回编号 */
export async function openIssue(repo: string, draft: IssueDraft): Promise<number> {
  if (draft.labels?.length) await ensureLabels(repo, draft.labels);
  const issue = await github<{ number: number }>(`/repos/${repo}/issues`, {
    method: "POST",
    body: { ...draft, body: withRunLog(draft.body) }
  });
  return issue.number;
}

/** 往已有 issue 补一条评论 失败就抛出 */
export async function commentIssue(repo: string, issue: number, body: string): Promise<void> {
  await github(`/repos/${repo}/issues/${issue}/comments`, { method: "POST", body: { body: withRunLog(body) } });
}

/**
 * 往一条可能已经不存在的 issue 补评论。
 * 返回 false 只代表这条 issue 被删了 —— 关掉的照样能评论，关闭不等于问题解决。
 */
export async function tryCommentIssue(repo: string, issue: number, body: string): Promise<boolean> {
  return (await orNull(commentIssue(repo, issue, body))) !== null;
}

/** 关闭 issue 带 reason 时 GitHub 会记下关闭原因 */
export async function closeIssue(repo: string, issue: number, reason?: "completed" | "not_planned"): Promise<void> {
  await github(`/repos/${repo}/issues/${issue}`, {
    method: "PATCH",
    body: reason ? { state: "closed", state_reason: reason } : { state: "closed" }
  });
}
