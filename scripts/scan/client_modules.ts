/**
 * 客户端模块清单：客户端环境导出的一份模块名清单，作为扫描器的白名单。
 *
 * 清单由 reusable-export-modules 工作流提交到数据仓的 lock 分支，与市场构建的
 * sources.lock.json 放在一起；扫描时直接读检出目录里的这一份，不发网络请求。
 * 判据是环境事实而不是依赖清单里的发行名：装好客户端运行时依赖之后能 import 什么，
 * 清单就是什么，不做「发行名 → 模块名」推导（理由见 README 的「客户端模块清单」）。
 */

import { readFile } from "node:fs/promises";
import { join } from "node:path";

const FILE_NAME = "client-modules.json";

interface ClientModules {
  /** 白名单：客户端模块清单里的模块名 */
  modules: string[];
  /**
   * 是否读到了可用的清单。没有清单就区分不了客户端自带包和第三方包，
   * 调用方据此跳过依赖扫描——报出来的全是噪音。
   */
  available: boolean;
}

/** 读 lock 分支里的客户端模块清单；缺失或损坏时 available=false，由调用方跳过依赖扫描 */
export async function loadClientModules(lockDir: string): Promise<ClientModules> {
  try {
    const parsed = JSON.parse(await readFile(join(lockDir, FILE_NAME), "utf-8")) as {
      modules?: unknown;
    };
    if (!Array.isArray(parsed.modules)) throw new Error("没有 modules 数组");
    const modules = parsed.modules
      .filter((item): item is string => typeof item === "string")
      .map((item) => item.trim())
      .filter((item) => item !== "");
    if (modules.length === 0) throw new Error("没有模块名");
    return { modules, available: true };
  } catch {
    return { modules: [], available: false };
  }
}
