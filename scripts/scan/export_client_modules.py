#!/usr/bin/env python3
"""导出客户端环境的模块清单，供依赖扫描判断「客户端本来有没有这个模块」。

判据是产物事实而不是依赖清单里的发行名：不看包怎么叫，只看解包出来的目录里有什么
能被 import；发行名到 import 名的映射不做推导（理由见 README 的「客户端模块清单」）。
客户端依赖由 .github/workflows/reusable-export-modules.yml 按锁文件解包到
--site-dir 指向的目录，在 Linux 上按 Windows 目标平台装，安装钩子不会执行。

用法：

    uv export --frozen --no-dev --format requirements.txt -o reqs.txt
    uv pip install --target .client/site \\
        --python-platform x86_64-pc-windows-msvc --python-version 3.11 -r reqs.txt
    python3 scripts/scan/export_client_modules.py --site-dir .client/site \\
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

# 这些目录名本身不是包。bin/Scripts 是发行包里的命令行脚本，真装到环境里它们
# 落在 Scripts 目录而不是 site-packages，按目标目录解包时会混进来
SKIP_DIRS = {
    "site-packages",
    "dist-packages",
    "__pycache__",
    "node_modules",
    "bin",
    "Scripts",
}


def is_module_name(name: str) -> bool:
    """模块名必须是合法标识符：目录里还混着文档、头文件、脚本和资源"""
    return name.isidentifier() and not name.startswith("_")


def has_module_content(directory: Path) -> bool:
    """目录下（含子目录）有没有模块文件。

    发行包解到临时目录时，脚本、man、头文件这些也各占一层目录（bin、share），
    它们不在真装好的 site-packages 里，不能算成模块；命名空间包靠子目录里的
    模块文件认出来，所以往下找而不是只看一层。
    """
    for _, dirs, files in os.walk(directory):
        dirs[:] = [name for name in dirs if name not in SKIP_DIRS]
        if any(Path(name).suffix in MODULE_SUFFIXES for name in files):
            return True
    return False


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
            if (
                is_module_name(entry.name)
                and entry.name not in SKIP_DIRS
                and has_module_content(Path(entry.path))
            ):
                found.add(entry.name)
        elif is_module_name(path.stem) and path.suffix in MODULE_SUFFIXES:
            found.add(path.stem)


def pth_dirs(directory: Path) -> list[Path]:
    """site 目录里 .pth 挂进来的子目录。

    pywin32 靠 .pth 把 win32、win32/lib、Pythonwin 加进搜索路径，win32crypt、winxpgui
    这些模块就在子目录里。解包目录不是真的 site-packages，解释器不会处理这些文件，
    这里按同样的规矩把路径补上。
    """
    roots: list[Path] = []
    for pth in sorted(directory.glob("*.pth")):
        lines = pth.read_text(encoding="utf-8", errors="ignore").splitlines()
        for line in lines:
            entry = line.strip().replace("\\", "/")
            # "import ..." 行是启动时执行的代码，不是搜索路径
            if not entry or entry.startswith("#") or entry.startswith("import"):
                continue
            path = directory / entry
            if path.is_dir():
                roots.append(path)
    return roots


def collect(site_dir: Path, extra_roots: set[str]) -> list[str]:
    """解包目录里能 import 的顶层模块名，加上调用方声明的客户端源码包。

    src 下的包没装进依赖（客户端是源码运行），只能由调用方告诉我们有哪些——
    工作流从客户端仓库的 src 目录名取，这里不猜。
    """
    found: set[str] = set(extra_roots)
    modules_in(site_dir, found)
    for directory in pth_dirs(site_dir):
        modules_in(directory, found)
    # 标准库与内置模块由扫描器另行判定，不必进清单
    return sorted(found - set(sys.stdlib_module_names) - set(sys.builtin_module_names))


def main() -> int:
    parser = argparse.ArgumentParser(description="导出客户端可 import 的顶层模块名")
    parser.add_argument("--output", required=True, help="输出的 JSON 路径")
    parser.add_argument(
        "--site-dir", required=True, help="客户端依赖解包到的目录，按 site-packages 扫"
    )
    parser.add_argument(
        "--source", default="", help="清单对应的客户端与分支，写进文件便于追溯"
    )
    parser.add_argument(
        "--extra-roots",
        default="",
        help="逗号分隔的客户端源码包名，不在解包目录里，由调用方提供",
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
    modules = collect(Path(args.site_dir), extra_roots)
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
