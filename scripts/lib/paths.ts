/** 目录约定：代码仓、数据仓、工具仓的落点都从这里取，环境变量在这里读一次。 */

import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { UPSTREAM_STATE_FILE } from "../../shared/upstream";

/** 代码仓根：本文件在 scripts/lib/ 下，往上两层 */
const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** 数据仓（market/plugins、policy）与代码仓可以分离；本地开发时通过 MARKET_DATA_DIR 指向数据仓 */
const dataDir = resolve(process.env.MARKET_DATA_DIR ?? rootDir);
export const pluginsDir = join(dataDir, "market", "plugins");
export const policyPath = join(dataDir, "market", "policy.json");

/** 构建锁与封面：跟索引一起提交，默认落在代码仓的 .lock/ */
export const lockDir = resolve(process.env.LOCK_DIR ?? join(rootDir, ".lock"));
export const lockPath = join(lockDir, "sources.lock.json");
/** 构建实际取到的上游指纹：探测器据此判断变化是不是已经被某个构建看到过 */
export const lockUpstreamPath = join(lockDir, UPSTREAM_STATE_FILE);
export const lockCoversDir = join(lockDir, "covers");
/** readme 拉取结果的缓存：每个插件一份，随 commit 失效 */
export const lockReadmeDir = join(lockDir, "readme");

export function readmeCachePath(id: string): string {
  return join(lockReadmeDir, `${id}.html`);
}

/** 站点直接读的索引产物；测试时可以指到别处，免得覆盖本地开发产物 */
export const apiDir = resolve(process.env.MARKET_API_DIR ?? join(rootDir, "public", "api", "v1"));

/** 工具仓检出目录：插件包校验脚本从这里取，构建摘要看的是同一个提交 */
export const toolsDir = resolve(process.env.TOOLS_DIR ?? ".plugin-tools");

/** 本仓的 Python 工具：插件扫描与模块导出，TS 侧以子进程调用 */
export const pythonDir = join(rootDir, "python");
