/**
 * 扫描器的 TS 侧：起 Python 子进程跑 scan_plugin.py。
 * 只在收录时扫一次，结论进收录 issue 的评论；之后发的版本不再复查。结果不落缓存。
 */

import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { lastJsonLine, runPython } from "../lib/python";
const scannerPath = resolve(dirname(fileURLToPath(import.meta.url)), "scan_plugin.py");

interface ScanFinding {
  code: string;
  severity: "block" | "review";
  /** 类别名由 Python 侧定义，TS 只做展示；新增类别不必同步改这里 */
  category: string;
  /** 写成「问题 + 怎么做」，原样进 issue 评论 */
  detail: string;
  /** 这条规则命中了几处，报告按规则归类后只有一条 */
  count: number;
  /** 示例位置，最多几个；count 大于它时只报总数 */
  places: string[];
}

export interface ScanReport {
  scannedFiles: number;
  pythonFiles: number;
  findings: ScanFinding[];
  summary: { block: number; review: number };
}

export type ScanCheck = "static" | "dependency" | "package" | "malware";

interface ScanOptions {
  /** 只跑这几类，不给就全跑 */
  checks?: ScanCheck[];
  /** 客户端环境里已经装好的 import 名，不当作第三方依赖 */
  clientPackages?: string[];
  /** 市场上已收录的插件 id，插件之间互相 import 不算第三方依赖 */
  knownPlugins?: string[];
}

/** 扫描器本身出问题时直接抛，调用方决定是拦下还是记一条提示 */
export async function scanZip(zipPath: string, options: ScanOptions = {}): Promise<ScanReport> {
  const args = ["--zip", zipPath];
  if (options.checks?.length) args.push("--checks", options.checks.join(","));
  if (options.clientPackages?.length) args.push("--client-packages", options.clientPackages.join(","));
  if (options.knownPlugins?.length) args.push("--known-plugins", options.knownPlugins.join(","));
  const run = await runPython(scannerPath, args);
  const line = run.stdout.trim().split("\n").pop() ?? "";
  if (!line.startsWith("{")) {
    throw new Error(`scanner produced no JSON: ${(run.stderr || run.stdout).trim().slice(0, 200)}`);
  }
  const report = lastJsonLine<ScanReport & { error?: string }>(run.stdout, "scanner");
  if (report.error) throw new Error(`scanner failed: ${report.error}`);
  return report;
}

/** 路径带双下划线时（如 __pycache__）不加行内代码会被 Markdown 吞掉 */
function asCode(place: string): string {
  return place ? `\`${place}\`` : "";
}

/**
 * 一条命中项：位置 + 为什么算问题 + 该怎么改。
 * 报告已按规则归类，这里只拼展示文本：示例位置逐行列出，其余只报总数。
 */
export function findingLines(report: ScanReport, severity: "block" | "review"): string[] {
  return report.findings
    .filter((item) => item.severity === severity)
    .map((item) => {
      const label = `\`${item.category}/${item.code}\``;
      if (item.count === 1 && item.places.length === 1) {
        return `${[label, asCode(item.places[0])].filter(Boolean).join(" ")} — ${item.detail}`;
      }
      const lines = [
        `${label} — ${item.detail}`,
        ...item.places.map((place) => `  - ${asCode(place)}`)
      ];
      if (item.count > item.places.length) {
        lines.push(`  - 共 ${item.count} 处，仅列前 ${item.places.length} 处`);
      }
      return lines.join("\n");
    });
}

/** 说清这份结论覆盖了什么，免得人以为整包都被检查过 */
export function describeScan(report: ScanReport): string {
  return `扫过 ${report.scannedFiles} 个文件（Python ${report.pythonFiles}）`;
}
