"""包内容扫描：插件包里混进来的、不属于依赖的打包残留。

检查随包携带的可执行脚本和编译缓存。缓存出现在包里说明打包时没排除；散落在
包目录里的 .pyc 还能无源码加载，绕开只扫 .py 源码的静态扫描。依赖清单、捆绑
依赖目录和第三方 import 归 dependency_scan.py。
"""

from __future__ import annotations

from pathlib import PurePosixPath
from typing import Any

from common import BLOCK, PACKAGE, REVIEW, finding

SCRIPT_SUFFIXES = {".bat", ".cmd", ".ps1", ".vbs", ".vbe", ".jse", ".hta", ".wsf", ".sh"}
COMPILED_CACHE_PARTS = {"__pycache__"}
COMPILED_SUFFIXES = {".pyc", ".pyo"}


def scan_package_files(file: str) -> list[dict[str, Any]]:
    """按文件名判断：随包携带的脚本、编译缓存。"""
    out: list[dict[str, Any]] = []
    path = PurePosixPath(file)
    suffix = path.suffix.lower()

    if suffix in SCRIPT_SUFFIXES:
        out.append(
            finding("SCRIPT_IN_PACKAGE", REVIEW, PACKAGE, file, 0, f"包内带 {suffix} 脚本，说明用途或移出安装包；客户端不需要外部脚本")
        )
    # 官方打包脚本默认排除缓存，出现说明包不是按模板打的
    if any(part.lower() in COMPILED_CACHE_PARTS for part in path.parts[:-1]) or suffix in COMPILED_SUFFIXES:
        out.append(finding("COMPILED_CACHE", BLOCK, PACKAGE, file, 0, "包内带编译缓存 __pycache__/*.pyc，属于打包产物；用模板的打包脚本重新打包发版即可"))
    return out
