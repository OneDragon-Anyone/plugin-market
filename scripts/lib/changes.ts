/**
 * 上游观察与变化说明：市场里发生了什么变化都从这里出——版本收录、附件重传、下架、
 * 校验未过，以及列表里各版本和仓库状态相对上一轮的变化。只解释变化，不参与发布决策。
 */

import { linked } from "./format";
import { type GhRelease, type RepoSummary, assetKey } from "./github-client";
import { type LockPlugin, type Observed, type ObservedRelease } from "./lock";
import { createHash } from "node:crypto";

// ---- 事件行：这一轮真正发生的事 ----

export function acceptedLine(entryId: string, repoUrl: string, tag: string, versionCode: number, sha256: string): string {
  return `- ✅ ${linked(entryId, repoUrl)} 已收录 ${tag} (versionCode ${versionCode}, sha256 ${sha256.slice(0, 12)})`;
}

export function adoptedLine(entryId: string, repoUrl: string, tag: string): string {
  return `- ♻️ ${linked(entryId, repoUrl)} ${tag} 附件被重传，内容一致，继续收录`;
}

export function revokedLine(entryId: string, repoUrl: string, tag: string, detail: string): string {
  return `- ⛔ ${linked(entryId, repoUrl)} ${tag} 已下架: ${detail}`;
}

export function rejectedLine(entryId: string, repoUrl: string, tag: string, message: string): string {
  return `- ❌ ${linked(entryId, repoUrl)} ${tag} 校验未通过: ${message}`;
}

export function unresolvedTagLine(entryId: string, repoUrl: string, tag: string): string {
  return `- ⚠️ ${linked(entryId, repoUrl)} ${tag} tag 指向的提交取不到，本轮跳过`;
}

export function bannedOwnerLine(entryId: string, repoUrl: string, owner: string): string {
  return `- ⛔ ${linked(entryId, repoUrl)} 仓库所属账号 \`${owner}\` 已被封禁`;
}

export function unpublishedLine(entryId: string, repoUrl: string): string {
  return `- ⏸️ ${linked(entryId, repoUrl)} 还没有通过校验的版本，暂不发布`;
}

export function uncertainLine(entryId: string, repoUrl: string, tag: string, reason: string): string {
  return `- ⚠️ ${linked(entryId, repoUrl)} ${tag} 是否还在无法确认（${reason}），本轮跳过`;
}

export function windowLine(entryId: string, repoUrl: string, tag: string): string {
  return `- ℹ️ ${linked(entryId, repoUrl)} ${tag} 已掉出 50 条版本窗口`;
}

export function pulledLine(entryId: string, repoUrl: string, tag: string): string {
  return `- ℹ️ ${linked(entryId, repoUrl)} ${tag} 不在本次列表里，已单独补拉`;
}

export function goneLine(entryId: string, repoUrl: string, tag: string): string {
  return `- 🗑️ ${linked(entryId, repoUrl)} ${tag} 的 ${RELEASE_GONE_TEXT}`;
}

/** 无 push 权限的 token 分不清草稿与删除，两种可能都要说 */
export const RELEASE_GONE_TEXT = "release 已删除或转为草稿";

export function absentAssetDetail(assetName: string): string {
  return `${assetName} 已从 release 中删除`;
}

export function changedAssetDetail(assetName: string): string {
  return `${assetName} 的内容在收录后变了`;
}

// ---- 观察行：相对上一轮看到了什么变化 ----

/**
 * 比对并更新观察记录，返回这次构建相对上一版的变化行。
 * releases 只能传批量取数（GraphQL）带回来的那批：REST 补拉的字段不全，会把没变的版本误报成变了。
 * present 是本轮实际还在的 tag（含单独补拉的）：不在批量里但还在的版本不算缺席。
 * handled 是本轮收录流程已经交代过的 tag（含收、重传、下架、拒收），这里不再重复。
 */
export function reportChanges(
  entryId: string,
  lock: LockPlugin,
  repo: RepoSummary,
  releases: GhRelease[],
  present: Set<string>,
  handled: Set<string>
): string[] {
  const before = lock.observed;
  const current: Observed = {
    repo: { fullName: repo.full_name, archived: repo.archived, fork: repo.fork, private: repo.private },
    releases: {}
  };
  const name = linked(entryId, repo.html_url);
  const lines = before ? repoChanges(name, before.repo, current.repo) : [];
  const assetName = `${entryId}.zip`;

  for (const release of releases) {
    const tag = release.tag_name;
    const locked = lock.releases[tag];
    const observed = observe(release, assetName, before?.releases[tag]?.tagCommit || locked?.commit || "");
    current.releases[tag] = observed;
    const previous = before?.releases[tag];
    // 缺安装包会影响收录，首次见到也要说
    if (!previous) {
      if (before && observed.zipHash === "") lines.push(missingPackageLine(name, assetName, tag));
      continue;
    }
    // 缺席期间的变化无从比较，只说明它回来了
    if (previous.absent) {
      lines.push(
        `- ℹ️ ${name} ${tag} 重新出现在列表里${locked?.revokedAt ? "，该版本已下架，不会重新收录" : ""}`
      );
      if (observed.zipHash === "") lines.push(missingPackageLine(name, assetName, tag));
      continue;
    }
    const state = observeState(lock, tag);
    lines.push(...releaseChanges(name, tag, previous, observed, locked?.commit ?? "", state, handled.has(tag)));
  }

  for (const [tag, previous] of Object.entries(before?.releases ?? {})) {
    if (tag in current.releases || present.has(tag) || previous.absent) continue;
    current.releases[tag] = { ...previous, absent: true };
  }

  lock.observed = current;
  return lines;
}

/** 决定安装包变化该由谁来说 */
function observeState(lock: LockPlugin, tag: string): ReleaseState {
  const locked = lock.releases[tag];
  if (locked?.revokedAt) return "revoked";
  if (locked) return "accepted";
  if (tag in lock.rejected) return "rejected";
  return "other";
}

function repoChanges(name: string, before: Observed["repo"], current: Observed["repo"]): string[] {
  const lines: string[] = [];
  if (before.fullName !== current.fullName) {
    lines.push(`- ℹ️ ${name} 仓库由 \`${before.fullName}\` 改名为 \`${current.fullName}\``);
  }
  if (before.archived !== current.archived) {
    lines.push(`- 📦 ${name} 仓库${current.archived ? "已被归档" : "已取消归档"}`);
  }
  if (before.private !== current.private) {
    lines.push(`- 🔒 ${name} 仓库已转为${current.private ? "私有" : "公开"}`);
  }
  if (before.fork !== current.fork) {
    lines.push(`- 🍴 ${name} 仓库${current.fork ? "被标记为 fork" : "不再标记为 fork"}`);
  }
  return lines;
}

type ReleaseState = "accepted" | "revoked" | "rejected" | "other";

function releaseChanges(
  name: string,
  tag: string,
  before: ObservedRelease,
  current: ObservedRelease,
  lockedCommit: string,
  state: ReleaseState,
  handled: boolean
): string[] {
  // 删掉重建后其余字段都是新对象的初次观察，只报这一条
  if (before.releaseId !== current.releaseId) return [`- 🔄 ${name} ${tag} 的 release 被删除后重建了`];
  const lines: string[] = [];
  if (before.name !== current.name) lines.push(`- ✏️ ${name} ${tag} 的发布标题更新了`);
  if (before.bodyHash !== current.bodyHash) lines.push(`- 📝 ${name} ${tag} 的发布说明更新了`);
  if (before.assetsHash !== current.assetsHash) {
    lines.push(`- 📎 ${name} ${tag} 的安装包以外附件有变化`);
  }
  if (before.prerelease !== current.prerelease) {
    lines.push(`- 🔁 ${name} ${tag} ${current.prerelease ? "已标记为预发布" : "已取消预发布"}`);
  }
  if (before.immutable !== current.immutable) {
    lines.push(`- 🧊 ${name} ${tag} ${current.immutable ? "已锁定为不可变发布" : "已不再锁定为不可变发布"}`);
  }
  if (before.publishedAt !== current.publishedAt) {
    lines.push(`- 📅 ${name} ${tag} 的发布时间改为 ${current.publishedAt}`);
  }
  if (before.tagCommit !== current.tagCommit && current.tagCommit !== "") {
    if (lockedCommit === "") {
      lines.push(`- 🏷️ ${name} ${tag} 的 tag 已移动到 ${current.tagCommit.slice(0, 7)}`);
    } else if (current.tagCommit !== lockedCommit) {
      lines.push(
        `- 🏷️ ${name} ${tag} 的 tag 已移动到 ${current.tagCommit.slice(0, 7)}，安装包仍锁定在 ${lockedCommit.slice(0, 7)}`
      );
    }
  }
  if (!handled) lines.push(...zipLines(name, tag, before, current, state));
  // 编辑时间变了但上面都没变：说明改的是标题等索引外字段，这次构建不是白跑的
  if (lines.length === 0 && !handled && before.zipHash === current.zipHash && before.updatedAt !== current.updatedAt) {
    lines.push(`- ✏️ ${name} ${tag} 的 release 有编辑，站点展示的字段没有变化`);
  }
  return lines;
}

/**
 * 安装包变化：收录流程之外只有已下架和被拒的版本会走到这里，
 * 通过校验的版本由收录流程给出 ♻️/⛔。
 */
function zipLines(
  name: string,
  tag: string,
  before: ObservedRelease,
  current: ObservedRelease,
  state: ReleaseState
): string[] {
  // 旧锁文件没有安装包指纹：这一轮只建立基线
  if (before.zipHash === undefined || before.zipHash === current.zipHash) return [];
  if (state === "accepted" || state === "other") return [];
  if (state === "revoked") {
    if (current.zipHash === "") return [`- 🗑️ ${name} ${tag} 的安装包被删除，该版本已下架，不会重新收录`];
    if (before.zipHash === "") {
      return [`- ♻️ ${name} ${tag} 的安装包重新上传，该版本已下架，不会重新收录`];
    }
    return [`- ♻️ ${name} ${tag} 的安装包被替换，该版本已下架，不会重新收录`];
  }
  if (current.zipHash === "") return [`- 🗑️ ${name} ${tag} 的安装包被删除，仍未收录`];
  if (before.zipHash === "") return [`- ♻️ ${name} ${tag} 的安装包重新上传，仍未收录`];
  if (before.zipDigest === current.zipDigest && current.zipDigest !== "") {
    return [`- ♻️ ${name} ${tag} 的安装包被重新上传，内容一致，仍未收录`];
  }
  // 内容变了，校验流程会给出 ❌
  return [];
}

function missingPackageLine(name: string, assetName: string, tag: string): string {
  return `- ⚠️ ${name} ${tag} 还没有 ${assetName}，暂不收录`;
}

function observe(release: GhRelease, assetName: string, tagCommitFallback: string): ObservedRelease {
  const others = release.assets
    .filter((asset) => asset.name !== assetName)
    .map((asset): [string, number, string | null] => [asset.name, asset.size, asset.digest ?? null])
    .sort((a, b) => a[0].localeCompare(b[0]));
  const zip = release.assets.find((asset) => asset.name === assetName);
  return {
    releaseId: release.id,
    name: release.name ?? "",
    bodyHash: sha256Hex(release.body_html ?? ""),
    assetsHash: sha256Hex(JSON.stringify(others)),
    prerelease: release.prerelease,
    immutable: release.immutable ?? false,
    publishedAt: release.published_at ?? release.created_at,
    updatedAt: release.updated_at ?? "",
    tagCommit: release.commit || tagCommitFallback,
    // 换名、同内容重传、删除都靠它区分
    zipHash: zip ? sha256Hex(JSON.stringify([assetKey(zip), zip.name, zip.size, zip.digest ?? null])) : "",
    zipDigest: zip?.digest ?? ""
  };
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}
