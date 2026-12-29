/** GitHub issue 与标签写操作，以及发出去的正文片段；请求在 github-client.ts。 */

import { github, GitHubError, orNull } from "./github-client";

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
  revoked: { color: "e99695", description: "已收录版本的安装包与市场记录不一致" },
  prerelease: { color: "fef2c0", description: "只有预发布版本，还没有正式版" }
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
