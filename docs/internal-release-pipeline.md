# 内部发布流水线（Internal Release Pipeline）

面向 fork `ymichaelson/orca` 的自动发布流水线：上游 `stablyai/orca` 发布新 release 后，自动拉取最新 tag、按内容锚点打内部补丁、编译 Windows x64 安装包、按证书情况签名、在 fork 发布 `internal-v<version>`，并更新 `LAST_UPSTREAM_TAG`。不锁定任何上游版本号、asar 哈希、chunk 文件名或固定命中次数。

## 文件

| 路径 | 作用 |
| --- | --- |
| `.github/workflows/internal-release.yml` | 定时/手动触发的发布流水线 |
| `scripts/internal/patch-orca-internal.mjs` | 版本无关的内容锚点补丁器，支持 `--check` 干跑 |
| `scripts/internal/verify-packaged-build.mjs` | 打包后校验：产物、`latest.yml`、`app-update.yml`、`app.asar` 内 origin |
| `scripts/internal/launch-orca-internal.ps1` | 内部客户端启动器（PowerShell） |
| `scripts/internal/launch-orca-internal.cmd` | 内部客户端启动器（cmd 包装） |

## 触发

- `schedule`：每 30 分钟调用 `GET https://api.github.com/repos/stablyai/orca/releases/latest`。
- `workflow_dispatch`：
  - `tag`：可选上游 tag（如 `v1.4.327`），留空取 latest。
  - `force`：即使 fork 已有 `internal-v<version>` 或 `LAST_UPSTREAM_TAG` 相同也强制重建/重发。

## Job 流程

### 1. `resolve`（ubuntu-latest）

- 取上游 latest release 或手动 tag，校验 `vX.Y.Z` 形状且不是 draft。
- `version = tag 去掉前缀 v`，`release_tag = internal-v<version>`。
- 若 fork 已有该 release，或仓库变量 `LAST_UPSTREAM_TAG == tag`，且未 `force`，则 `should_build=false` 跳过。
- 校验仓库变量 `INTERNAL_ORIGIN` 已配置（否则在进入昂贵构建前失败）。

### 2. `build`（windows-2022）

> 上游 `release-cut.yml` 注释说明 `windows-latest` 曾切到 VS 18 导致 node-gyp 识别失败，上游 release 分支固定 `windows-2022`，本流水线跟随。

1. checkout 上游 release tag 到仓库根目录。
2. 将本 fork 的 `scripts/internal/` 复制到 `$RUNNER_TEMP/internal-pipeline`（随后删除 `.internal-pipeline` 检出目录，避免被打进 `app.asar`）。
3. 运行补丁器（`--check` 不是这里用的，构建时直接写入源码），带 `--origin $INTERNAL_ORIGIN`、`--publish-owner`、`--publish-repo`、可选 `--publisher`、无证书时 `--unsigned`。
4. 有 `WIN_CERT_PFX_BASE64` 时解码到 `$RUNNER_TEMP/win-cert.pfx`，设置 `CSC_LINK`；`CSC_KEY_PASSWORD` 来自 `WIN_CERT_PASSWORD`。
5. `pnpm install --frozen-lockfile --ignore-scripts` → `build:packages` → `prepare-native-runtime`（Electron）→ 安装 mobile 依赖 → 预编译 Windows Rust helpers → 可选构建 Bun AOT runtime → `pnpm run build:release`。
6. `electron-builder --config config/electron-builder.config.cjs --win --publish never`，产物在 `dist/`：
   - `orca-windows-setup.exe`
   - `orca-windows-setup.exe.blockmap`
   - `latest.yml`
7. 运行 `verify-packaged-build.mjs` 检查版本、体积、`app-update.yml` 指向 fork、`app.asar` 内包含内部 origin 且 renderer 无残留 `app.orca.dev` 分享链接。
8. 上传构建产物和补丁诊断（`patch-report.md`、`patch-output.log`，即使失败也上传）。

不照搬上游的 SignPath、R2 镜像、发布步骤；`--publish never` 确保构建 job 不发布。

### 3. `publish`（ubuntu-latest）

- 下载 `dist` 三个产物并校验 `latest.yml` 的 `version`。
- `gh release create internal-v<version>`（已存在则 `gh release upload --clobber` + 更新说明）上传安装包、blockmap、`latest.yml`。
- 校验 release 资产齐全后，尝试 `gh variable set LAST_UPSTREAM_TAG`：优先使用可选 secret `INTERNAL_RELEASE_TOKEN`，未配置时回退 `GITHUB_TOKEN`；该步骤 `continue-on-error` 且显式捕获失败，变量更新失败不会让已发布的 release 判为失败。

### 4. `report-failure`（ubuntu-latest）

当 `build` 或 `publish` 失败且本轮需要构建时：

- 下载 `internal-patch-diagnostics-<version>` 工件（存在则附在失败报告中）。
- 先把运行链接、build/publish 结果、补丁报告和补丁日志尾部写入 `GITHUB_STEP_SUMMARY`，保证失败信息始终可见。
- 再检查仓库 `has_issues`：issues 已禁用则跳过 issue 创建；启用时创建/更新 label 为 `internal-release-failure` 的 issue，同一 tag 已有 open issue 则更新正文，避免每 30 分钟重复刷屏。
- issue 步骤 `continue-on-error`，创建/更新失败只输出 warning，不掩盖原始 build/publish 失败原因。

失败时不会创建/更新 release，也不会更新 `LAST_UPSTREAM_TAG`。

## 补丁方案

补丁器只做源码级内容锚点改写，所有规则按顺序尝试多个候选锚点/正则；优先精确锚点，失败后尝试降级匹配（报告中标记 `fallback` 并给出警告）；全部失败则整体失败。补丁先在内存中计算并校验，全部通过才写文件，绝不产出半补丁产物。

| 补丁点（role） | 目标文件（动态扫描） | 改写内容 | 主锚点 / 降级锚点 |
| --- | --- | --- | --- |
| `artifact-origin` | `src/main/artifacts/artifact-cloud-config.ts` | 默认 artifact URL 改为内部 origin；`firstParty` 白名单允许内部 origin | `PRODUCTION_ARTIFACTS_API_URL = ...` / 任意 `*ARTIFACT*URL` 常量 / `share.onorca.dev` 字面量；`firstParty = ...` 前缀 / `if (!firstParty && !loopback)` 条件 |
| `download-origin` | `src/main/**/*.ts` 中含 `storage.googleapis.com` 的文件 | `['https://storage.googleapis.com']` 数组追加内部 origin | 数组字面量 / 带 `origins` 上下文的字符串字面量 |
| `share-link-parser` | `src/shared/skills/sharing/skill-share-link.ts` | 解析分享链接时允许内部 origin（且 URL 不带凭据） | `if (!SET.has(url.hostname) && !developmentHost)` / `SET.has(url.hostname)` 表达式 / 默认端口时追加 hostname |
| `share-link-examples` | `src/renderer/**/*.{ts,tsx}` 中含 `app.orca.dev` 的文件 | `https://app.orca.dev/(skills|bots)/share/` 前缀替换为内部 origin | 精确分享前缀 / 分享相关文件里的 `https://app.orca.dev/` |
| `build-config` | `config/electron-builder.config.cjs` | `publish.owner/repo` 指向 fork；移除 SignPath `signtoolOptions.sign` hook；按配置写 `publisherName`；无证书时写 `verifyUpdateCodeSignature: false` | `publish` 对象块 / 全局 `owner: 'stablyai'`；`signtoolOptions` 块 / `win` 块 |

补丁器不依赖固定命中次数：每个锚点至少命中一次即可，命中多个文件/多处会全部改写（例如上游新增了分享示例文件时也会被扫描到）。若上游结构变化导致锚点失配，补丁器以非零退出并在 `patch-report.md` 中输出：

- 失败的 role / anchor / 文件；
- 期望的正则或锚点；
- 文件中实际匹配到的提示行或文件头若干行。

运行方式：

```bash
# 干跑：只匹配和校验，不写文件
node scripts/internal/patch-orca-internal.mjs \
  --repo /path/to/upstream/orca \
  --origin https://cloud.corp.example \
  --check \
  --report /tmp/patch-report.md

# 实际应用（流水线使用）
node scripts/internal/patch-orca-internal.mjs \
  --repo /path/to/upstream/orca \
  --origin https://cloud.corp.example \
  --publish-owner ymichaelson \
  --publish-repo orca \
  --publisher "Your Publisher Name" \
  --report /tmp/patch-report.md

# 无证书构建
node scripts/internal/patch-orca-internal.mjs ... --unsigned
```

`--check` 也会对可被 `node --check` 解析的改写文件（目前是 `config/electron-builder.config.cjs`）做语法检查；TS/TSX 源码由后续 `pnpm run build:release` 编译校验。补丁器自身和校验脚本也可单独 `node --check`。

### 环境变量覆盖的点（不打补丁）

以下继续由启动脚本通过环境变量提供，不写死到代码：

- `ORCA_CLOUD_API_URL`、`ORCA_CLOUD_AUTH_URL`
- `ORCA_ARTIFACTS_API_URL`
- `ORCA_CONNECTOR_URL`
- `ORCA_RELAY_URL`
- `ORCA_PUSH_GATEWAY_URL`
- `ORCA_SKILL_PACKAGE_DOWNLOAD_ORIGINS`

未保留原脚本的可选 `profile guard`、`native login`、`connector` 强制校验补丁；当前依赖启动脚本设置 `--user-data-dir` 和上述环境变量隔离。需要 fail-fast 时可后续在补丁器新增规则。

## 需要 owner 配置的仓库变量 / Secrets

在 fork `ymichaelson/orca` → Settings → Secrets and variables → Actions：

| 名称 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `INTERNAL_ORIGIN` | Variable | 是 | 内部 Orca Cloud origin，例如 `https://cloud.corp.example`（只接受 HTTPS origin，不带路径/凭据/查询参数）。构建时注入源码，同时启动脚本用它设置所有 `ORCA_*_URL`。 |
| `WIN_CERT_PFX_BASE64` | Secret | 否 | 代码签名证书 `.pfx` 的 base64。未配置时跳过签名，仍产出未签名安装包。 |
| `WIN_CERT_PASSWORD` | Secret | 否 | `.pfx` 密码；与 `WIN_CERT_PFX_BASE64` 配对。 |
| `WIN_PUBLISHER_NAME` | Variable 或 Secret | 建议 | 写入 `electron-builder` 的 `win.signtoolOptions.publisherName`，必须与证书 Subject 的发布者名称一致，否则 `electron-updater` 会拒更新。未配置时保留上游默认值（签名构建需特别确认）。 |
| `LAST_UPSTREAM_TAG` | Variable | 自动维护 | 发布成功后由流水线尝试用 `gh variable set` 更新；也可提前手动创建。 |
| `INTERNAL_RELEASE_TOKEN` | Secret | 否 | 可选 PAT/GitHub App token，用于更新 `LAST_UPSTREAM_TAG` 变量；`GITHUB_TOKEN` 无权限写 Actions variables。未配置时变量更新步骤会回退 `GITHUB_TOKEN` 并 non-fatal 跳过失败。 |

权限与设置：

- 仓库 Actions 已启用。
- Workflow 声明 `permissions: contents: write, issues: write, actions: write`；`publish` job 需要 `contents: write` 建 release，`actions: write` 尝试更新 `LAST_UPSTREAM_TAG`，`report-failure` 需要 `issues: write` 和 `actions: read`。
- `GITHUB_TOKEN` 不能写 Actions variables（实测 `HTTP 403: Resource not accessible by integration`）；配置 `INTERNAL_RELEASE_TOKEN` 才能持久化 `LAST_UPSTREAM_TAG`。未配置时变量更新步骤 non-fatal，`resolve` 仍通过 fork 是否已有 `internal-v<version>` release 去重。
- 若 fork 关闭了 Issues，`report-failure` 会跳过 issue 创建，失败信息仍写入 `GITHUB_STEP_SUMMARY`。
- 不要提交任何证书或密钥到仓库；所有证书只放 Secrets。

### 签名行为

- 配置了 `WIN_CERT_PFX_BASE64`：
  - 解码到 `$RUNNER_TEMP/win-cert.pfx`，通过 `CSC_LINK` / `CSC_KEY_PASSWORD` 交给 electron-builder 默认 signtool 签名。
  - 补丁器移除上游 `signtoolOptions.sign = signWindowsUninstallerViaSignPath`（该 hook 会替代默认 signtool；不移除会导致证书存在也不签名）。
  - `publisherName` 使用 `WIN_PUBLISHER_NAME`（若配置）。
- 未配置证书：
  - 传 `--unsigned`，补丁器在 `win` 配置中写 `verifyUpdateCodeSignature: false`，避免未签名构建被 electron-updater 拒更新。
  - 安装包正常产出，但 Windows SmartScreen 可能提示未签名。

## 内部启动脚本

`scripts/internal/launch-orca-internal.cmd` / `launch-orca-internal.ps1`：

```bat
set ORCA_INTERNAL_ORIGIN=https://cloud.corp.example
scripts\internal\launch-orca-internal.cmd
```

或：

```powershell
.\scripts\internal\launch-orca-internal.ps1 -Origin https://cloud.corp.example -ExePath "$env:LOCALAPPDATA\Programs\Orca\Orca.exe"
```

脚本会：

- 校验并规范化 origin；
- 以 `SHA256(origin)` 前 16 位作为独立 profile 目录名：`%LOCALAPPDATA%\OrcaInternal\<hash>`，写入 `.internal-origin` 标记防止串用；
- 设置 `ORCA_CLOUD_API_URL`、`ORCA_CLOUD_AUTH_URL`、`ORCA_ARTIFACTS_API_URL`、`ORCA_CONNECTOR_URL`、`ORCA_RELAY_URL`、`ORCA_PUSH_GATEWAY_URL`、`ORCA_SKILL_PACKAGE_DOWNLOAD_ORIGINS`；
- 用 `Orca.exe --user-data-dir=<profile>` 启动（可用 `-WhatIf` 只打印配置）。

## 失败处理

1. **锚点失配**：`build` job 在补丁步骤失败，不写任何半成品文件；后续构建/发布步骤跳过；诊断工件上传；`report-failure` 写入 step summary，并在仓库启用 issues 时创建/更新 issue。
2. **编译/打包/校验失败**：同上，不发布、不更新变量。
3. **发布失败**：不更新 `LAST_UPSTREAM_TAG`（若 release 已建了一半，下次运行 `resolve` 会因 release 存在而跳过；可用 `workflow_dispatch` + `force=true` 重跑覆盖资产）。
4. **人工重跑**：`workflow_dispatch` 指定 `tag`（默认 latest），必要时 `force=true`。
5. **上游锚点漂移修复**：根据 step summary 或 issue 中 `patch-report.md` 的 role/file/expected/actual 更新 `scripts/internal/patch-orca-internal.mjs` 的候选锚点后重跑。
6. **Issues 被禁用**：`report-failure` 跳过 issue 创建，失败详情仍写入 `GITHUB_STEP_SUMMARY`，不覆盖原始失败原因。

## 本地验证

```bash
# 1. 脚本语法
node --check scripts/internal/patch-orca-internal.mjs
node --check scripts/internal/verify-packaged-build.mjs

# 2. 对当前/上游源码干跑
node scripts/internal/patch-orca-internal.mjs --repo . --origin https://cloud.corp.example --check

# 3. 对指定上游 tag 干跑（示例）
rm -rf /tmp/orca-upstream && mkdir -p /tmp/orca-upstream
git archive v1.4.327 package.json src config | tar -x -C /tmp/orca-upstream
node scripts/internal/patch-orca-internal.mjs --repo /tmp/orca-upstream --origin https://cloud.corp.example --check

# 4. YAML 语法
python -c "import yaml; yaml.safe_load(open('.github/workflows/internal-release.yml', encoding='utf-8'))"
```

本地无法验证真实 Windows 构建、证书签名和 GitHub Release 上传；这些需要 push 后在 fork Actions 中跑 `workflow_dispatch` 验证。

## 遗留风险 / 待确认

- 真实 Windows 构建/签名/发布尚未本地验证；首次运行建议先用 `workflow_dispatch` 指定已知 tag（如 `v1.4.327`）观察。
- `INTERNAL_ORIGIN`、`WIN_PUBLISHER_NAME`、证书内容由 owner 提供；当前文档中的 `https://cloud.corp.example` 只是示例占位符。
- 未签名回退会关闭 `verifyUpdateCodeSignature`；正式分发建议配置证书与匹配的 `WIN_PUBLISHER_NAME`。
- `GITHUB_TOKEN` 不能写仓库变量；需配置 `INTERNAL_RELEASE_TOKEN`（PAT/GitHub App）才能更新 `LAST_UPSTREAM_TAG`。未配置时变量更新步骤 non-fatal，去重依赖已存在的 `internal-v<version>` release。
- 上游若重构 `artifact-cloud-config.ts`、`skill-share-link.ts`、下载源或 `electron-builder.config.cjs` 结构，补丁器会失败并写入 step summary（启用 issues 时同时生成 issue）；需要按报告更新候选锚点（这是有意的 fail-fast 设计）。
- 补丁器对 `.tsx` 文件无法运行 `node --check`（Node 不解析 JSX），由构建阶段类型检查/编译兜底。
- 未移植原脚本的 `profile guard`、`native login`、`connector` 强制校验；如需要更严格的隔离/防误用，可后续补充为可选补丁规则。
- 打包步骤要求 Bun AOT runtime（`config/bundled-bun-aot-runtime.cjs` 存在时 `ORCA_REQUIRE_BUNDLED_BUN_AOT_RUNTIME=1`），与上游 release-cut 对齐；若上游 `build-bun-aot-runtime-asset` 失败会终止发布。
- 未运行上游的 `qualified-orcad-template` 跨平台资格化 job，因此安装包不携带 `orcad-template`（`ORCA_REQUIRE_ORCAD_TEMPLATE` 未开启，electron-builder 会跳过该资源）；需要 orcad 远程部署模板时需额外接入上游模板工作流。
