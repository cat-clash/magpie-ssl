// ⑤ auth.usage —— 账号卡片上的额度窗口
//
// 上游：`POST {CAPI_URL}?action=DescribeUserBillingStatus&t=<seq>`
// 返回 `data.Response.usageStats[]`，**只取 `feature === "hunyuan_ai"`** 那条 ——
// 其余 feature（session_share / secret / storage）是会话共享、密钥、存储，
// 跟「AI 问答」不是一回事，混进去卡片上就会出现对不上的数字。
//
// ⚠⚠ `data` 里**不能有任何字段**：上游对 data 的键做严格校验，多一个键就回
//   `property xxx should not exist`（实测）。所以 body 只发 `{action, data:{}}`，
//   data 恒为空对象 —— 不要顺手把 feature / uin 之类塞进去。
//
// ⚠ 两条凭据链路的上游域名不同（INTEGRATION §1.3）：
//   · oauth（ot_session → JWT，推荐）：`https://orcaterm.com/cgi/api`，cookie 为 `ot_session=<token>`
//   · cookie（uin + skey，旧链路）：`https://api.orcaterm.cloud.tencent.com/cgi/api`，cookie 为 `uin=…; skey=…`
//   打错域名不会报鉴权错，只会「查不到额度」，看起来像接口没数据。
//
// ⚠ 0.3.0 起**钩子不再发网络请求**，直接返回一个「免费」文本窗口：
//   实测（2026-12-02）额度接口走直连时，响应头到了、读 body 时被 socket hang up；错误发生在
//   directRequest resolve 之后，req.on("error") 已被清理 → unhandled 'error' → 插件宿主
//   exit status 1 → 卡片「额度未知」**且 provider 同时不可用**（magpie quota 报
//   "the plugin host is gone"）。这个接口的数字对用户没有决策价值（套餐 1000 次/月，实测
//   计数长期为 0，真实约束是 10 次/分的限流），不值得为它冒宿主崩溃的风险。
//   parseBilling 保留为纯函数（测试在用），下面 billingEndpoint / billingHeaders 也不再被钩子调用。
//
//   钩子返回的是 magpie 的 text 窗口：`{ name, used: 0, remaining: 100, display, text: true }`
//   —— 与 chatbox-bulk / loomy 的写法一致，卡片直接显示 display 文字。**不编任何数字**。

import { CAPI_URL, OAUTH_BASE } from "../context.mjs"
import { httpFetch } from "../net.mjs"

export const BILLING_ACTION = "DescribeUserBillingStatus"

/** 唯一关心的额度 feature：`hunyuan_ai` = AI 问答次数 */
const QUOTA_FEATURE = "hunyuan_ai"

/** 额度窗口的展示名（SPEC §4 定死这个字符串） */
const QUOTA_NAME = "AI 问答"

const UPSTREAM_ORIGIN = "https://orcaterm.cloud.tencent.com"
const UPSTREAM_REFERER = `${UPSTREAM_ORIGIN}/terminal`
const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
const TIMEOUT_MS = 15_000

/**
 * 上游 cookie 串 → `{ uin, skey, p_uin, p_skey }`。
 *
 * ⚠ 这里是 loader.mjs 里同名函数的**副本**：文件白名单不许新建共享模块，
 *   而 usage 不该为了一个 20 行的解析去 import 整个热路径（会把 wire/body 一起拖进来）。
 *   **两处必须同时改** —— 这是本次实现里唯一一处刻意的重复。
 */
export function parseCookiePair(raw) {
  const text = String(raw ?? "").trim()
  if (!text) return null
  const out = { uin: "", skey: "", p_uin: "", p_skey: "" }
  for (const part of text.split(/[;&\s]+/)) {
    const eq = part.indexOf("=")
    if (eq <= 0) continue
    const k = part.slice(0, eq).trim().toLowerCase()
    const v = part.slice(eq + 1).trim()
    if (k === "uin") out.uin = v
    else if (k === "skey") out.skey = v
    else if (k === "p_uin") out.p_uin = v
    else if (k === "p_skey") out.p_skey = v
  }
  if (!out.uin && out.p_uin) out.uin = out.p_uin
  if (!out.skey && out.p_skey) out.skey = out.p_skey
  return out.uin || out.skey ? out : null
}

/** JWT 一律 `eyJ` 开头（base64url 的 `{"`），用来在没有 metadata.kind 时猜链路 */
function looksLikeJwt(value) {
  return /^eyJ[\w-]*\./.test(String(value ?? ""))
}

/**
 * creds → 归一凭据 `{ kind, token, uin, skey }`；连一个可用字段都没有 → null。
 *
 * 为什么要先看 `metadata.kind`：`/chat` **不认** Bearer ot_session（SPEC §1.2 实测），
 * 两条链路在协议上不通用，不能"哪个字段有就用哪个"。kind 缺失时才按形状推断：
 * `eyJ` 开头当 JWT，含 `uin=` 当 cookie 串。
 */
export function credentialOf(auth) {
  if (!auth || typeof auth !== "object") return null
  const meta = auth.metadata && typeof auth.metadata === "object" ? auth.metadata : {}
  const access = String(auth.access ?? auth.key ?? meta.accessToken ?? "").trim()
  const declared = String(meta.kind ?? "").trim().toLowerCase()

  let kind = declared === "oauth" || declared === "cookie" ? declared : ""
  if (!kind) {
    if (looksLikeJwt(access)) kind = "oauth"
    else if (meta.uin && meta.skey) kind = "cookie"
    else {
      const pair = parseCookiePair(access)
      kind = pair?.uin && pair.skey ? "cookie" : access ? "oauth" : ""
    }
  }

  if (kind === "oauth") {
    const token = access || String(meta.accessToken ?? "").trim()
    return token ? { kind: "oauth", token, uin: "", skey: "", p_uin: "", p_skey: "" } : null
  }
  if (kind === "cookie") {
    const pair =
      meta.uin && meta.skey
        ? { uin: String(meta.uin), skey: String(meta.skey), p_uin: String(meta.p_uin ?? ""), p_skey: String(meta.p_skey ?? "") }
        : parseCookiePair(access)
    return pair?.skey ? { kind: "cookie", token: "", ...pair } : null
  }
  return null
}

/** 腾讯的 skey 派生 csrf：djb2 后取低 31 位（控制台 cookie 链路的业务接口要它） */
export function csrfCode(skey) {
  const text = String(skey ?? "")
  if (!text) return ""
  let h = 5381
  for (let i = 0; i < text.length; i++) h = ((h << 5) + h + text.charCodeAt(i)) | 0
  return String(h & 0x7fffffff)
}

/** 额度接口 URL（链路不同 → 域名不同；`t` 是防缓存的序号） */
export function billingEndpoint(cred, now = Date.now()) {
  const base = cred?.kind === "oauth" ? `${OAUTH_BASE}/cgi/api` : CAPI_URL
  return `${base}?action=${encodeURIComponent(BILLING_ACTION)}&t=${now}`
}

/** 额度接口请求头：oauth 用 ot_session cookie，cookie 链路用 uin/skey + X-CsrfCode */
export function billingHeaders(cred, now = Date.now()) {
  const common = {
    accept: "application/json",
    "content-type": "application/json",
    "user-agent": USER_AGENT,
    "x-seqid": `${now}-${Math.floor(Math.random() * 1e6)}`,
  }
  if (cred?.kind === "oauth") {
    // 产品接口读的是 cookie 里的 ot_session，Authorization 头它不认（INTEGRATION §1.3）
    return {
      ...common,
      origin: OAUTH_BASE,
      referer: `${OAUTH_BASE}/terminal`,
      "x-referer": `${OAUTH_BASE}/terminal`,
      cookie: "ot_session=" + cred.token,
    }
  }
  const parts = []
  if (cred?.uin) parts.push(`uin=${cred.uin}`)
  if (cred?.skey) parts.push(`skey=${cred.skey}`)
  if (cred?.p_skey) parts.push(`p_skey=${cred.p_skey}`)
  if (cred?.p_uin) parts.push(`p_uin=${cred.p_uin}`)
  return {
    ...common,
    origin: UPSTREAM_ORIGIN,
    referer: UPSTREAM_REFERER,
    "x-referer": UPSTREAM_REFERER,
    ...(cred?.skey ? { "x-csrfcode": csrfCode(cred.skey) } : {}),
    ...(parts.length ? { cookie: parts.join("; ") } : {}),
  }
}

/** 上游响应里的 `data.Response`（不同网关层级都见过两种包法） */
function billingResponse(payload) {
  return payload?.data?.Response ?? payload?.Response ?? payload
}

/** 上游是否明确拒绝了这个凭据（这条链路上等同于「需要重新登录」） */
function authRefused(text) {
  return /VERIFY_SKEY_UIN_FAILED|VERIFY_USER_FAILED|VERIFY_LOGIN_FAILED|NEED_UIN_AND_SKEY|NOT_LOGIN|UNAUTHORIZED|LOGIN_EXPIRED/i.test(
    String(text ?? ""),
  )
}

/**
 * 把 DescribeUserBillingStatus 的响应体解析成 magpie 的额度窗口数组。
 *
 * 只取 `feature === "hunyuan_ai"`：这是「AI 问答」次数，卡片上唯一有意义的数。
 * `limit` 不是有限数 → 不收（宁可空，也不显示编出来的上限）。
 *
 * @param {any} payload 已解析的 JSON
 * @returns {Array<{name: string, used: number, remaining: number, limit: number, unit: string}>}
 */
export function parseBilling(payload) {
  const resp = billingResponse(payload)
  const stats = Array.isArray(resp?.usageStats) ? resp.usageStats : []
  const hit = stats.find((s) => String(s?.feature ?? "").trim() === QUOTA_FEATURE)
  if (!hit) return []

  const limit = Number(hit.quotaLimit)
  if (!Number.isFinite(limit) || limit < 0) return []
  const rawUsed = Number(hit.quotaUsed)
  const used = Number.isFinite(rawUsed) && rawUsed > 0 ? rawUsed : 0

  return [
    {
      name: QUOTA_NAME,
      used,
      remaining: Math.max(0, limit - used),
      limit,
      unit: "次",
    },
  ]
}

/** 钩子的入参可能是 creds 本身，也可能是 `getAuth()`（两种调用方式都见过） */
async function resolveAuth(input) {
  if (typeof input === "function") {
    try {
      return await input()
    } catch {
      return null
    }
  }
  if (input && typeof input === "object") return input.auth ?? input.creds ?? input
  return null
}

function parseJson(text) {
  const t = String(text ?? "").trim()
  if (!t) return null
  try {
    return JSON.parse(t)
  } catch {
    return null
  }
}

/** 卡片上显示的文字（窗口的 display） */
export const FREE_DISPLAY = "免费 · 10 次/分钟"

/**
 * 额度窗口：静态「免费」。
 *
 * 不发网络、不读凭据 —— 未登录也返回同一个窗口（它是产品事实，不是账号状态）。
 * 唯一的硬约束是限流（10 次/分钟/账号），写进 display 让用户知道边界在哪。
 *
 * ⚠ 返回形状是 **{ windows: [...] }**，不是裸数组：magpie 只认包了 windows 键的
 *   对象（chatbox-bulk 的 unknownUsage() 同款；裸数组会被当成「没配额度」→「未知」）。
 *   aside: true = 纯文字窗格，不参与限流路由。
 */
export function usageHook() {
  return async () => ({
    windows: [
      {
        name: QUOTA_NAME,
        display: FREE_DISPLAY,
        aside: true,
      },
    ],
  })
}
