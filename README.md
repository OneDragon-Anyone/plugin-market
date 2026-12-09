# 插件市场引擎

市场仓提供流程与代码：审核机器人校验提交并提 PR，构建抓取插件 Release、产出索引与页面并镜像到 CNB。插件配置与索引产物在数据仓，插件包的校验与打包由工具仓负责。

本仓不绑定具体项目，同一份引擎被多个数据仓调用、各建各站；品牌由数据仓声明，代码只留中性默认值。

## 目录结构

```text
.github/workflows/
├── reusable-build-market.yml      # 市场构建：自动抓取 Release 并生成静态 API 与网页
├── reusable-review-submission.yml # 提交审核：处理提交 Issue、校验包规范并自动提 PR
├── reusable-validate-market.yml   # 市场验证：检查数据仓条目与 policy
└── ci.yml                         # 本仓 CI：前端类型检查与空站点构建、worker 检查与测试
scripts/                          # 构建、校验与机器人核心脚本 (TypeScript)
src/                              # 插件市场前端页面 (Astro + React + Fluent UI)
workers/release-watcher/          # Cloudflare Worker：每分钟比对索引，数据有变化就触发构建
```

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

## 构建流程

### 取数与缓存

- 取数只走 GraphQL，20 个仓库一批；整批超时退避重试一次，仍失败或个别查不到时逐仓库单查。
- 已收录版本只核对附件摘要，新版本才下载校验，并发 3。
- readme 按 `primary.commit` 缓存在数据仓 lock 分支的 `readme/<id>.html`，缓存原始 HTML，进页面前清洗，规则改动即时生效。
- lock 分支只放 `sources.lock.json`、`covers/`、`readme/`，站点构建成功后才提交。

### 索引镜像

构建会把索引与封面另发一份到 [plugin-mirror](https://cnb.cool/OneDragon-Anyone/plugin-mirror)，和 Pages 上的是同一份文件，根目录的 `plugins.json` 与 `covers/` 供客户端读取。目标仓与分支配在数据仓 `market/policy.json` 的 `mirror.index`，凭证用 `CNB_TOKEN`，缺凭证就跳过，构建不受影响；`mirror.enabled` 写 `false` 可整体关掉。

插件包不经过本仓，安装时默认取作者仓库的 Release 直链，自建镜像的写法见数据仓 README。

## 数据仓集成

### 工作流的接口

数据仓调用市场构建、提交审核、市场验证三个可复用工作流，相关配置如下：

- 市场仓：仓库和版本取自 `uses`，换版本改 `@` 后的 tag 或分支。流水线与市场验证脚本均取自该版本。
- 工具仓：`tools_repository` 必填；`tools_ref` 选填，可填 tag 或分支，不填时取该仓版本号最大的 tag。插件包校验用该版本下的脚本。
- 站点：`site_url` 选填，不填时取 GitHub Pages 的域名；`site_base_path` 选填，不填时取 `/<仓库名>`。
- 索引镜像：`CNB_TOKEN` 选填，不填则跳过镜像。

### 实例配置

站点品牌、客户端依赖与模板仓三块配置写在数据仓 `market/policy.json`，全部可选：

```json
{
  "site": {
    "name": "ZZZ OneDragon Plugin Market",
    "logo": "OD",
    "short": "ZZZOD",
    "subtitle": "Plugins",
    "description": "发现、安装与提交 ZZZ OneDragon 插件。"
  },
  "client": {
    "lockUrls": ["https://raw.githubusercontent.com/OneDragon-Anything/ZenlessZoneZero-OneDragon/main/uv.lock"],
    "moduleRoots": ["one_dragon", "one_dragon_qt", "zzz_od"]
  },
  "templateRepository": "OneDragon-Anyone/plugin-template"
}
```

- `site.logo` / `site.short` / `site.subtitle`：侧栏品牌块的图标字、粗体、细字；`short` 和 `subtitle` 同时作为标签页标题后缀。
- `site.name`：只出现在页脚。
- `site.description`：全站默认 meta description，首页用它，其余页各有自己的；只在搜索结果和分享预览里出现。
- 存储键前缀由 `site.short` 小写派生，不用配；改简称会让已存主题和导航状态失效一次。
- `client.lockUrls`：依赖锁文件的 raw 直链，别用 blob 网页地址（返回 HTML，解析不出包名）；按 uv.lock 的 `name = "..."` 行解析，可填多份合并成一份白名单。
- `client.moduleRoots`：客户端自身代码的顶层包名，锁文件只覆盖 pip 包，不列出来，插件 import 会被当成第三方依赖报出。
- `templateRepository`：模板仓 `owner/name`，作者提交后校验没通过时，机器人把它附在 Issue 错误清单末尾，不配就不附。

不配也能跑：品牌用中性默认值，依赖扫描跳过并在结论里注明，其余照跑。

前端构建直接读这份 policy；本地只跑前端时读不到，用默认品牌。

### 收录规则

数据仓 `market/policy.json` 里另有这一组规则：

- `reservedIds`：保留的插件 ID，用来挡住客户端模块名和通用词。
- `bannedRepoIds` / `bannedUsers`：按仓库数字 ID 和作者登录名拉黑，命中的提交直接拒；已收录的条目被拉黑后要先移除，否则构建校验不过。仓库用数字 ID 是因为改名、换主后名字会变。
- `maxZipBytes` / `maxCoverBytes`：插件包与封面的大小上限，超了拒收。
- `keepReleases`：站点上每个插件最多展示几个版本。
- `repoUnreachableDays`：仓库连续失联满这么多天就标 stale 并开 issue 提醒，条目数据沿用上一版。
- `rateLimit`：同一作者在 `windowHours` 小时内提交的 `[submission]` 超过 `maxOpenSubmissionsPerUser` 条就转人工。
