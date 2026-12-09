#!/usr/bin/env python3
"""导出客户端环境的模块清单，供依赖扫描判断「客户端本来有没有这个模块」。

判据是环境事实而不是依赖清单里的发行名：够不够齐只看解释器装好之后能 import 什么，
中间的发行名到 import 名映射不做推导（理由见 README 的「客户端模块清单」）。所以
这个脚本要在装齐客户端运行时依赖的环境里跑，装依赖由
.github/workflows/reusable-export-modules.yml 负责。

用法：

    uv sync --frozen --no-dev
    .venv\\Scripts\\python.exe scripts\\scan\\export_client_modules.py \\
        --output build/client-modules.json --source "owner/repo@main" \\
        --dependency-root .client --dependency-files pyproject.toml,uv.lock
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import platform
import sys
from pathlib import Path

# 模块文件的后缀。.pyd 是 Windows 的扩展模块，另两个用于跨平台验证
MODULE_SUFFIXES = {".py", ".pyd", ".so"}

# sys.path 里这些目录名本身不是包
SKIP_DIRS = {
    "site-packages",
    "dist-packages",
    "__pycache__",
    "node_modules",
}


def is_module_name(name: str) -> bool:
    """模块名必须是合法标识符：目录里还混着文档、头文件、脚本和资源"""
    return name.isidentifier() and not name.startswith("_")


def modules_in(directory: Path, found: set[str]) -> None:
    """收集一个目录下的顶层模块名：.py/.pyd/.so 按文件名，目录按目录名"""
    try:
        entries = list(os.scandir(directory))
    except OSError:
        return
    for entry in entries:
        path = Path(entry.name)
        if entry.is_dir():
            # 命名空间包没有 __init__.py，同样能 import，所以按名字收而不看内容
            if is_module_name(entry.name) and entry.name not in SKIP_DIRS:
                found.add(entry.name)
        elif is_module_name(path.stem) and path.suffix in MODULE_SUFFIXES:
            found.add(path.stem)


def site_dirs() -> list[Path]:
    """sys.path 里位于 site-packages 之下的目录。

    只扫 site-packages 顶层不够：pywin32 靠 .pth 把 site-packages/win32、win32/lib、
    Pythonwin 挂进 sys.path，win32crypt、winxpgui 这些模块就在子目录里。
    反过来，项目自身的 src 不在 site-packages 下，不会混进清单。
    """
    roots: list[Path] = []
    for entry in sys.path:
        path = Path(entry)
        if (
            entry
            and path.is_dir()
            and ("site-packages" in path.parts or "dist-packages" in path.parts)
        ):
            roots.append(path)
    return roots


def collect(extra_roots: set[str]) -> list[str]:
    """环境里能 import 的顶层模块名，加上调用方声明的客户端源码包。

    src 下的包没装进环境（客户端是源码运行），只能由调用方告诉我们有哪些——
    工作流从客户端仓库的 src 目录名取，这里不猜。
    """
    found: set[str] = set(extra_roots)
    for directory in site_dirs():
        modules_in(directory, found)
    # 标准库与内置模块由扫描器另行判定，不必进清单
    return sorted(found - set(sys.stdlib_module_names) - set(sys.builtin_module_names))


def main() -> int:
    parser = argparse.ArgumentParser(description="导出客户端可 import 的顶层模块名")
    parser.add_argument("--output", required=True, help="输出的 JSON 路径")
    parser.add_argument(
        "--source", default="", help="清单对应的客户端与分支，写进文件便于追溯"
    )
    parser.add_argument(
        "--extra-roots",
        default="",
        help="逗号分隔的客户端源码包名，不在 site-packages 里，由调用方提供",
    )
    parser.add_argument(
        "--dependency-root",
        default="",
        help="依赖文件所在根目录，与 --dependency-files 配合，相对路径按当前目录解析",
    )
    parser.add_argument(
        "--dependency-files",
        default="",
        help="逗号分隔的依赖文件相对路径，哈希写进清单供下次判断是否需要刷新",
    )
    args = parser.parse_args()

    extra_roots = {item.strip() for item in args.extra_roots.split(",") if item.strip()}
    modules = collect(extra_roots)
    dependency_hashes: dict[str, str] = {}
    root = Path(args.dependency_root) if args.dependency_root else Path()
    for item in args.dependency_files.split(","):
        rel = item.strip()
        if not rel:
            continue
        dependency_hashes[rel] = hashlib.sha256((root / rel).read_bytes()).hexdigest()
    # 不写生成时间：内容没变时文件就该逐字节一致，定时任务靠文件哈希判断要不要发布。
    # dependencies 记下这轮用的依赖文件哈希，工作流下次先比它，没变就整段跳过。
    payload = {
        "source": args.source,
        "python": platform.python_version(),
        "platform": sys.platform,
        "dependencies": dependency_hashes,
        "modules": modules,
    }

    output = Path(args.output)
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(
        f"{json.dumps(payload, ensure_ascii=False, indent=2)}\n", encoding="utf-8"
    )
    print(f"{output}: {len(modules)} modules")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
