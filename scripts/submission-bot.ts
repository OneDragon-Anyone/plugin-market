/**
 * 收录机器人入口：处理 issue 事件、校验提交、开 PR，并在命令触发时发起构建。
 * 运行契约、校验规则与事件分发都在这一个文件里。
 */

import { github, orNull, type GhRepo, GitHubError } from "./lib/github-client";
import { graphql } from "./lib/github-graphql";
import {
  LABELS,
  closeIssue as closeIssueRequest,
  commentIssue,
  ensureLabels as ensureRepoLabels,
  scanBudget,
  withRunLog
} from "./lib/github-issues";
import { dispatchBuild, mergedBuildLink } from "./lib/build-run";
import { formatSize } from "./lib/format";
import { readPolicy, formatEntry } from "./lib/market";
import { pluginsDir } from "./lib/paths";
import { errorMessage, run, withTempDir } from "./lib/runtime";
import { StepSummary } from "./lib/summary";
import { checkLatestRelease } from "./lib/validator";
import { loadClientPackages } from "./scan/client_packages";
import { describeScan, findingLines, scanZip, type ScanCheck, type ScanReport } from "./scan/client";
import {
  ID_PATTERN,
  SUBMISSION_HEADINGS,
  NO_RESPONSE,
  normalizeTags,
  tagProblem,
  type MarketPolicy,
  type MarketSourceEntry
} from "@/lib/types";
import { resolveClient } from "@/lib/config";
import { existsSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";

// ---- 入口：事件分发 ----

const MAINTAINER_ASSOCIATIONS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);
// 市场管理端的机器人代维护者发命令，GitHub 只把它算作 CONTRIBUTOR，光看关联等级会被当外部用户挡掉，按登录名单独放行
const TRUSTED_BOT_LOGINS = new Set(["od-plugins-admin[bot]"]);
// 收尾由 PR 关闭触发，pull_request 与 pull_request_target 都认。
// 前者是默认选择（2026-12-02 起公开仓默认禁止 pull_request_target 启动工作流），
// 后者留给另配了 Actions 策略放行的数据仓。市场被多个数据仓调用，两种都得支持。
const CLOSED_PR_EVENTS = new Set(["pull_request", "pull_request_target"]);
const PREFIX = /^\s*\[(submission|transfer|report|appeal)\]/i;

async function overRateLimit(ctx: BotContext, login: string, policy: MarketPolicy): Promise<boolean> {
  const since = new Date(Date.now() - policy.rateLimit.windowHours * 3_600_000).toISOString().slice(0, 19);
  const query = `repo:${ctx.marketRepo} is:issue author:${login} "[submission]" in:title created:>=${since}`;
  const result = await github<{ total_count: number }>(`/search/issues?q=${encodeURIComponent(query)}`);
  return result.total_count > policy.rateLimit.maxOpenSubmissionsPerUser;
}

async function handleSubmission(
  ctx: BotContext,
  issue: Issue,
  policy: MarketPolicy,
  trigger: SubmissionTrigger,
  byMaintainer: boolean
): Promise<void> {
  const labels = new Set(issue.labels.map((label) => label.name));
  if (labels.has("approved") || labels.has("spam")) return;
  if (trigger === "edited" && labels.has("pending")) return;
  if (labels.has("needs-review") && !byMaintainer) {
    if (trigger === "recheck") {
      await ctx.comment(issue.number, "该提交需要维护者确认，维护者回复 `/recheck` 后会继续处理。");
    }
    return;
  }

  await ctx.addLabels(issue.number, ["submission"]);
  if (policy.bannedUsers.includes(issue.user.login)) {
    await ctx.addLabels(issue.number, ["rejected"]);
    await ctx.comment(issue.number, "该账号已被禁止提交插件。如有异议请提交 `[appeal]` Issue。");
    await ctx.closeIssue(issue.number, "not_planned");
    return;
  }
  if (trigger === "opened" && (await overRateLimit(ctx, issue.user.login, policy))) {
    await ctx.addLabels(issue.number, ["needs-review"]);
    await ctx.comment(
      issue.number,
      `${policy.rateLimit.windowHours} 小时内提交超过 ${policy.rateLimit.maxOpenSubmissionsPerUser} 次，已转为人工处理。维护者确认后会回复 \`/recheck\`。`
    );
    return;
  }

  await withTempDir("submission-", async (workDir) => {
    const check = await checkSubmission(issue, policy, workDir);
    await writeStepSummary(issue, check);
    if (check.errors.length > 0 || !check.entry || !check.preview) {
      await ctx.removeLabels(issue.number, ["pending"]);
      await ctx.addLabels(issue.number, ["rejected"]);
      await ctx.comment(
        issue.number,
        [
          verdictLine(check, false),
          "",
          ...check.errors.map((error) => `- ${error}`),
          "",
          recheckAdvice(policy)
        ].join("\n")
      );
      // 已经开出去的 PR 还挂着上一次的结果，转成草稿，别被当成本次结论合并
      await draftStalePullRequest(ctx, issue, check);
      return;
    }
    await ctx.removeLabels(issue.number, ["rejected", "needs-review"]);
    await openPullRequest(ctx, issue, { ...check, entry: check.entry, preview: check.preview }, policy);
  });
}

async function handleIssue(
  ctx: BotContext,
  issue: Issue,
  trigger: IssueTrigger,
  byMaintainer: boolean
): Promise<void> {
  if (issue.pull_request || issue.user.type === "Bot") return;
  const match = PREFIX.exec(issue.title);
  if (!match) {
    if (trigger !== "opened") return;
    await ctx.addLabels(issue.number, ["spam"]);
    await ctx.comment(
      issue.number,
      `标题缺少 \`[submission]\` / \`[transfer]\` / \`[report]\` / \`[appeal]\` 前缀，已自动关闭。请通过${ctx.siteUrl ? `[插件仓库网站](${ctx.siteUrl}) 或` : ""} Issue 模板重新提交。`
    );
    await ctx.closeIssue(issue.number, "not_planned");
    await github(`/repos/${ctx.marketRepo}/issues/${issue.number}/lock`, {
      method: "PUT",
      body: { lock_reason: "spam" }
    });
    return;
  }

  const kind = match[1].toLowerCase();
  if (kind !== "submission") {
    if (trigger === "opened") {
      await ctx.addLabels(issue.number, [kind]);
      await ctx.comment(issue.number, "已收到，维护者会尽快处理。");
    }
    return;
  }
  const policy = await readPolicy();
  await handleSubmission(ctx, issue, policy, trigger === "reopened" ? "recheck" : trigger, byMaintainer);
}

async function handleClosedPullRequest(ctx: BotContext, pr: PullRequest): Promise<void> {
  if (pr.head.repo?.full_name !== ctx.marketRepo || !pr.head.ref.startsWith("submission/")) return;
  // 关闭事件可能比状态慢：维护者关掉又马上打开了，就不能再按旧结论改标签、删分支
  const current = await orNull(github<{ state: string }>(`/repos/${ctx.marketRepo}/pulls/${pr.number}`));
  if (current?.state === "open") return;
  const issue = linkedIssue(pr);
  if (issue !== null) {
    await ctx.removeLabels(issue, ["pending"]);
    if (pr.merged) {
      await ctx.addLabels(issue, ["approved"]);
      // 合并顺带推开的那次构建也要给到，和 /sync 一样两个链接都在
      const build = await mergedBuildLink(ctx.marketRepo, ctx.baseBranch, pr);
      await ctx.comment(
        issue,
        `PR #${pr.number} 已合并，插件已收录${build ? `：${build}` : ""}。站点与 API 会在几分钟后更新，之后发布新 Release 会自动同步。`
      );
      await ctx.closeIssue(issue, "completed");
    } else {
      await ctx.addLabels(issue, ["rejected"]);
      await ctx.comment(
        issue,
        `PR #${pr.number} 被关闭且未合并，原因请查看 PR 中维护者的说明。如有异议请提交 \`[appeal]\` Issue。`
      );
      await ctx.closeIssue(issue, "not_planned");
    }
  }
  // 分支删不掉不影响结论，403 / 404 都当无事发生
  await github(`/repos/${ctx.marketRepo}/git/refs/heads/${pr.head.ref}`, { method: "DELETE" }).catch(() => null);
}

/** `/sync`：派发一次立即构建，把这次运行的链接回到 issue */
async function handleSync(ctx: BotContext, issue: Issue): Promise<void> {
  const link = await dispatchBuild(ctx.marketRepo, ctx.baseBranch);
  await ctx.comment(issue.number, `已触发立即构建${link ? `：${link}` : ""}。站点与 API 会在几分钟后更新。`);
}

async function main(): Promise<void> {
  const ctx = new BotContext();
  if (!ctx.marketRepo) throw new Error("GITHUB_REPOSITORY is required");
  const eventName = process.env.GITHUB_EVENT_NAME;
  const event = JSON.parse(await readFile(process.env.GITHUB_EVENT_PATH ?? "", "utf-8"));

  if (eventName === "issues" && ["opened", "edited", "reopened"].includes(event.action)) {
    await handleIssue(ctx, event.issue as Issue, event.action, false);
  } else if (eventName === "issue_comment" && event.action === "created") {
    const issue = event.issue as Issue;
    const body = String(event.comment.body ?? "").trim();
    const byMaintainer =
      MAINTAINER_ASSOCIATIONS.has(event.comment.author_association) ||
      TRUSTED_BOT_LOGINS.has(event.comment.user.login);
    const byAuthor = event.comment.user.login === issue.user.login;
    if (body === "/recheck" && issue.state === "open" && (byMaintainer || byAuthor)) {
      await handleIssue(ctx, issue, "recheck", byMaintainer);
    } else if (body === "/sync" && (byMaintainer || byAuthor)) {
      await handleSync(ctx, issue);
    }
  } else if (CLOSED_PR_EVENTS.has(eventName ?? "") && event.action === "closed") {
    await handleClosedPullRequest(ctx, event.pull_request as PullRequest);
  }
}

// ---- 运行契约与事件类型 ----

/** 机器人这一轮的环境与 GitHub 写操作，仓库坐标只在这里绑一次 */
class BotContext {
  readonly marketRepo = (process.env.GITHUB_REPOSITORY ?? "").trim();
  readonly baseBranch = process.env.MARKET_BASE_BRANCH ?? "master";
  readonly siteUrl = process.env.MARKET_SITE_URL ?? "";
  private labelsReady = false;

  private async ensureLabels(): Promise<void> {
    if (this.labelsReady) return;
    await ensureRepoLabels(this.marketRepo, Object.keys(LABELS));
    this.labelsReady = true;
  }

  async addLabels(issue: number, labels: string[]): Promise<void> {
    await this.ensureLabels();
    await github(`/repos/${this.marketRepo}/issues/${issue}/labels`, { method: "POST", body: { labels } });
  }

  async removeLabels(issue: number, labels: string[]): Promise<void> {
    for (const label of labels) {
      await orNull(
        github(`/repos/${this.marketRepo}/issues/${issue}/labels/${encodeURIComponent(label)}`, { method: "DELETE" })
      );
    }
  }

  comment(issue: number, body: string): Promise<void> {
    return commentIssue(this.marketRepo, issue, body);
  }

  closeIssue(issue: number, reason: "completed" | "not_planned"): Promise<void> {
    return closeIssueRequest(this.marketRepo, issue, reason);
  }
}

interface Issue {
  number: number;
  title: string;
  body: string | null;
  state: string;
  user: { login: string; type: string };
  labels: { name: string }[];
  pull_request?: unknown;
}

interface PullRequest {
  number: number;
  /** GraphQL 的 node id，切草稿只有 GraphQL 能做 */
  node_id: string;
  merged: boolean;
  /** 草稿状态的 PR 不显示合并按钮 */
  draft?: boolean;
  body: string | null;
  /** 合并后在 base 分支上产生的那次提交，rebase 合并可能没有 */
  merge_commit_sha?: string | null;
  /** 合并时刻，用来兜住没有合并提交的情况 */
  merged_at?: string | null;
  /** sha 是分支当前的提交，内容没变化时靠它补挂校验状态 */
  head: { ref: string; sha: string; repo: { full_name: string } | null };
}

type IssueTrigger = "opened" | "edited" | "reopened" | "recheck";
type SubmissionTrigger = "opened" | "edited" | "recheck";

// ---- 提交校验与开 PR ----

interface SubmissionCheck {
  errors: string[];
  notes: string[];
  entry?: MarketSourceEntry;
  /** 已经解出来的插件 ID：失败时也带上，用来找这条提交名下的 PR */
  id?: string;
  preview?: string;
  /** 收录前那次安全扫描的结论；没跑起来是 null，跟着 notes 一起交给维护者 */
  scan?: ScanReport | null;
  /** 本轮读到的插件 Release；读不到时为空，评论和 summary 就不标版本 */
  version?: { tag: string; sha256?: string };
}

/** 评论与 summary 共用的版本标签，用来区分多次重跑各自扫的是哪个包 */
function versionLabel(check: SubmissionCheck): string {
  if (!check.version) return "";
  const { tag, sha256 } = check.version;
  return `校验版本 \`${tag}\`${sha256 ? `（附件 sha256 \`${sha256.slice(0, 8)}\`）` : ""}`;
}

/** 评论抬头：版本标签接校验结论，读不到版本时只留结论 */
function verdictLine(check: SubmissionCheck, passed: boolean): string {
  const verdict = passed ? "自动校验已通过：" : "自动校验未通过：";
  const label = versionLabel(check);
  return label ? `${label}，${verdict}` : verdict;
}

/** 校验后的操作引导：通过和未通过共用，措辞对两种结果都成立 */
function recheckAdvice(policy: MarketPolicy): string {
  const template = policy.templateRepository
    ? `插件模板和发布说明见 https://github.com/${policy.templateRepository} 。`
    : "";
  return `后续在本 Issue 回复 \`/recheck\` 可重新校验最新的插件包。${template}`;
}

type ReadyCheck = Required<Pick<SubmissionCheck, "entry" | "preview">> & SubmissionCheck;

/** 仓库地址不绑标题：全文找第一条 GitHub 链接，手写正文里没有 `### 仓库地址` 也能认 */
function parseRepoUrl(body: string): { owner: string; name: string } | null {
  const match = /https?:\/\/github\.com\/([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?(?=[/#?\s)>\]]|$)/.exec(body);
  return match ? { owner: match[1], name: match[2] } : null;
}

/** 正文里标签那一节：`tags:` 行与 `### 标签` / `### Tags` 标题都认，标题字面与站点共用 */
const TAGS_SECTION = new RegExp(
  `(?:^|\\n)[^\\S\\n]*(?:tags[^\\S\\n]*[:：]|###\\s*(?:${SUBMISSION_HEADINGS.tags}|Tags)\\s*\\n+[^\\S\\n]*)([^\\n]*)`,
  "i"
);

function parseTags(body: string): string[] {
  const match = TAGS_SECTION.exec(body);
  if (!match) return [];
  // 标题下留空时前面的 \n+ 会连空行一起吃掉，把下一节的标题读成标签内容，这里按没填处理
  const value = match[1].trim();
  if (!value || value === NO_RESPONSE || value.startsWith("#")) return [];
  return normalizeTags(value);
}

function jsonEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keysA = Object.keys(left);
  const keysB = Object.keys(right);
  return keysA.length === keysB.length && keysA.every((key) => jsonEqual(left[key], right[key]));
}

/** contents API 回的是 base64，解出来就是文件原文 */
function decodeContent(file: { content: string }): unknown {
  return JSON.parse(Buffer.from(file.content, "base64").toString("utf-8"));
}

async function readManifestFile(fullName: string, path: string, ref: string): Promise<Record<string, unknown>> {
  const file = await github<{ content: string }>(
    `/repos/${fullName}/contents/${path}?ref=${encodeURIComponent(ref)}`
  );
  return decodeContent(file) as Record<string, unknown>;
}

async function findPackageManifest(
  repo: GhRepo,
  errors: string[],
  notes: string[]
): Promise<Record<string, unknown> | null> {
  const root = await github<{ name: string; type: string }[]>(
    `/repos/${repo.full_name}/contents/?ref=${encodeURIComponent(repo.default_branch)}`
  );
  for (const prefix of ["README", "LICENSE"]) {
    if (!root.some((item) => item.type === "file" && item.name.toUpperCase().startsWith(prefix))) {
      errors.push(`仓库根目录缺少 ${prefix}。`);
    }
  }

  const hasRootManifest = root.some((item) => item.type === "file" && item.name === "plugin.json");
  const manifests: { dir: string; data: Record<string, unknown> }[] = [];
  for (const dir of root.filter((item) => item.type === "dir" && !item.name.startsWith("."))) {
    const file = await orNull(
      github<{ content: string }>(
        `/repos/${repo.full_name}/contents/${encodeURIComponent(dir.name)}/plugin.json?ref=${encodeURIComponent(repo.default_branch)}`
      )
    );
    if (!file) continue;
    try {
      manifests.push({ dir: dir.name, data: decodeContent(file) as Record<string, unknown> });
    } catch {
      errors.push(`\`${dir.name}/plugin.json\` 不是合法 JSON。`);
    }
  }
  if (manifests.length !== 1) {
    errors.push(`仓库根目录下应恰好有一个子目录包含 \`plugin.json\`，实际找到 ${manifests.length} 个。`);
    return null;
  }

  // 旧模板会在根目录留一份同步的 plugin.json：与包内一致时容忍（提示删除），不一致才失败
  if (hasRootManifest) {
    try {
      const rootManifest = await readManifestFile(repo.full_name, "plugin.json", repo.default_branch);
      if (jsonEqual(rootManifest, manifests[0].data)) {
        notes.push("仓库根目录的 `plugin.json` 是旧模板的同步副本，与包内一致；建议删除，不会被读取。");
      } else {
        errors.push("仓库根目录的 `plugin.json` 与插件包内的不一致，请删除根目录副本（参见模板 README）。");
      }
    } catch {
      errors.push("仓库根目录的 `plugin.json` 不是合法 JSON，请删除根目录副本。");
    }
  }
  return manifests[0].data;
}

/**
 * 收录前对安装包做一次完整扫描，各类规则都跑。
 * 客户端包清单取不到就只跳过依赖这一类——那时候所有自带包都会被当成第三方，
 * 报出来全是噪音；静态扫描和恶意特征扫描照查，不依赖那份清单。
 */
async function scanSubmission(
  workDir: string,
  zipPath: string,
  notes: string[],
  policy: MarketPolicy
): Promise<ScanReport | null> {
  const client = resolveClient(policy.client);
  const scanned = client ? await loadClientPackages(client, workDir, () => {}) : { modules: [], fromLock: false };
  const checks: ScanCheck[] = ["static", "package", "malware"];
  if (scanned.fromLock) checks.unshift("dependency");
  else if (!client) notes.push("数据仓没给客户端配依赖锁文件，这次没查第三方依赖，其余检查照做了。");
  else notes.push("客户端自带包清单没取到，这次没查第三方依赖，其余检查照做了。");
  const knownPlugins = (await readdir(pluginsDir).catch(() => [] as string[]))
    .filter((file) => file.endsWith(".json"))
    .map((file) => file.slice(0, -".json".length));
  try {
    return await scanZip(zipPath, { checks, clientPackages: scanned.modules, knownPlugins });
  } catch (error) {
    notes.push(`安全扫描没跑起来（${errorMessage(error).slice(0, 160)}），合并前请自己看一下源码。`);
    return null;
  }
}

/** 超预算时整组丢，先丢「需要确认」再丢「必须处理」；处数与摘要仍按完整结果算 */
function fitScanLines(blocks: string[], reviews: string[], coverage: string, budget: number): string[] {
  const total = blocks.length + reviews.length;
  const build = (keptBlocks: number, keptReviews: number): string[] => {
    const out: string[] = [];
    if (keptBlocks > 0) out.push("**扫描：必须处理**", "", ...blocks.slice(0, keptBlocks).map((line) => `- ${line}`), "");
    if (keptReviews > 0) out.push("**扫描：需要确认**", "", ...reviews.slice(0, keptReviews).map((line) => `- ${line}`), "");
    const dropped = total - keptBlocks - keptReviews;
    if (dropped > 0) {
      const note = `- 另有 ${dropped} 组未列出，完整计数见 job summary`;
      if (out.length > 0) out.splice(out.length - 1, 0, note);
      else out.push(blocks.length > 0 ? "**扫描：必须处理**" : "**扫描：需要确认**", "", note, "");
    }
    out.push(coverage);
    return out;
  };

  let keptBlocks = blocks.length;
  let keptReviews = reviews.length;
  let lines = build(keptBlocks, keptReviews);
  while (lines.join("\n").length > budget && keptBlocks + keptReviews > 0) {
    if (keptReviews > 0) keptReviews--;
    else keptBlocks--;
    lines = build(keptBlocks, keptReviews);
  }
  return lines.join("\n").length <= budget ? lines : [];
}

/** 扫描结论分两段列：确定的问题要改，其余的合并前确认一下 */
function scanSection(scan: ScanReport | null | undefined, budget = Number.POSITIVE_INFINITY): string[] {
  if (!scan) return [];
  const blocks = findingLines(scan, "block");
  const reviews = findingLines(scan, "review");
  if (blocks.length + reviews.length === 0) return [];
  return fitScanLines(blocks, reviews, `扫描覆盖：${describeScan(scan)}。`, budget);
}

/** 扫描类别在摘要里的名字，与 Python 侧的 category 对应 */
const SCAN_CATEGORIES: [string, string][] = [
  ["static", "static calls"],
  ["dependency", "third-party deps"],
  ["package", "package contents"],
  ["virus", "malware"]
];

/**
 * 运行摘要：校验结论和各类扫描各命中多少，写进 Actions 的 Summary。
 * issue 评论只在有命中时才提扫描，这条用来回答「到底扫过没有、扫出什么」
 */
async function writeStepSummary(issue: Issue, check: SubmissionCheck): Promise<void> {
  const summary = new StepSummary(`#${issue.number} ${issue.title}`);
  const label = versionLabel(check);
  if (label) summary.paragraph(label);
  if (check.errors.length > 0 || !check.entry || !check.preview) {
    summary.paragraph("**Check failed**").bullets(check.errors);
  } else {
    summary.paragraph("**Check passed**");
  }

  summary.section("Scan");
  const scan = check.scan;
  if (!scan) {
    summary.bullets(["not run, see job log"]);
  } else {
    const counts = SCAN_CATEGORIES.map(([category, label]) => {
      const count = (severity: "block" | "review") =>
        scan.findings
          .filter((item) => item.category === category && item.severity === severity)
          .reduce((total, item) => total + item.count, 0);
      const parts = [
        count("block") > 0 ? `${count("block")} to fix` : "",
        count("review") > 0 ? `${count("review")} to review` : ""
      ].filter(Boolean);
      return `${label}: ${parts.length > 0 ? parts.join(", ") : "none"}`;
    });
    counts.push(`scope: ${scan.scannedFiles} files scanned (${scan.pythonFiles} Python)`);
    summary.bullets(counts);
  }

  await summary.write();
}

/**
 * 校验一条收录申请。
 * 只读 GitHub 和本地数据仓，除了在临时目录里下载附件、写一份客户端包清单快照，不写任何东西：
 * 通过就返回待提交的条目、预览表格和扫描结论，不通过就把原因堆进 errors。发 PR、打标签那些是调用方的事。
 * 扫描结论不参与这个判定 —— 它只写进评论给维护者看，拦不拦由人决定。
 */
async function checkSubmission(
  issue: Issue,
  policy: MarketPolicy,
  workDir: string
): Promise<SubmissionCheck> {
  const errors: string[] = [];
  const notes: string[] = [];
  const body = issue.body ?? "";
  const login = issue.user.login;

  const target = parseRepoUrl(body);
  if (!target) return { errors: ["正文中没有找到 `https://github.com/<owner>/<repo>` 格式的仓库地址。"], notes };

  const repo = await orNull(github<GhRepo>(`/repos/${target.owner}/${target.name}`));
  if (!repo || repo.private) return { errors: [`仓库 \`${target.owner}/${target.name}\` 不存在或不是公开仓库。`], notes };
  if (repo.archived) errors.push("仓库已归档（archived）。");
  if (policy.bannedRepoIds.includes(repo.id) || policy.bannedUsers.includes(repo.owner.login)) {
    return { errors: ["该仓库或其所有者已被禁止提交。"], notes };
  }

  if (repo.owner.type === "User") {
    if (repo.owner.login.toLowerCase() !== login.toLowerCase()) {
      errors.push(`提交者必须是仓库所有者：仓库属于 \`${repo.owner.login}\`，提交者是 \`${login}\`。`);
    }
  } else {
    notes.push(`组织仓库：请维护者确认 \`${login}\` 对 \`${repo.full_name}\` 有管理权限。`);
  }

  const tags = parseTags(body);
  const tagIssue = tagProblem(tags);
  if (tagIssue) errors.push(`${tagIssue}：${tags.join(", ")}`);

  const manifest = await findPackageManifest(repo, errors, notes);
  if (!manifest) return { errors, notes };
  const id = String(manifest.id ?? "");
  if (!ID_PATTERN.test(id)) return { errors: [...errors, `插件 ID \`${id}\` 不符合 \`^[a-z][a-z0-9_]*$\`。`], notes };
  if (policy.reservedIds.includes(id)) errors.push(`插件 ID \`${id}\` 是保留 ID。`);

  const entryPath = join(pluginsDir, `${id}.json`);
  if (existsSync(entryPath)) {
    const existing = JSON.parse(await readFile(entryPath, "utf-8")) as MarketSourceEntry;
    errors.push(
      existing.repoId === repo.id
        ? `插件 \`${id}\` 已收录，新版本发布后会自动同步，无需重复提交。`
        : `插件 ID \`${id}\` 已被其他仓库占用；如需转移请提交 \`[transfer]\` Issue。`
    );
  }

  const release = await checkLatestRelease(repo.full_name, id, policy, workDir);
  errors.push(...release.errors);
  // 版本从读到的 Release 取，下载过附件就带上 sha256；校验失败也要带出去，评论才标得出扫的是哪个包
  const version = release.release
    ? { tag: release.release.tag_name, sha256: release.check?.sha256 }
    : undefined;
  // 到这里 ID 已经解出来了，失败也要带出去：这一轮没过，上一次开出去的 PR 还得有人提醒
  if (errors.length > 0 || !release.release || !release.check || !release.zipPath) return { errors, notes, id, version };

  // 扫描结论只进评论，不进 errors：它说明这个包有什么问题，收录与否仍由自动校验和维护者决定
  const scan = await scanSubmission(workDir, release.zipPath, notes, policy);

  const zipManifest = release.check.result.manifest;
  const entry: MarketSourceEntry = {
    id,
    repo: repo.full_name,
    repoId: repo.id,
    tags,
    extraRisk: [],
    status: "listed",
    pinned: false,
    review: { issue: issue.number, submittedBy: login }
  };
  const preview = [
    "| 字段 | 值 |",
    "| --- | --- |",
    `| 插件 ID | \`${id}\` |`,
    `| 名称 | ${String(zipManifest.name)} |`,
    `| 简介 | ${String(zipManifest.summary)} |`,
    `| 仓库 | [${repo.full_name}](${repo.html_url})（repoId ${repo.id}） |`,
    `| 版本 | \`${release.release.tag_name}\`（versionCode ${String(zipManifest.versionCode)}${release.release.prerelease ? "，beta" : ""}） |`,
    `| 风险标签 | ${((zipManifest.risk as string[]) ?? []).map((risk) => `\`${risk}\``).join(" ") || "无"} |`,
    `| 附件 | \`${id}.zip\` ${formatSize(release.check.size)} |`,
    `| sha256 | \`${release.check.sha256}\` |`,
    `| 不可变 Release | ${release.release.immutable ? "是" : "否"} |`,
    `| 标签 | ${tags.join(", ") || "无"} |`
  ].join("\n");
  return { errors, notes, entry, preview, scan, version };
}

function base64(text: string): string {
  return Buffer.from(text, "utf-8").toString("base64");
}

/** 校验通过后才调用：没有 PR 就开一条，已在审核中就按新内容更新，全程只碰 ctx 绑好的那个仓库 */
async function openPullRequest(ctx: BotContext, issue: Issue, check: ReadyCheck, policy: MarketPolicy): Promise<void> {
  const entry = check.entry;
  // 一条分支上只会有一条开着的 PR；被关掉的不管，重跑会另开一条
  const existing = await openPullRequestOf(ctx, branchOf(entry.id));
  if (!existing) {
    await createPullRequest(ctx, issue, check, policy);
    return;
  }
  await refreshPullRequest(ctx, issue, check, existing, policy);
}

async function createPullRequest(ctx: BotContext, issue: Issue, check: ReadyCheck, policy: MarketPolicy): Promise<void> {
  const entry = check.entry;
  const branch = branchOf(entry.id);
  await ensureBranch(ctx, branch);

  const message = [
    `feat: 收录 ${entry.id} 插件`,
    "",
    `Submitted-By: ${entry.review.submittedBy}`,
    `Submission-Issue: #${issue.number}`,
    `Repo: ${entry.repo}`,
    `Repo-Id: ${entry.repoId}`
  ].join("\n");
  await writeEntry(ctx, branch, entry, message);

  const pr = await github<{ number: number; html_url: string }>(`/repos/${ctx.marketRepo}/pulls`, {
    method: "POST",
    body: {
      title: `feat: 收录 ${entry.id} 插件`,
      head: branch,
      base: ctx.baseBranch,
      body: withRunLog(pullRequestBody(issue, check))
    }
  });

  entry.review.pr = pr.number;
  const second = await writeEntry(ctx, branch, entry, `chore: 记录 ${entry.id} 的审核 PR #${pr.number}`);
  await markValidated(ctx, second.commit.sha);
  await ctx.addLabels(pr.number, ["submission"]);
  await ctx.addLabels(issue.number, ["pending"]);
  // 扫描结论跟着收录结论一起说，不另开 issue；命中了也不拦 PR
  const commentIntro = `${verdictLine(check, true)}\n已创建 PR #${pr.number}，等待维护者审核。合并后插件会在几分钟内出现在网站上。`;
  const advice = recheckAdvice(policy);
  const scanLines = scanSection(check.scan, scanBudget(commentIntro.length + advice.length + 4));
  await ctx.comment(
    issue.number,
    [commentIntro, ...(scanLines.length > 0 ? ["", ...scanLines] : []), "", advice].join("\n")
  );
}

/**
 * 已有开着的 PR 就直接更新它：内容有变化才在原分支追加一次提交，没变化不制造空提交。
 * 描述和校验状态每次都要同步：上一次可能写完文件就中断了，也可能是别人的 issue 提交同一个插件。
 */
async function refreshPullRequest(
  ctx: BotContext,
  issue: Issue,
  check: ReadyCheck,
  pr: PullRequest,
  policy: MarketPolicy
): Promise<void> {
  const entry: MarketSourceEntry = {
    ...check.entry,
    review: { ...check.entry.review, pr: pr.number }
  };
  const branch = branchOf(entry.id);
  const prior = await branchEntry(ctx, branch, entry);
  // 上一次没过时这条 PR 被转成了草稿，这次过了就放回可审核
  if (pr.draft) await setDraft(pr, false);
  const changed = prior.text !== formatEntry(prior.entry);
  const commit = changed
    ? await writeEntry(
        ctx,
        branch,
        prior.entry,
        `chore: 按 #${issue.number} 重新校验更新 ${entry.id}`,
        prior.sha
      )
    : null;
  await github(`/repos/${ctx.marketRepo}/pulls/${pr.number}`, {
    method: "PATCH",
    body: { body: withRunLog(pullRequestBody(issue, check)) }
  });
  await markValidated(ctx, commit?.commit.sha ?? pr.head.sha);
  await ctx.addLabels(pr.number, ["submission"]);
  await ctx.addLabels(issue.number, ["pending"]);
  const commentIntro = `${verdictLine(check, true)}\nPR #${pr.number} 内容${changed ? "已更新" : "未变更"}，等待维护者审核。合并后插件会在几分钟内出现在网站上。`;
  const advice = recheckAdvice(policy);
  const scanLines = scanSection(check.scan, scanBudget(commentIntro.length + advice.length + 4));
  await ctx.comment(
    issue.number,
    [commentIntro, ...(scanLines.length > 0 ? ["", ...scanLines] : []), "", advice].join("\n")
  );
}

/** 一个插件一条分支，重跑时也落在这一条上 */
function branchOf(id: string): string {
  return `submission/${id}`;
}

function entryPath(entry: MarketSourceEntry): string {
  return `market/plugins/${entry.id}.json`;
}

/** PR 正文里的 `Closes #N`，用来认定这条 PR 是替哪条 issue 开的；认不出就是没关联 */
function linkedIssue(pr: PullRequest): number | null {
  const match = /Closes #(\d+)/.exec(pr.body ?? "");
  return match ? Number(match[1]) : null;
}

/** 草稿状态的 PR 没有合并按钮，重跑过了再切回来 */
async function setDraft(pr: PullRequest, draft: boolean): Promise<void> {
  const mutation = draft
    ? "mutation($id: ID!) { convertPullRequestToDraft(input: { pullRequestId: $id }) { pullRequest { isDraft } } }"
    : "mutation($id: ID!) { markPullRequestReadyForReview(input: { pullRequestId: $id }) { pullRequest { isDraft } } }";
  const { errors } = await graphql(mutation, { id: pr.node_id });
  if (errors.length > 0) throw new Error(`PR #${pr.number} 切换草稿失败：${errors.join("；")}`);
}

/**
 * 校验没过时把它那条还开着的 PR 转成草稿：它仍挂着上一次的结果，草稿状态挡掉合并按钮。
 * 只认归本 issue 的那条：同一插件被别人提交时，不该动别人的 PR。
 */
async function draftStalePullRequest(ctx: BotContext, issue: Issue, check: SubmissionCheck): Promise<void> {
  const id = check.entry?.id ?? check.id;
  if (!id) return;
  const pr = await openPullRequestOf(ctx, branchOf(id));
  if (!pr || pr.draft || linkedIssue(pr) !== issue.number) return;
  await setDraft(pr, true);
}

/** 同一条分支上只会有一条开着的 PR，就是这一条 */
async function openPullRequestOf(ctx: BotContext, branch: string): Promise<PullRequest | null> {
  const owner = ctx.marketRepo.split("/")[0];
  const list = await github<PullRequest[]>(
    `/repos/${ctx.marketRepo}/pulls?state=open&head=${owner}:${branch}`
  );
  return list[0] ?? null;
}

/** 按 base 建分支；同一条分支已经在了就按 base 重置 */
async function ensureBranch(ctx: BotContext, branch: string): Promise<void> {
  const sha = (await github<{ object: { sha: string } }>(`/repos/${ctx.marketRepo}/git/ref/heads/${ctx.baseBranch}`))
    .object.sha;
  try {
    await github(`/repos/${ctx.marketRepo}/git/refs`, {
      method: "POST",
      body: { ref: `refs/heads/${branch}`, sha }
    });
  } catch (error) {
    if (!(error instanceof GitHubError && error.status === 422)) throw error;
    await github(`/repos/${ctx.marketRepo}/git/refs/heads/${branch}`, {
      method: "PATCH",
      body: { sha, force: true }
    });
  }
}

/**
 * 读分支上的旧条目。维护者可能已经在 PR 上补过风险标签、加过镜像，这次校验只负责自己那份内容，
 * 这些字段空着回来时沿用分支上的值，别把它们清掉。原文一并带出，用来判断内容有没有变化。
 */
async function branchEntry(
  ctx: BotContext,
  branch: string,
  entry: MarketSourceEntry
): Promise<{ entry: MarketSourceEntry; text: string | null; sha: string | null }> {
  const file = await orNull(
    github<{ content: string; sha: string }>(
      `/repos/${ctx.marketRepo}/contents/${entryPath(entry)}?ref=${encodeURIComponent(branch)}`
    )
  );
  if (!file) return { entry, text: null, sha: null };
  const text = Buffer.from(file.content, "base64").toString("utf-8");
  let prior: MarketSourceEntry;
  try {
    prior = JSON.parse(text) as MarketSourceEntry;
  } catch {
    // 分支上的文件被手工改坏时按没有处理，这次校验的内容就是唯一来源
    return { entry, text: null, sha: file.sha };
  }
  return {
    entry: {
      ...entry,
      ...(entry.extraRisk?.length || !prior.extraRisk?.length ? {} : { extraRisk: prior.extraRisk }),
      ...(entry.mirror === undefined && prior.mirror !== undefined ? { mirror: prior.mirror } : {})
    },
    text,
    sha: file.sha
  };
}

/** 分支上这份条目当前的 sha；没有这份文件就是 null */
async function entrySha(ctx: BotContext, branch: string, path: string): Promise<string | null> {
  const file = await orNull(
    github<{ sha: string }>(`/repos/${ctx.marketRepo}/contents/${path}?ref=${encodeURIComponent(branch)}`)
  );
  return file?.sha ?? null;
}

/**
 * 把条目写到分支上；分支上已有这份文件就按它的 sha 覆盖，没有就新建。
 * 调用方刚读过这份文件时把 sha 传进来（确认不存在就传 null），省掉这次查询。
 */
async function writeEntry(
  ctx: BotContext,
  branch: string,
  entry: MarketSourceEntry,
  message: string,
  sha?: string | null
): Promise<{ commit: { sha: string } }> {
  const path = entryPath(entry);
  const known = sha === undefined ? await entrySha(ctx, branch, path) : sha;
  return github<{ commit: { sha: string } }>(`/repos/${ctx.marketRepo}/contents/${path}`, {
    method: "PUT",
    body: {
      message,
      content: base64(formatEntry(entry)),
      branch,
      ...(known ? { sha: known } : {})
    }
  });
}

/** 把校验结论挂在提交上，PR 页面的状态灯就读这一条 */
async function markValidated(ctx: BotContext, sha: string): Promise<void> {
  await github(`/repos/${ctx.marketRepo}/statuses/${sha}`, {
    method: "POST",
    body: { state: "success", context: "market/validate", description: "Submission bot validated the release asset" }
  });
}

/** PR 描述由这次的校验结果重新拼一遍，新建与更新共用 */
function pullRequestBody(issue: Issue, check: ReadyCheck): string {
  const head = [
    `由提交机器人根据 #${issue.number} 生成，自动校验已通过，等待维护者审核。`,
    "",
    check.preview,
    "",
    ...(check.notes.length > 0 ? ["**需要人工确认**", "", ...check.notes.map((note) => `- ${note}`), ""] : [])
  ];
  const tail = [
    "**审核清单**",
    "",
    "- [ ] README 说明清楚功能和使用方式",
    "- [ ] 风险标签与实际行为一致（必要时在 `extraRisk` 追加）",
    "- [ ] 源码中没有混淆、下载执行远程代码或与功能无关的行为",
    "- [ ] 标签合适",
    "",
    `Closes #${issue.number}`
  ];
  // 先给固定段落和 run log 链接留位置，剩下的额度才分给扫描明细
  const fixed = head.join("\n").length + tail.join("\n").length + 2;
  const scanLines = scanSection(check.scan, scanBudget(fixed));
  return [...head, ...(scanLines.length > 0 ? [scanLines.join("\n"), ""] : []), ...tail].join("\n");
}

// ---- 启动 ----

run(main);
