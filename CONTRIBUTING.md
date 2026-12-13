# 贡献指南

## 本地开发与调试

### 运行网页前端

```shell
pnpm install
pnpm dev
```

提交页的预检也在这套前端里跑：按作者仓库的默认分支读取 `plugin.json`，只用于提前发现问题和填好 Issue，结论不写进 Issue；是否收录由审核机器人在提交后校验决定。

### 本地构建与代码检查

```shell
pnpm check          # 类型检查
pnpm build          # 前端打包构建
```

### 关联数据仓联调（可选）

用真实数据构建测试时，把数据仓克隆到同级目录再运行：

```shell
# Windows PowerShell
$env:GITHUB_TOKEN = (gh auth token)
$env:MARKET_DATA_DIR = "../<数据仓目录>"
$env:TOOLS_DIR = "../plugin-tools"
pnpm market:build
```

产物写到站点目录的 `public/api/`（索引、统计与封面，按 API 版本分目录），该目录由构建生成、不入库。
