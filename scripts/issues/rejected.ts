/**
 * 新版本校验未通过通知：这个版本没有进市场，提醒作者改包重发或者删掉这一版。
 * 一条 issue 对应一次发版问题，后续被拒的新版本以评论追加。
 */

import type { MarketSourceEntry, PluginRelease } from "@/lib/types";
import { closeIssue, openIssue, releaseAssetStillThere, tryCommentIssue, type GhRelease, type RepoSummary } from "../lib/github";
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

function buildBody(repo: RepoSummary, id: string, lines: RejectedNotice[]): string {
  const head =
    lines.length === 1
      ? `[\`${id}\`](${repo.html_url}) 的 \`${lines[0].tag}\` 没有通过校验，这个版本不会出现在插件市场。`
      : `[\`${id}\`](${repo.html_url}) 有 ${lines.length} 个版本没有通过校验，都没有出现在插件市场。`;

  const which = lines.length === 1 ? "这个 release" : "这些 release";

  return [
    `@${repo.owner.login} 你好`,
    "",
    head,
    "",
    ...lines.map((line) => `- \`${line.tag}\`　${line.message}`),
    "",
    `改好之后重新发一个版本，或者把${which} 删掉，两种都行。做完哪一种，这条 issue 都会自动关闭。`,
    "",
    "市场上其他已收录的版本不受影响。"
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
          `又有 ${fresh.length} 个版本没有通过校验，市场不收录：`,
          "",
          ...fresh.map((line) => `- \`${line.tag}\`　${line.message}`),
          "",
          "改好后重新发一个版本，或者把这些 release 删掉，两种都行。做完哪一种，这条 issue 都会自动关闭。"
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

  // 没有新的被拒版本 看作者有没有把问题处理掉：发新版收录，或者把坏包删了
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

  const at = lock.rejectedPublishedAt;
  if (at !== undefined && accepted.some((release) => release.publishedAt > at)) {
    await close("新版本已经通过校验并收录，这条关了。", "新版本已收录");
    return;
  }

  // 坏包还挂在 releases 页上就每轮报一行，让汇总里一直看得到这个插件
  const tags = lock.rejectedTags ?? [];
  if (tags.length === 0) return;
  for (const tag of tags) {
    if (await releaseAssetStillThere(repo.full_name, releases, `${entry.id}.zip`, tag)) {
      log(`- 📮 ${name} issue ${issueRef(target, issue)} 待作者处理`);
      return;
    }
  }
  await close("被拒的版本已经从 releases 页上删掉了，这条关了。", "被拒版本已删除");
}
