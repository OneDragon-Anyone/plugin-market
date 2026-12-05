/**
 * 构建工作流的运行查询：派发一次构建、按合并提交认领构建。
 * 只跟 Actions API 打交道，不涉及投稿结论；查不到运行不算错误，少一条链接而已。
 */

import { github } from "./github-client";
import { runLink } from "./github-issues";

/** 构建工作流：派发、查运行都从这里取，改名只改一处 */
const BUILD_WORKFLOW = "build-market.yml";
/** 运行是异步建出来的，轮询就按这个间隔 */
const POLL_INTERVAL_MS = 2000;
/** 轮询轮数，够覆盖运行创建的时间；超时就当认不到 */
const POLL_ROUNDS = 4;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface BuildRun {
  id: string;
  /** 工作流自己的名字，运行一创建就带着，不用等 job */
  name: string;
  url: string;
}

/** 认领合并后那次构建要用到的两项，结构上兼容 PR 对象 */
interface MergedBuildRef {
  /** 合并产生的那次提交，rebase 合并可能没有 */
  merge_commit_sha?: string | null;
  /** 合并时刻，没有合并提交时按它兜 */
  merged_at?: string | null;
}

/** 构建工作流的 API 前缀，派发和查运行都从这里长出来 */
function buildApi(repo: string): string {
  return `/repos/${repo}/actions/workflows/${BUILD_WORKFLOW}`;
}

/** 查到就返回列表（可能是空的），查询本身失败返回 null —— 两者不能混为一谈 */
async function latestRuns(query: string): Promise<BuildRun[] | null> {
  try {
    const runs = await github<{ workflow_runs: { id: number; name: string; html_url: string }[] }>(query);
    return runs.workflow_runs.map((run) => ({ id: String(run.id), name: run.name, url: run.html_url }));
  } catch {
    // 查运行失败只是少一条链接，不影响主流程
    return null;
  }
}

/** 轮询到运行出现；skipId 用来跳过派发之前就在的那一轮 */
async function waitForRun(query: string, skipId?: string): Promise<BuildRun | null> {
  for (let round = 0; round < POLL_ROUNDS; round++) {
    if (round > 0) await sleep(POLL_INTERVAL_MS);
    const run = (await latestRuns(query))?.[0];
    if (run && run.id !== skipId) return run;
  }
  return null;
}

/** 派发一次立即构建，返回这次运行的链接；认不到运行时返回空串 */
export async function dispatchBuild(repo: string, branch: string): Promise<string> {
  // 别的分支的手动派发不能混进来，查询按目标分支收窄
  const runs = `${buildApi(repo)}/runs?event=workflow_dispatch&branch=${encodeURIComponent(branch)}&per_page=1`;
  // 派发前先记下当前最新的一轮，之后只认领 id 变了的，免得把上一次派发当成这一轮
  const previous = await latestRuns(runs);
  await github(`${buildApi(repo)}/dispatches`, { method: "POST", body: { ref: branch } });
  // 派发前那次查询失败时，分不清哪一轮是新的，宁可不给链接
  if (!previous) return "";
  const run = await waitForRun(runs, previous[0]?.id);
  return run ? runLink(run.name, run.url) : "";
}

/** 合并起的那次构建怎么找：认合并提交，认不到就按时间兜 */
function mergedQuery(repo: string, branch: string, ref: MergedBuildRef): string {
  const runs = `${buildApi(repo)}/runs`;
  // 同一个提交上可能还有手动派发的构建，只认 push 的那次
  if (ref.merge_commit_sha) return `${runs}?event=push&head_sha=${ref.merge_commit_sha}&per_page=1`;
  // rebase 合并没有合并提交，退到这次合并之后起来的 push 构建；连时间都没有就宁可不带
  if (!ref.merged_at) return "";
  const created = encodeURIComponent(`>=${ref.merged_at}`);
  return `${runs}?event=push&branch=${branch}&created=${created}&per_page=1`;
}

/**
 * 合并会往 base 分支推一次，构建跟着起来，于是这里同样有两次运行。
 * 这次构建不是谁派发的，只能按合并提交去认领；认不到就不带，不让整条评论失败。
 */
export async function mergedBuildLink(repo: string, branch: string, ref: MergedBuildRef): Promise<string> {
  const query = mergedQuery(repo, branch, ref);
  const run = query ? await waitForRun(query) : null;
  return run ? runLink(run.name, run.url) : "";
}
