# npm 发包

本文是 Hardware JS SDK 发布 npm 包的规则。具体步骤见
[hardware-release](../../.skillshare/skills/hardware-release/SKILL.md)，验证见
[verify](../../.skillshare/skills/verify/SKILL.md)。

## 版本和标签

所有公开包同一个版本，从 `packages/core/package.json` 读取。用 `yarn update-version <version>`
改版本，`yarn check-versions` 检查一致。

| 版本 | 标签 | 从哪个分支发 | 审批 |
| --- | --- | --- | --- |
| 正式版 `X.Y.Z` | `latest` | 只能 `onekey` | environment `npm-publish` 里发起人以外的人批准 |
| 热修复 `X.Y.Z-hotfix[.N]` | 只能 `hotfix` | 只能 `hotfix/*` | 同 `latest`：会进 App 的热更新和 patch 版本 |
| 其他测试版 `X.Y.Z-<字母开头>` | 输入项 `prerelease_dist_tag`，默认 `next` | 任意分支 | 不需要 |

测试版必须是合法的 SemVer，例如 `1.2.12-alpha.10`。测试标签以字母开头，只含字母、数字、
`.`、`_`、`-`，不能是 `latest`、不能是版本范围，`hotfix` 只配热修复版本。常用功能名当标签，
例如 `ok68220`、`v2-compat`。

测试标签可以往回走：并行的测试线和旧版本的热修复会让标签指向更低的版本，发布脚本放行，并在
运行摘要里写一行说明。`latest` 不能往回走。

App 的正式版、热更新和 patch 版只用 `latest` 或 `hotfix` 的 SDK，因为测试版不经过审批。这是约定，
流程不拦截。

公开包是根 `package.json` workspaces 里非 `private` 的包，清单由
[`config.mjs`](../../scripts/npm-publish/config.mjs) 计算。8 个 `hwk-trezor-*` 镜像包是
`private`，打进 SDK 包里，不单独发布。示例应用 `hardware-example` 也是 `private`，不再发布。

## 怎么发

在 GitHub Actions 里对要发的分支点 **Run workflow**，workflow 是 `publish-npm-packages`
（文件 `package-publish.yml`），按需要填 `prerelease_dist_tag`。另一个输入项 `source_run_id`
自动填写，留空。

1. `build` job 读版本、按上表检查分支和标签、跑发包脚本的单元测试、安装依赖、`yarn bootstrap`，
   再用 [`build-npm-tarballs.mjs`](../../scripts/build-npm-tarballs.mjs) 跑 `lerna run build`，
   逐包把源码 commit 写进 `gitHead` 后 `npm pack`，上传 tarball。它只有 `contents: read`，不用缓存。
2. 不在 `onekey` 上时，`relay` job 在 `onekey` 上触发同一个 workflow，传入本次运行编号和标签，
   等它结束，把结果写进这次运行的摘要。发布失败，这次运行也失败。
3. 发 `latest` 或 `hotfix` 时，`onekey` 上先跑 `preflight` job：取回 tarball，用 `--dry-run`
   跑一遍全部检查，不合规的直接拒绝，不用白等审批；这次运行已经有人在 `npm-publish` 里批准过，
   也拒绝。通过后在运行摘要里写明标签和版本、来源运行和分支、发起人、源码 commit、代码对比链接、
   需要谁以外的人批准，并把这批 tarball 的摘要（每个包 `name@version integrity` 排序后的
   SHA-256）作为 job 输出交给 `publish`。代码对比用两点对比（`A..B`），从旧 commit 切出的分支
   少了哪些代码也看得到：`latest` 和现在的 `latest` 比；`X.Y.Z-hotfix.N` 和它修的 `X.Y.Z` 比，
   npm 上没有 `X.Y.Z` 或它没有 `gitHead` 时和现在的 `latest` 比，并写明原因。然后 `approve` job
   等 environment `npm-publish` 的审批，批准后读本次运行的审批记录，作为 job 输出交给 `publish`。
   审批人批准前先看这份摘要里的代码对比。
   转发的运行在研发那次运行的摘要里写一次“等审批”和链接，最多等 350 分钟。
4. `onekey` 上的 `publish` job（environment `npm`）取回 tarball，检查（包括谁批准的、摘要是否和
   `preflight` 的一致）、发布、回查。整个仓库的发布 job 排成一队，一次只跑一个。
5. 只有 `latest` 发布成功后，`create-github-release` job 调用 `github-release.yml` 创建 tag 和
   GitHub Release。只有这个 job 有 `contents: write`。

发布使用 npm Trusted Publishing，仓库里没有 npm token。npm 上每个包只信任一个身份：本仓库、
`package-publish.yml`、environment `npm`，只允许 `npm publish`。environment `npm` 只放行
`onekey`，不设审批人；审批只在 `npm-publish` 上做，它要求另一个人批准，禁止自批。管理员
可以跳过等待，但跳过的人仍不能独自发布：`publish.mjs` 要求发起人以外的人批准（规则 10）。
CI 不能改 dist-tag，`latest` 指错了由 npm 所有者用 2FA 手动改。

## 发布脚本拒绝什么

[`publish.mjs`](../../scripts/npm-publish/publish.mjs) 用发布它的那个 npm 读取 tarball，任何
一条不通过就一个包都不发，并写明包和规则：

1. tarball 来自别的运行，标签却是 `latest`；
2. 版本不是合法 SemVer，或和标签对不上（见上表）；
3. 那次运行不是本仓库里手动触发的；
4. `package.json` 想控制 npm：顶层 `tag`、`private`，或 `publishConfig` 里除 `access: public`
   和 `registry: https://registry.npmjs.org/` 以外的内容；
5. `repository.url` 不是本仓库，或包名不在 `@onekeyfe/` 下；
6. npm 上已有同版本但内容不同（内容相同则跳过，失败后可以重跑）；
7. npm 上已有这个版本，标签却没有指向它（所有标签都适用）：CI 不能移动标签，跳过它会让同一批
   包的标签指向两个版本，要换一个新版本号整批发；npm 上还没有的版本，`latest` 会往回走，或现在
   的 `latest` 的 `gitHead` 比这次的 commit 新（测试标签可以往回走）。现在的 `latest` 不是
   Trusted Publishing 发的就不比较 commit，日志和运行摘要写明没查、原因和包数：切换前的正式版有
   一半从 release 分支发出，不在 `onekey` 的历史里；
8. 有包还没配好 Trusted Publishing，或拿不到 GitHub OIDC token（只有 `--dry-run` 可以跳过）；
9. `gitHead` 不是构建它的那个 commit；
10. `latest`、`hotfix`：构建 tarball 的那次运行（转发时是研发那次运行）的发起人或重跑人是 bot；
    或者 `approve` job 记下的本次运行审批记录里，没有发起人和重跑人以外的人在 `npm-publish` 里
    批准（bot 的批准不算）。GitHub 重跑时只列出当前这次尝试的审批，所以 `publish` 不自己读。
    GitHub 只禁止发起人自批，而转发到 `onekey` 的运行发起人是 `github-actions[bot]`，研发自己
    就能批准自己的 hotfix，所以由脚本读审批记录核对。GitHub 的审批记录不带 tarball，
    来源运行结束前它的别的 job 还能替换 `npm-tarballs`，所以正式发布还要求这批 tarball 的摘要
    和 `preflight` 算的一致，没有摘要也拒绝；`--dry-run`（`preflight`）反过来要求这次运行还没有
    人在 `npm-publish` 里批准过，读不到审批记录也拒绝，本地没有 `GITHUB_TOKEN` 时不查，并写明
    没查；GitHub 重跑时会清空这份列表，这一条只防 GitHub 改成保留。

另外，包把本仓库的另一个包固定在自己的版本上（`dependencies`、`optionalDependencies`、
`peerDependencies`）时，这个版本必须在这批里，或者 npm 上已经有。

发布后每 15 秒回查一次，最多 10 分钟：版本存在、内容一致、发布者是 Trusted Publishing、有
provenance、标签正确、tarball 能下载；测试版不能占 `latest`。

## 失败了怎么办

用 **Re-run failed jobs**，已经发上去、内容相同、标签仍指向它的版本会跳过。转发的测试版，重跑
分支那次运行的失败 job，不要重跑 `onekey` 上的那次。中途别的测试线移动过这个标签，或者想把发过
的版本换到另一个标签，重跑会被规则 7 拒绝：换一个新版本号整批发。

被规则 10 拒绝：bot 发起的，用 **Run workflow** 重新发起（重跑不会改变发起人）。没有别人批准的，
`hotfix` 重跑 `hotfix/*` 分支那次运行的失败 job，`latest` 在 `onekey` 上重新发起，都会重新请求
审批，请另一个审批人批准。审批人不要自己点重跑，请发起人点：重跑的人也算发起人，他的批准
就不算了。

批准后发布失败，在 `onekey` 上那次运行点 **Re-run failed jobs**，不用重新审批：没重跑的
`preflight` 和 `approve` 保留原来的摘要和审批记录，`publish` 照旧放行批准过的那批 tarball（转发的
`hotfix` 重跑分支那次运行也行，会重新请求审批）。**Re-run all jobs** 会重新做全部检查并重新请求
审批，不会被拒绝。摘要对不上（tarball 在 `preflight` 之后被换过）的，重新发起，
重新构建并请求审批。

`latest` 发上去了，GitHub Release 没建出来（`create-github-release` 失败或被跳过）：在 `onekey`
上手动运行 `github-release`，`version` 填刚发的 `X.Y.Z`（不带 `v`），`prerelease` 和 `draft`
不勾。它在检出的 commit 上建 tag `vX.Y.Z`，tag 已存在就沿用。`onekey` 在发版后又有了新提交、
而 tag 还不存在时，先在发版 commit 上建 tag（`npm view @onekeyfe/hd-core@X.Y.Z gitHead`），
否则 tag、release notes 和 Electrum 插件包都会来自更新的代码。

## 旧版本线的热修复

从切换前的 tag（例如 `v1.2.11`）切出的 `hotfix/*` 分支带的是旧 workflow，token 停用后发不了包。
`hotfix/*` 有分支保护，只有名单里的人能建和推，名单由管理员维护。
cherry-pick 发包改动会在 `github-release.yml`、`package-publish.yml` 和 electron-example 的
`package.json` 冲突，改用下面的步骤，从 `onekey` 取发包文件（`.eslintignore` 让
`yarn agent:check` 跳过共用脚本），再补三个 `package.json`：

```bash
git fetch origin
git checkout -b hotfix/1.2.11-<名字> v1.2.11
git checkout origin/onekey -- .eslintignore .github/workflows/package-publish.yml \
  .github/workflows/npm-publish.yml .github/workflows/github-release.yml \
  scripts/build-npm-tarballs.mjs scripts/npm-publish
npm pkg set private=true --json -w packages/connect-examples/electron-example
npm pkg set repository.type=git repository.url=git+https://github.com/OneKeyHQ/hardware-js-sdk.git \
  -w packages/hd-transport -w packages/hd-web-sdk
yarn update-version 1.2.11-hotfix.1 --yes
```

提交前照常跑 `yarn agent:check --profile commit`；它会跑改动过的包的测试，所以先
`yarn bootstrap && yarn build`。提交后对这个分支运行 `publish-npm-packages`，标签固定是
`hotfix`，要发起人以外的人批准。从切换后的 `onekey` 切出的分支不用这样做；切换前切出的旧分支
合并一次 `onekey` 就行。

## 新包

npm 要求包先存在才能建 Trusted Publishing 配置，创建包要 2FA：

1. PR 检查发现 npm 上没有的包名会失败，只写包名和发布它的 workflow。
2. npm 所有者对照 PR 的改动核对包名，在最新的 `onekey` 上运行
   `trust.mjs create <包名> --workflow package-publish.yml`（用法见
   [`trust.mjs`](../../scripts/npm-publish/trust.mjs) 开头的说明；新包还不在 `onekey` 上，所以要
   写明 workflow）。不要从 PR 的日志、评论或
   分支里复制命令，也不要在 PR 分支上运行 `trust.mjs`。它发布占位版本 `0.0.0` 并建好配置。
3. 研发 2 天内从 PR 分支发一次测试版，配置随之激活。

## 检查

`npm-publish-check` 每天运行 [`check.mjs`](../../scripts/npm-publish/check.mjs)：workflow 和
包文件（包括调用方传的 `approval_environment`、`approval_tags` 和配置一致）、每个包在 npm 上
存在、environment `npm` 和 `npm-publish` 的设置（有审批人、禁止自批）、`onekey`
的审批规则，
以及每个包从第一个 Trusted Publishing 版本起，最近 7 天的版本都由它发布。每个 PR 在 `lint`
workflow 里跑单元测试和 `check.mjs --files-only`。
