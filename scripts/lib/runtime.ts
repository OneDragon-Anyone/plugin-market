/** 三个入口共用的运行时杂事：启动包装、临时工作目录、外部命令、异常取消息。与市场业务无关。 */

import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

/** 调 git 用的：摘要取提交、索引推镜像仓都走它 */
export const runGit = promisify(execFile);

/** 异常里能取到的说法。抛出来的不一定是 Error，字符串和对象也得有个交代 */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 单次外发请求的上限：跑到这里说明链路已经不正常，早点失败比卡住整轮好 */
const REQUEST_TIMEOUT_MS = 60_000;

/** 出站请求统一用这个信号，一处定义，改一个数就够 */
export function requestTimeout(): AbortSignal {
  return AbortSignal.timeout(REQUEST_TIMEOUT_MS);
}

/**
 * 在系统临时目录里跑一段活，结束时无论成败都清掉。
 * 前缀只用来在 /tmp 里认出是谁的，后面会拼上随机后缀。
 */
export async function withTempDir<T>(prefix: string, work: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  try {
    return await work(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * 启动入口：意外抛出的异常打到 stderr，落成这个入口约定的退出码。
 * 中间自己登记过的退出码（校验不通过之类）在正常返回时保持原样。
 */
export function run(main: () => Promise<void>, failureCode = 1): void {
  main().catch((error: unknown) => {
    console.error(error);
    process.exitCode = failureCode;
  });
}

/**
 * 限并发的批处理：同时最多 limit 个任务在跑，一个跑完就补上下一个。
 * 任务自己抛异常会中断整批，调用方自己决定要不要兜住。
 */
export async function runPool<T>(items: T[], limit: number, task: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const item = items[next];
      next += 1;
      await task(item);
    }
  });
  await Promise.all(workers);
}
