/**
 * 新版本校验未通过通知：这个版本没有进市场，提醒作者改包重发或者删掉这一版。
 * 一条 issue 对应一次发版问题，后续被拒的新版本以评论追加。
 */

import type { MarketSourceEntry, PluginRelease } from "@/lib/types";
import { releaseAssetStillThere, type GhRelease, type RepoSummary } from "../lib/github-client";
import { closeIssue, openIssue, tryCommentIssue } from "../lib/github-issues";
import type { LockPlugin } from "../lib/lock";
import { issueRef, pluginRef } from "./body";

export interface RejectedNotice {
  tag: string;
  message: string;
  publishedAt: string;
}

interface RejectedNoticeOptions {
  /** 自动 issue 要写进去的仓库 空串表示这轮不发 */
  target: string;
  entry: MarketSourceEntry;
  repo: RepoSummary;
  releases: GhRelease[];
  accepted: PluginRelease[];
  /** 本轮拒掉的最新版本 */
  fresh: RejectedNotice[];
  lock: LockPlugin;
  log: (line: string) => void;
}

const FIX_ADVICE = "请按上面的提示修改后重新发布，或者直接删掉对应的 release。";

function buildBody(repo: RepoSummary, id: string, lines: RejectedNotice[]): string {
  const head =
    lines.length === 1
      ? `@${repo.owner.login} 你好，[\`${id}\`](${repo.html_url}) 的 \`${lines[0].tag}\` 校验没通过，暂时没法在插件市场下载，其他已收录的版本不受影响。`
      : `@${repo.owner.login} 你好，[\`${id}\`](${repo.html_url}) 有 ${lines.length} 个版本校验没通过，暂时没法在插件市场下载，其他已收录的版本不受影响。`;

  return [
    head,
    "",
    ...lines.map((line) => `- \`${line.tag}\`　${line.message}`),
    "",
    FIX_ADVICE,
    "",
    "等下一次检查通过后，这条 issue 会自动关闭。"
  ].join("\n");
}

export async function notifyRejected(options: RejectedNoticeOptions): Promise<void> {
  const { target, entry, repo, releases, accepted, fresh, lock, log } = options;
  if (target === "") return;
  // 没在展示的插件不通知：作者补发新版本也回不到架上，喊他处理没有意义
  if (entry.status !== "listed") return;

  const name = pluginRef(entry, repo);

  if (fresh.length > 0) {
    const newest = fresh[fresh.length - 1];
    if (lock.rejectedIssue !== undefined && !lock.rejectedResolved) {
      const appended = await tryCommentIssue(
        target,
        lock.rejectedIssue,
        [
          `又有 ${fresh.length} 个版本校验没通过，暂时没法在插件市场下载：`,
          "",
          ...fresh.map((line) => `- \`${line.tag}\`　${line.message}`),
          "",
          FIX_ADVICE,
          "",
          "等下一次检查通过后，这条 issue 会自动关闭。"
        ].join("\n")
      );
      if (appended) {
        lock.rejectedPublishedAt = newest.publishedAt;
        lock.rejectedTags = [...new Set([...(lock.rejectedTags ?? []), ...fresh.map((line) => line.tag)])];
        log(`- 📮 ${name} 新版本未通过校验，已补进 issue ${issueRef(target, lock.rejectedIssue)}`);
        return;
      }
      log(`- ⚠️ ${name} 之前的通知 #${lock.rejectedIssue} 已不存在，另开一条`);
    }

    lock.rejectedIssue = await openIssue(target, {
      title: `[rejected] ${entry.id} ${newest.tag} 校验未通过`,
      body: buildBody(repo, entry.id, fresh),
      labels: ["rejected"]
    });
    lock.rejectedPublishedAt = newest.publishedAt;
    lock.rejectedTags = fresh.map((line) => line.tag);
    delete lock.rejectedResolved;
    log(`- 📮 ${name} ${newest.tag} 未通过校验，已开 issue ${issueRef(target, lock.rejectedIssue)}`);
    return;
  }

  // 没有新的被拒版本 看作者有没有把问题处理掉：被拒的 tag 重建后收录，或者把坏包删了
  if (lock.rejectedIssue === undefined || lock.rejectedResolved) return;
  const issue = lock.rejectedIssue;
  const close = async (note: string, label: string): Promise<void> => {
    if (await tryCommentIssue(target, issue, note)) {
      await closeIssue(target, issue, "completed");
      log(`- 📮 ${name} 问题已解决（${label}），issue ${issueRef(target, issue)} 已关闭`);
    } else {
      log(`- ⚠️ ${name} 通知 #${issue} 已不存在，跳过关闭（${label}）`);
    }
    lock.rejectedResolved = true;
  };

  const tags = lock.rejectedTags ?? [];
  const at = lock.rejectedPublishedAt;
  // 同号重建按 tag 认（重传不改发布时间），新发的版本按发布时间认
  const fixed =
    accepted.find((release) => tags.includes(release.tag)) ??
    (at === undefined ? undefined : accepted.find((release) => release.publishedAt > at));
  if (fixed) {
    const rebuilt = tags.includes(fixed.tag);
    await close(
      rebuilt ? "新版本（重建版）已经通过校验并收录，这条关了。" : "新版本（新建版）已经通过校验并收录，这条关了。",
      rebuilt ? "重建版已收录" : "新建版已收录"
    );
    return;
  }

  // 坏包还挂在 releases 页上就每轮报一行，让汇总里一直看得到这个插件
  if (tags.length === 0) return;
  for (const tag of tags) {
    if (await releaseAssetStillThere(repo.full_name, releases, `${entry.id}.zip`, tag)) {
      log(`- 📮 ${name} issue ${issueRef(target, issue)} 待作者处理`);
      return;
    }
  }
  await close("被拒的版本已经从 releases 页上删掉了，这条关了。", "被拒版本已删除");
}
