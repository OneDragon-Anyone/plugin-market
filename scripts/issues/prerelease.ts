/**
 * 缺正式版提醒：插件只有预发布版本时，提醒作者补一个正式版。
 * 一条 issue 对应一个还没发正式版的插件，发了正式版自动评论并关闭。
 */

import type { MarketSourceEntry, PluginRelease } from "@/lib/types";
import type { RepoSummary } from "../lib/github-client";
import { closeIssue, openIssue, tryCommentIssue } from "../lib/github-issues";
import type { LockPlugin } from "../lib/lock";
import { issueRef, pluginRef } from "./body";

interface PrereleaseNoticeOptions {
  /** 自动 issue 要写进去的仓库 空串表示这轮不发 */
  target: string;
  entry: MarketSourceEntry;
  repo: RepoSummary;
  accepted: PluginRelease[];
  lock: LockPlugin;
  log: (line: string) => void;
}

function buildBody(repo: RepoSummary, id: string, newest: PluginRelease): string {
  return [
    `@${repo.owner.login} 你好，[\`${id}\`](${repo.html_url}) 还没有发布任何正式版，用户可能无法在插件市场订阅下载。`,
    "",
    `目前收录的都是预发布版本，版本号最高的是 \`${newest.tag}\`。预发布版本本身没问题，但是插件市场默认安装的是正式版。`,
    "",
    "请发一个新版本，不要勾选预发布，内部版本号要比已收录的大；或者直接取消某个预发布版本的预发布标记。",
    "",
    "等下一次检查通过后，这条 issue 会自动关闭。"
  ].join("\n");
}

export async function notifyPrerelease(options: PrereleaseNoticeOptions): Promise<void> {
  const { target, entry, repo, accepted, lock, log } = options;
  if (target === "") return;
  // 不在展示的插件不通知：作者发了正式版也不会回到架上，喊他处理没有意义
  if (entry.status !== "listed") return;

  const name = pluginRef(entry, repo);
  const formal = accepted.find((release) => !release.prerelease);
  const newestBeta = accepted.find((release) => release.prerelease);

  if (!formal && newestBeta) {
    if (lock.prereleaseIssue !== undefined && !lock.prereleaseResolved) {
      log(`- 📮 ${name} issue ${issueRef(target, lock.prereleaseIssue)} 待作者发正式版`);
      return;
    }
    lock.prereleaseIssue = await openIssue(target, {
      title: `[prerelease] ${entry.id} 还没有正式版`,
      body: buildBody(repo, entry.id, newestBeta),
      labels: ["prerelease"]
    });
    delete lock.prereleaseResolved;
    log(`- 📮 ${name} 只有预发布版本，已开 issue ${issueRef(target, lock.prereleaseIssue)}`);
    return;
  }

  if (!formal || lock.prereleaseIssue === undefined || lock.prereleaseResolved) return;
  const issue = lock.prereleaseIssue;
  if (await tryCommentIssue(target, issue, `已收录正式版 ${formal.tag}，这条关了。`)) {
    await closeIssue(target, issue, "completed");
    log(`- 📮 ${name} 已发布正式版 ${formal.tag}，issue ${issueRef(target, issue)} 已关闭`);
  } else {
    log(`- ⚠️ ${name} 通知 #${issue} 已不存在，跳过关闭（已发正式版）`);
  }
  lock.prereleaseResolved = true;
}
