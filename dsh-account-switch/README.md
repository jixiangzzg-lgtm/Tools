# DSH 账号切换

在 DSH 桌面客户端里，用同一套 profile 在多个模型账号之间切换默认模型与凭据。当前已接入：

| 账号 | 供应商 | 协议 | 凭据 |
|---|---|---|---|
| 百炼 | `bailian-tpp`（阿里云 token-plan） | `openai-completions` | `BAILIAN_API_KEY` |
| Codex | `codex-packycode`（packycode） | `openai-responses` | `CODEX_API_KEY` |
| DeepSeek (ttyai) | `deepseek-ttyai`（api.ttyai.cc） | `openai-completions` | `TTYAI_API_KEY` |

配置文件不做复制：Codex 与 DSH 的原始配置全部通过软链接指回原位置，切换只改 `.dsh\profiles\desktop\cordis.patch.yml` 里 `agent-default-model` 指向的供应商与模型。

## 一次性安装

1. 右键 `setup.cmd` →「以管理员身份运行」（或双击后点 UAC 的“是”）。
2. 脚本会创建以下链接，并备份一次初始 profile：

   | 链接 | 指向 |
   |---|---|
   | `links\codex-config.toml` | `%USERPROFILE%\.codex\config.toml` |
   | `links\codex-auth.json` | `%USERPROFILE%\.codex\auth.json` |
   | `links\dsh-credentials.yaml` | `%USERPROFILE%\.dsh\.credentials.yaml` |
   | `links\dsh-profile`（junction） | `%USERPROFILE%\.dsh\profiles\desktop` |

   若系统策略不允许创建文件软链接，会自动回退为目录 junction（`links\codex-home`、`links\dsh-home`），功能等价。

3. 双击 `start.cmd` 打开切换面板（`http://127.0.0.1:17877/`）。

## 日常使用

- 面板按账号显示供应商、模型下拉框、凭据状态和当前默认账号。
- 右上角「＋ 新增账号」可以在页面里登记新的 OpenAI 兼容账号（含拉取模型、可选保存 Key）；「刷新状态」会重新读取 `accounts.json`，手改 JSON 后点一下即可。
- 每张卡片上的「编辑」可以改显示名称、接口地址、协议、模型和 Key（Codex 只能改名称与说明；百炼已按 openai 账号管理，可正常编辑模型）；「删除」会从 `accounts.json` 移除账号、删掉工具生成的供应商块，删的是当前默认账号时会自动切到另一个可用账号，可选同时删除凭据库里的 Key。
- 点「切换到此账号」：
  - 把 `agent-default-model` 的 `provider` / `model` 改成目标账号（可在下拉框里先选模型）；
  - 首次切到某个账号时，在 `llm-pi-ai` 下生成该账号的供应商块（带 `dsh-account-switch: <provider> provider (managed)` 标记）；
  - 切到 Codex 时额外从 `auth.json` 读取 `OPENAI_API_KEY` 写入 `CODEX_API_KEY`；
  - DSH 运行中会自动重载 profile，一般不需要重启客户端。
- 「测试连接」请求端点的 `/models`，只验证 Key 与地址，不消耗对话 token。
- 「刷新模型」只对 Codex 有效：重新拉取网关清单，不改当前默认账号。

命令行等价操作：

```powershell
node switch.mjs status
node switch.mjs switch codex
node switch.mjs switch ttyai deepseek-reasoner
node switch.mjs test ttyai
node switch.mjs models ttyai
node switch.mjs delete ttyai            # 删账号；加 --remove-key 同时删凭据
```

## 新增账号

账号清单只有一个来源：`accounts.json`。可以用面板表单新增，也可以直接编辑 JSON；工具在每次切换、刷新时都重新读取该文件，不需要额外的数据库或导入步骤。

### 方式一：面板新增（推荐）

1. `start.cmd` 打开面板，点右上角「＋ 新增账号」。
2. 填：账号 id、显示名称、供应商名、接口地址、协议。
3. 填 API Key（可选）；点「拉取模型」会用这个 Key 请求 `GET {baseURL}/models` 并自动填入模型列表。
4. 如果这个项目要整体复制到别的机器继续用，勾选「把 Key 同时写进 accounts.json」。
5. 保存后面板刷新出新卡片，选好模型点「切换到此账号」即可。

Key 的去向：

- 不勾选：只写入 `%USERPROFILE%\.dsh\.credentials.yaml` 的 `<ID>_API_KEY`，页面不回显；
- 勾选：同时写入 `accounts.json` 的 `apiKey` 字段（明文），换机器后可自动导入，见下一节。

### 方式二：直接修改 accounts.json

`accounts.json` 是普通 JSON，保存后点面板「刷新状态」即生效（切换时也会重新读取）。一个 OpenAI 兼容账号的最小结构：

```json
{
  "id": "ttyai",
  "label": "DeepSeek (ttyai)",
  "subtitle": "api.ttyai.cc · OpenAI 兼容",
  "provider": "deepseek-ttyai",
  "kind": "openai",
  "baseURL": "https://api.ttyai.cc/v1",
  "api": "openai-completions",
  "credentialRef": "TTYAI_API_KEY",
  "model": "deepseek-chat",
  "models": [
    { "id": "deepseek-chat", "contextWindow": 131072, "maxTokens": 8192 },
    { "id": "deepseek-reasoner", "contextWindow": 131072, "maxTokens": 65536 }
  ]
}
```

| 字段 | 说明 |
|---|---|
| `id` | 账号短名，切换命令和 URL 用；小写字母/数字/连字符 |
| `provider` | 写进 DSH profile 的供应商 key，需唯一 |
| `kind` | `openai`（静态端点，可编辑）/ `native`（旧版 profile 手工维护）/ `codex`（读 Codex 配置） |
| `baseURL` / `api` | 接口地址与协议：`openai-completions` 或 `openai-responses` |
| `credentialRef` | 凭据库里的引用名，默认 `<ID>_API_KEY` |
| `model` / `models` | 默认模型与全部模型；`models` 可写字符串或带 `contextWindow` / `maxTokens` / `reasoningEfforts` 的对象 |
| `apiKey` | **可选**，明文 Key；存在时切换会把它导入本机凭据库，便于整体迁移 |
| `accent` | 面板卡片颜色，可省略 |

> 手改 JSON 后如果面板报错，先检查逗号/引号；工具每次写入都会自动备份到 `data\backups\`，并统一格式。

### 迁移到另一台机器

1. 把整个 `dsh-account-switch` 目录复制过去（`links\` 里的旧链接会指向原机器，不用手工清理）。
2. 目标机器装好 DSH；**不需要安装 Codex**——`setup.ps1` 会检测 `.codex`，不存在就跳过 codex 链接，只建 DSH 的链接。
3. 右键 `setup.cmd` 以管理员运行（或 `setup.ps1 -NoElevate`），重建 `links\`。
4. 打开面板切到目标账号：
   - 账号里存了 `apiKey`：切换时自动写入新机器的凭据库；
   - 没存：先执行 `set-key` 写入 Key，再切换。
5. `data\state.json`、`data\backups\` 可原样带走，不影响使用。

> `apiKey` 是明文。带 Key 的目录不要提交到公开仓库、不要放到共享目录；不需要迁移时建议不勾选保存。

### 修改账号

面板卡片上的「编辑」复用同一个表单，`id` 不可改：

- **openai 账号**：可改显示名称、副标题、供应商名、接口地址、协议、模型列表、Key。
  - 改的若是当前默认账号，会立即重写 profile 里的供应商块并更新默认模型；
  - 已有模型的 `contextWindow` / `maxTokens` 会按 id 保留；新增模型才套用表单里的全局值；
  - Key 留空表示不修改；填了新 Key 会写入凭据库，勾选则同时存进 `accounts.json`；
  - 「拉取模型」在编辑模式下直接使用凭据库里的 Key（Key 输入框可留空），拉取后点「保存修改」生效；新增账号仍需先填 Key；
  - 百炼的 `/models` 会返回 25 个模型，其中含图片/音频/视频等非对话模型，按需删除对应行；
  - 供应商名改成新值时，旧的受管块会被移除，新块在保存时（当前账号）或下次切换时生成。
- **codex 账号**：只能改显示名称与副标题，其余字段禁用；地址/模型请改 `.codex\config.toml`。

### 删除账号

面板卡片上的「删除」（或 `node switch.mjs delete <id> [--remove-key]`）会：

- 从 `accounts.json` 删除条目并备份原文件；
- 删除工具生成的供应商块（带 `dsh-account-switch` 标记的 codex / openai 账号）；
- 删除的是当前默认账号时，自动切到另一个**已在 profile 中有供应商块**的账号；如果其它账号都还没生成过块，会拒绝并提示先切换一次；
- `kind: "native"` 的供应商块由 profile 手工维护，不会自动删除，只给提示；
- 默认**保留**凭据库里的 Key，避免误删；勾选「同时删除凭据库中的 Key」或加 `--remove-key` 才会删除；
- 至少保留一个账号，最后一个不能删。

## 模型清单

Codex 侧由脚本从网关 `GET /models` 自动发现（缓存在 `data\models-cache.json`）：

`gpt-6-sol`、`gpt-6.2-sol`、`gpt-6.1-sol`、`gpt-6.2-astra`、`gpt-6-astra`、`gpt-6.1-terra`、`gpt-5.6-sol`；`codex-auto-review` 是内部审阅模型，默认排除。

ttyai 侧当前为 `deepseek-v4-pro`、`deepseek-v4.1-flash`；上下文/输出上限按账号里的 `contextWindow` / `maxTokens` 声明，如果端点能力不同，改 `accounts.json` 对应字段即可。

## 模型指纹验证（tools/verify-model.mjs）

用来判断两个账号上的同名模型是否“同一个东西”：比较 tokenizer 计数、确定性输出、固定前缀、logprobs 支持情况。默认对比 `ttyai` 与 `bailian` 的同名模型。

```powershell
# 默认：两个账号模型列表的交集
node tools/verify-model.mjs

# 只测指定模型
node tools/verify-model.mjs --models deepseek-v4-pro,deepseek-v4.1-flash

# 换账号、输出 JSON 报告
node tools/verify-model.mjs --a ttyai --b bailian --models deepseek-v4-pro --json report.json

# 跳过 logprobs / system prompt 探测，只跑 tokenizer + 确定性题
node tools/verify-model.mjs --quick
```

判读方式：

- **tokenizer 差值恒定**：同一 tokenizer；差值为 0 表示请求模板也一致，非 0 表示其中一侧有固定 token 前缀（system prompt / 模板差异）。
- **差值随文本乱跳**：疑似不同 tokenizer / 模型家族，基本可以判定“换皮”。
- **确定性题逐字一致率高**：同版本、同权重的可能性大；只差个别开放题通常是提示词/采样差异。
- **logprobs 两边都支持**：可进一步比 top-k 概率分布，这是最硬的文本侧证据。

说明：

- 验证统一走 `/chat/completions`（即使账号配置为 `openai-responses`），两个端点都支持；输出会打印账号实际协议。
- 只读取本机 DSH 凭据库，不打印 Key；`--json` 报告只含模型输出和计数。
- 脚本默认 IPv4 优先；ttyai 走 Cloudflare，遇到偶发连接重置会自动重试 3 次。直连不通时可配合 `HTTPS_PROXY` + `node --use-env-proxy`。
- 百炼本身也是第三方托管，不是 DeepSeek 官方 API；严格基准应拿官方 Key 对照。量化/权重替换无法仅靠文本判定。

## 原理与边界

- **DSH 不能运行 Codex 客户端本身。** 这里做的是复用 Codex 配置里的第三方 OpenAI 兼容端点和 Key，把它的模型作为 DSH 的一个模型供应商接进来。
- 各供应商始终并存，切换只改默认项，不删除任何账号，也不改动其它账号的 Key。
- 已打开的会话如果手动选过模型，会继续用会话内的模型；新建会话使用新的默认值。
- 凭据只由本地脚本读取，页面只显示“已配置/缺失”，不显示内容。
- 每次切换前把 `cordis.patch.yml` 和凭据库备份到 `data\backups`（各保留最近 20 份）。

## 目录结构

```
dsh-account-switch\
  accounts.json          账号与供应商定义（新增账号改这里）
  setup.cmd / setup.ps1  一次性安装（管理员）
  start.cmd              启动面板
  server.mjs             本地服务（127.0.0.1:17877）
  switch.mjs             命令行入口（status/switch/sync/test/models/set-key）
  lib\switch-core.mjs    解析、改写配置、导入凭据
  tools\verify-model.mjs 模型指纹验证（tokenizer/确定性输出/logprobs）
  web\index.html         切换面板
  links\                 指向来源的软链接/junction
  data\state.json        每个账号最近使用的模型
  data\backups\          配置备份
```

## 回滚

- 恢复初始 profile：把 `data\backups\cordis.patch.yml.initial.bak` 覆盖回 `.dsh\profiles\desktop\cordis.patch.yml`。
- 移除某个受管账号：编辑 profile，删掉 `# >>> dsh-account-switch: <provider> provider (managed) >>>` 到对应 `<<<` 之间的整段；再从 `accounts.json` 删除条目。
- 彻底移除工具：删除本目录即可；删除软链接不影响 `.codex`、`.dsh` 里的原始文件。

## 常见问题

- **面板显示“尚未完成初始化”**：还没运行 `setup.cmd`，或 DSH 链接被删除；重新运行一次即可（幂等）。
- **换机器后 Codex 卡片显示“未找到 Codex 配置”**：正常，目标机器没装 Codex 时只跳过 codex 账号，其它账号照常可用。
- **新增账号后切过去报 `MISSING_CREDENTIAL`**：Key 没进新机器的凭据库。若账号里有 `apiKey`，再切一次会自动导入；否则执行 `set-key`。
- **手改 accounts.json 后没变化**：JSON 语法错误或没点「刷新状态」；面板保存时会提示具体错误。
- **删除当前账号时报 `NO_READY_FALLBACK`**：其它账号还没在 profile 里生成过供应商块；先切换到其中一个账号（生成块），再回来删除。
- **删除旧 native 账号后它的模型还在列表里**：native 的供应商块由 profile 手工维护，工具不自动删；需要手动移除对应 provider 段。
- **双击 start.cmd 没有打开浏览器**：本机默认 http 关联指向已不存在的 `2345Explorer.exe`，面板会自动回退到 Chrome/Edge；也可手动访问 `http://127.0.0.1:17877/`。
- **不想弹 UAC**：`powershell -NoProfile -ExecutionPolicy Bypass -File setup.ps1 -NoElevate`，无软链接权限时自动回退 junction。
- **新账号切换后报 `MISSING_CREDENTIAL`**：Key 没写进真实凭据库，重新执行 `set-key`；确认 `links\dsh-credentials.yaml` 仍是软链接。
- **新账号测试连接 401**：Key 失效或该端点要求其它鉴权头；404 表示端点不提供 `/models`，不代表对话不可用。
- **模型列表里没有新账号**：先切一次触发写入，再刷新 DSH 模型或重开会话；个别版本需重启客户端。
- **改了配置但 DSH 没反应**：检查 `links\dsh-credentials.yaml` 是否还是软链接（面板会标红提示），重新运行 `setup.cmd` 修复。