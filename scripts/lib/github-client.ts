/** GitHub REST 请求与仓库、release、附件取数：鉴权、错误类型、数据类型。GraphQL 在 github-graphql.ts，issue 写操作在 github-issues.ts。 */

import { requestTimeout } from "./runtime";

// ---- 客户端 ----

// 坐标由 Actions 注入，本地与测试时可以指到别的地址
export const API = (process.env.GITHUB_API_URL ?? "https://api.github.com").replace(/\/+$/, "");
export const USER_AGENT = "plugin-market";

export function token(): string | undefined {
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
  /** 发布标题：不进站点索引，但改动会让探测器触发构建 */
  name?: string | null;
  /** release 最后编辑时间：标题等索引外字段的改动只能从这里看出来 */
  updated_at?: string;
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
