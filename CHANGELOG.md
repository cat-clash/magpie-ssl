## 0.2.0 — 2026-12-02

### 文档

- 安装命令从本地路径改为 `magpie plugin add github:cat-clash/magpie-ssl`：本地路径安装的目录会被 magpie 清空（实测事故），且他人 clone 不到
- 新增「同一后端的其他 provider」互链表：四个插件共用 lightai 后端与额度池，可同时安装


**新增：四个产品线入口（agent 维度）**

对照实验推翻了一个旧判断：`服务繁忙` 是「查不到 agent」的通用回答（瞎编的名字也这么答），
不能当「产品线存在但未激活」的证据。据此重扫 92 个候选名，确认 lightai 后端只有 4 个可用 agent：

| `name=` | 产品 | 实测 |
|---|---|---|
| `ssl` | 轻量应用服务器（主产品线） | 真实正文 |
| `orcaterm` | 遨驰终端 | 真实正文 |
| `cvm` | 云服务器 | 真实正文 |
| `ssl` | SSL 证书 | 真实正文 |

用法（经 magpie 网关）：模型 id 加 agent 前缀 `lighthouse/cvm/kimi-k3` / `lighthouse/ssl/glm-5.3` / `lighthouse/orcaterm/hy3`；
缺省仍是 `ssl`。⚠ 网关按 provider/model 切分，裸前缀 `cvm/kimi-k3` 会被当成 provider `cvm` 拒绝；
直连插件才认裸前缀。
会话 id 尾缀随 agent 变；额度是账号级单池（4 入口共享 1000 次/月），切入口不省额度，
但限流撞墙时换入口能立刻再打。

实现要点：

- `context.mjs` 新增 `AGENTS` / `DEFAULT_AGENT` / `splitAgentModel()` / `agentFor()` / `chatUrlFor()`
- `loader.mjs` 的 agent 从**原始** model 解析（`prepareChat` 会剥掉前缀，顺序反了就永远命中默认）
- 会话按 `<账号>:<agent>:<session>` 分桶，不同入口不串上下文
- `SSL_AGENT` 环境变量全局覆盖（README 6.5 节 + 第 7 节表格）
- mock 端到端验证：4 个前缀各自路由到正确的 `name=`、`cid` 尾缀、归一模型 id

## 0.1.1 — 2026-12-02

**`kimi-k3` 澄清：不是不可用，是连接层抖动**

0.1.0 发布时把它标成「未验证，可能不可用」——依据是两次探测都 `fetch failed`。0.1.1 复测推翻了那个判断：

| 探测 | 结果 |
|---|---|
| `name=lighthouse` + `kimi-k3` 第 1 次 | ✅ 真实正文 7.8s |
| 同账号 `name=orcaterm` 对照组 | ✅ 真实正文 13.5s |
| `name=lighthouse` + `kimi-k3` 第 2 次 | ✅ 真实正文 30.7s |
| `name=lighthouse` + `kimi-k3` 第 3 次 | ✅ 真实正文 22.6s |

**结论：9 个模型全部可用。** 当初的 `fetch failed` 只说明「这次没连上」，不说明「这条路不存在」。

同步改动：

- README 第 2 节：8 个可用 → **9 个全部可用**，并记录这轮的复测数据与「别把 fetch failed 当不存在」的教训
- README「已知边界」第 1 条：从「未验证」改为「0.1.1 复测确认」
- `check.mjs` 的断言**反向**：从「README 必须标未验证」改为「提到 kimi-k3 的行不许再有未验证标注」
  —— 文档比实测保守同样是漂移，一样会误导人

验证：`node --test` 225/225、`node scripts/check.mjs` 83/83。

# 变更历史

本仓库是独立实现，版本号从 `0.1.0` 起。
协议层结论（SSE 三套正文、429 信封、直连传输）的来源与实测记录见各版本条目，
不复制任何其他仓库的文档 —— 实测结论只在对应的产品线下有效。

---

## 0.1.0 — 2026-12-02

**初始版本：腾讯云 lightai 共用后端的 `ssl` 产品线独立 provider 插件。**

背景：腾讯云的 AI 对话后端是**多产品共用**的一个端点 ——
`POST https://lightai.cloud.tencent.com/assistant/chat?name=<产品线>&mode=0&csrfCode=<djb2(skey)>&sseresume=true`。
`name=orcaterm` 是遨驰终端，`name=lighthouse` 是轻量应用服务器（实测返回真实 SSE 正文）。
鉴权、请求体、SSE 帧、模型目录（`TokenHub/*` + `Hunyuan3/*`）两边一致，所以这是一次
**身份改造**，不是重写协议。

### 改了什么

- **产品线参数**：`CHAT_URL` 的 `name=orcaterm` → `name=lighthouse`；
  `newConversationId()` 的后缀 `-orcaterm` → `-ssl`（后缀与 `name=` 必须指向同一产品线，
  服务端靠它归集会话配额与风控）。
- **身份**：npm 包名 `magpie-ssl`；provider id `ssl`；
  卡片显示名「腾讯云 SSL 证书 AI TENCENT」；入口导出函数 `LighthouseAuthPlugin`。
- **环境变量前缀**：`ORCATERM_*` → `SSL_*`（共 10 个：`TOOLS_BRIDGE` / `MIN_INTERVAL_MS` /
  `REFRESH_LEAD_MS` / `TRANSPORT` / `DIRECT_FETCH` / `CONTEXT_TOKENS` / `LOGIN_MODE` /
  `STATE_DIR` / `TRIM_CHARS` / `DEBUG_FILE`）。
- **运行时状态目录**：`~/.magpie-orcaterm` → `~/.magpie-ssl`（传输偏好、DNS 缓存、
  隔离浏览器 profile 都在这里，两个插件同时装时互不覆盖）。
- **账号身份**：`uid` 前缀 `uin:<uin>` → `ssl:uin:<uin>`；账号展示名 `OrcaTerm·…` →
  `SSL AI·…`。理由是 `uid` 是宿主认账号的主键：两个插件共用一个控制台账号时，
  同前缀会让它们互相盖掉。
- **错误前缀**：`OrcaTerm:` → `Lighthouse AI:`（两个前缀都认，不会叠成两串）。
- **占位 apiKey**：`"orcaterm"` → `"ssl"`（上游不读它，但宿主契约要求非空）。
- **文档**：`README.md` / `registry-entry.json` 按 lighthouse 重写；`CHANGELOG.md` 重写；
  **删除 `SPEC.md` 与 `INTEGRATION.md`** —— 那两份是 orcaterm 时期的设计文档，
  留着会被当成当前产品线的结论。源码注释里的 `SPEC §n` 引用保留为出处编号，README 第 11 节说明了这一点。
- **自检**：`scripts/check.mjs` 的 provider id / 包名 / env 前缀 / registry providers 断言同步；
  原来那段「五个参考反代仓库清单」（`lyp0709` / `hey7195` / `ZFXing-lite` / `JoneMini` / `hg1048596-pixel`）
  删掉 —— 那是 orcaterm 时期对别的产品线做考古的索引，本仓库没沿用它们的代码；
  改为两条真正影响用户的断言：**文档不出现「承袭自其他仓库」的自称**、**`kimi-k3` 的「未验证」标注在不在**。

### 刻意没改（并说明原因）

- **`x-orcaterm-*` 响应头名**（`X-OrcaTerm-Action` / `-Bridge` / `-Unsupported-Tools`）：
  它读的是上游回的 `x-orcaterm-action`，是共用后端的头名，不是本插件标识。改名要同步
  `src/wire.mjs`、`src/hooks/loader.mjs` 与一批测试，收益为零（客户端本来就靠这两个名字兼容）。
- **`csrfCode` 算法、SSE 三套正文解析、错误信封判定、图片/`files[]` 信封、节流与直连传输**：
  协议层原样沿用。
- **额度 / OAuth 换票域名**（`api.orcaterm.cloud.tencent.com` / `orcaterm.com`）：
  lighthouse 是否有自己的产品域名未实测，猜一个只会让额度静默不可用。
- **模型表 9 条**：模型目录两边一致，删条要同步改 `check.mjs` 的「模型数 = 9」硬断言，
  不如不动；可用性差异写在 README 里。

### 实测（本仓库）

- `node --test --test-force-exit`：225 / 225 通过。
- `node scripts/check.mjs`：全部通过。
- 入口自检：`LighthouseAuthPlugin` 返回 `auth.provider = lighthouse`，`provider.models()` 9 条。
- **`name=lighthouse` 下的模型可用性**（本次发布时的探测，详见 README 第 2 节）：8 个确认出字
  （deepseek-v4-flash / v4.1-flash / v4-pro、glm-5.3 / glm-5.3-flash / glm-5.2、hy3、hy4-preview）；
  **`kimi-k3` 两次探测都是 `fetch failed`，未验证，可能不可用**。
