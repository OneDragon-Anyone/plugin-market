/**
 * 仓库失联提醒：插件仓库连续多天不可访问时，提醒维护者决定是否标成 suspended。
 */

import type { MarketSourceEntry } from "@/lib/types";
import { closeIssue, openIssue, tryCommentIssue } from "../lib/github-issues";

/** target 为空串表示这轮不发 issue */
export async function openStaleIssue(entry: MarketSourceEntry, days: number, target: string): Promise<number | undefined> {
  if (target === "") return undefined;
  return openIssue(target, {
    title: `[stale] ${entry.id} 的仓库已连续 ${days} 天无法访问`,
    labels: ["stale"],
    body: [
      `插件 \`${entry.id}\` 的仓库已经连续 ${days} 天无法访问，市场已标记为 stale，暂时继续沿用上一次同步的数据。`,
      "",
      `- 仓库：\`${entry.repo}\``,
      `- repoId：\`${entry.repoId}\``,
      "",
      "请维护者确认后，再决定是否将 `status` 改为 `suspended`。",
      "",
      "等下一次检查通过后，这条 issue 会自动关闭。"
    ].join("\n")
  });
}

/** 仓库恢复访问后评论并关闭 stale issue */
export async function closeStaleIssue(
  entry: MarketSourceEntry,
  target: string,
  issue: number,
  log: (line: string) => void
): Promise<void> {
  if (target === "") return;
  if (await tryCommentIssue(target, issue, "仓库已经恢复访问，这条关了。")) {
    await closeIssue(target, issue, "completed");
    log(`- 📮 ${entry.id} 仓库已恢复访问，issue #${issue} 已关闭`);
  } else {
    log(`- ⚠️ ${entry.id} 通知 #${issue} 已不存在，跳过关闭（仓库已恢复）`);
  }
}
