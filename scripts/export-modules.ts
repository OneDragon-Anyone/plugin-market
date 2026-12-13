/**
 * 模块导出入口：把客户端运行时环境里能 import 的顶层模块名写成清单，
 * 供依赖扫描判断插件依赖的模块客户端本来有没有。
 * 依赖解包与目标平台由工作流负责；这里补客户端源码包名，并起导出脚本。
 */

import { github } from "./lib/github-client";
import { pythonDir } from "./lib/paths";
import { runPython } from "./lib/python";
import { run } from "./lib/runtime";
import { join, resolve } from "node:path";

interface ContentEntry {
  type: string;
  name: string;
}

function env(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

async function main(): Promise<void> {
  const clientRepo = env("CLIENT_REPO");
  const clientRef = env("CLIENT_REF");
  const dataDir = resolve(process.env.MARKET_DATA_DIR ?? ".");

  // src 下的包没装进依赖（客户端是源码运行），包名从仓库目录列表取，脚本不猜
  const contents = await github<ContentEntry[]>(
    `/repos/${clientRepo}/contents/src?ref=${encodeURIComponent(clientRef)}`
  );
  const extraRoots = contents
    .filter((entry) => entry.type === "dir")
    .map((entry) => entry.name)
    .join(",");

  const exporter = await runPython(join(pythonDir, "export_client_modules.py"), [
    "--site-dir",
    join(dataDir, ".client", "site"),
    "--output",
    join(dataDir, "build", "client-modules.json"),
    "--source",
    `${clientRepo}@${clientRef}`,
    "--extra-roots",
    extraRoots,
    "--dependency-root",
    join(dataDir, ".client"),
    "--dependency-files",
    process.env.CLIENT_DEPENDENCY_FILES ?? ""
  ]);
  process.stdout.write(exporter.stdout);
  process.stderr.write(exporter.stderr);
  if (exporter.code !== 0) throw new Error(`exporter exited with ${exporter.code}`);
}

run(main);
