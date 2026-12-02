// 凭据归一化 —— 两条链路的解析入口都在这一个文件里。
//
// 为什么要分两条链路（INTEGRATION §1.3）：
//
//   · 新链路（默认）：`__Secure-ot_session`（orcaterm.ai / orcaterm.com 域）
//       POST {ORIGIN}/cgi/api?action=OAuthIssueAccessToken  →  AccessToken（JWT，2 小时）
//       只代表 OrcaTerm 这一个产品，过期能再调同一个接口续，不用重新扫码。
//
//   · 旧链路（兜底）：控制台 `uin` + `skey`
//       它是**整个腾讯云控制台**的登录态（CVM / 账单 / API 密钥都在权限面里），
//       所以只在用户手动粘贴时用；登录提示里必须明说「权限面更大，推荐扫码」。
//
// 本文件全是纯函数：不发请求、不碰磁盘、不写日志。凭据不进日志 —— 需要给用户看时一律走
// `maskCreds()`（只留 uin 与 skey 的长度/前几位）。

/** 新链路长期凭证的 Cookie 名。 */
export const SESSION_COOKIE = "__Secure-ot_session"

/**
 * 这个 cookie 有大小写两种写法（INTEGRATION §1.3 实测）：
 * `__Secure-ot_session` 与 `__Secure-otSession`。归一化时必须都认，
 * 否则用户在 DevTools 里复制的是另一种拼法时会被判「没有找到凭证」。
 * 后两个是不带 `__Secure-` 前缀的裸写法，桌面客户端会把它们写出来。
 */
export const SESSION_COOKIE_ALIASES = [
  "__Secure-ot_session",
  "__Secure-otSession",
  "ot_session",
  "otSession",
]

/** 控制台 uin：带不带 `o` 前缀上游都认（SPEC §1.2 实测）。 */
const UIN_RE = /^o?\d{4,}$/i

/**
 * skey 的物理形状：可打印 ASCII、不含 `;`/空白。
 * 长度下限 8 是刻意的 —— 用来挡 `skey=xxx` / `skey=<skey>` 这类占位符：
 * 真的控制台 skey 是几十到上百字符。
 */
// ⚠ 2026-11-30 实测：真实 skey 是 44 字符，且**会包含 `*` `@` `!` `~` 这类字符**。
//   早先这里限制成 `[A-Za-z0-9_\-+/=.%]`，于是合法 skey 被判成 BAD_SKEY ——
//   现象是「明明登录了、cookie 也读到了，插件却说形状不对」。
//   真正要拦的只有：含空白 / 分号 / 引号（会把 Cookie 头拼坏），以及明显是占位符。
const SKEY_RE = /^[^\s;"'\\]{8,512}$/
const SKEY_PLACEHOLDER_RE = /^(?:x{3,}|skey|your[_-]?skey|placeholder|<.*>)$/i

/**
 * 从 skey 派生 `csrfCode`（参考实现 ref-orcaterm 的算法，DJB2 变体）。
 *
 * 为什么带：ref-orcaterm 的 cookie 链路在 URL 里算好 `csrfCode=` 再打上游；
 * 我们的实现里一直是空值，对应着 magpie 里偶发的 5 秒 ECONNRESET。
 * 这是参考实现与我们的唯一结构性差异，先按它的配方补上，再用连测验证。
 *
 * 算法：h = 5381；h = h*33 + charCode(i)；取 h & 0x7fffffff。
 *
 * @param {string} [skey]
 * @returns {string} 空 skey 时返回 ""
 */
export function csrfCode(skey) {
  if (!skey) return ""
  let h = 5381
  for (let i = 0; i < skey.length; i++) h = ((h << 5) + h + skey.charCodeAt(i)) | 0
  return String(h & 0x7fffffff)
}

/** `__Secure-ot_session` 的值：`<uuid>.<43 字符 base64url>`，约 80 字符。 */
const SESSION_VALUE_RE = /^[A-Za-z0-9_\-.]{16,4096}$/

/**
 * 凭据解析错误。
 *
 * `code` 是给测试和上层分流用的稳定标识；`message` 是给人看的、**可操作**的中文提示。
 * 两者都不含凭据值。
 */
export class CookieError extends Error {
  /**
   * @param {string} code 稳定错误码（EMPTY / MISSING_UIN / ONLY_P_STAR / …）
   * @param {string} message 可操作提示
   */
  constructor(code, message) {
    super(message)
    this.name = "CookieError"
    this.code = code
  }
}

/**
 * 把一段文本切成 `[name, value]`。
 *
 * 认三种输入：整条 Cookie 头（`a=1; b=2`）、`k=v&k=v`、以及 `\n` 分隔的多行。
 * 没有 `=` 的裸值（比如用户只复制了 Value 列）一律返回空数组 —— 那种情况由
 * `extractSession()` 单独处理，因为裸值本身没有任何字段名可切。
 *
 * @param {unknown} raw
 * @returns {Array<[string, string]>}
 */
export function splitPairs(raw) {
  const text = String(raw ?? "").trim()
  if (!text || !text.includes("=")) return []
  const sep = text.includes(";") ? /;/ : /[&\n]/
  const out = []
  for (const part of text.split(sep)) {
    const piece = part.trim()
    if (!piece) continue
    const eq = piece.indexOf("=")
    if (eq <= 0) continue
    const name = piece.slice(0, eq).trim()
    // 去掉 DevTools 复制时偶尔带上的引号
    const value = piece.slice(eq + 1).trim().replace(/^"(.*)"$/, "$1")
    if (!name || !value) continue
    out.push([name, value])
  }
  return out
}

/**
 * 校验并归一化 `__Secure-ot_session` 的**值**。
 *
 * @param {unknown} value
 * @returns {string | null} 合法时返回值本身，否则 null
 */
export function normalizeSessionValue(value) {
  const s = String(value ?? "").trim().replace(/^"(.*)"$/, "$1")
  if (!s) return null
  if (!SESSION_VALUE_RE.test(s)) return null
  return s
}

/**
 * 从「整条 Cookie 头」或「裸值」里取出 `__Secure-ot_session` 的值。
 *
 * 为什么两种都收：用户可能从 DevTools 的 Cookies 表里只复制了 Value 列，
 * 也可能在 Network 面板里右键复制了整条请求头。都认，少一次来回。
 *
 * @param {unknown} raw
 * @returns {string | null}
 */
export function extractSession(raw) {
  const text = String(raw ?? "").trim()
  if (!text) return null
  for (const name of SESSION_COOKIE_ALIASES) {
    // 前置边界只允许 `;`/空白/开头：`__Secure-ot_session` 里的 `ot_session` 不能被误命中
    const re = new RegExp(`(?:^|[;\\s])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}=([^;\\s]+)`)
    const m = re.exec(text)
    if (m) {
      const v = normalizeSessionValue(m[1])
      if (v) return v
    }
  }
  // 裸值：只复制了 Value 列
  return normalizeSessionValue(text)
}

/**
 * 归一化成「只含长期凭证的最小 Cookie 串」。
 *
 * 只发这一个 cookie 就够换 token；`ot_sid` 之类由服务端每次响应 Set-Cookie 自动续，
 * 本地存了也会过期，干脆不带。
 *
 * @param {unknown} raw 整条 Cookie 或裸值
 * @returns {string} `__Secure-ot_session=<值>`
 * @throws {CookieError}
 */
export function normalizeSessionCookie(raw) {
  const v = extractSession(raw)
  if (!v) {
    throw new CookieError(
      "NO_SESSION",
      "没有找到 `__Secure-ot_session`。请确认复制的是 orcaterm.ai（或 orcaterm.com）站点下 " +
        "`__Secure-ot_session` 这一行（Name 列），或者直接复制整条 Cookie 请求头。",
    )
  }
  return `${SESSION_COOKIE}=${v}`
}

/**
 * 从成对的 cookie 里解析控制台凭据（CDP 那条路直接用它，见 src/login/cdp.mjs）。
 *
 * ⚠ 上游的鉴权面是**名字级**的（SPEC §1.2 实测）：
 *   只给 `p_uin` + `p_skey` → `{"code":500,"message":"NEED_UIN_AND_SKEY"}`。
 *   所以这里只认 `uin` / `skey` 这两个名字，`p_*` 仅作为附加字段透传。
 *
 * @param {Array<[string, string]>} pairs
 * @returns {{ uin: string, skey: string, p_uin?: string, p_skey?: string }}
 * @throws {CookieError}
 */
export function parseCookiePairs(pairs) {
  /** @type {Map<string, string>} */
  const map = new Map()
  for (const [name, value] of pairs ?? []) {
    if (!map.has(name)) map.set(name, String(value ?? "").trim())
  }

  const uin = map.get("uin") ?? ""
  const skey = map.get("skey") ?? ""
  const pUin = map.get("p_uin") ?? ""
  const pSkey = map.get("p_skey") ?? ""

  if (!map.size) {
    const session = extractSession(pairsToText(pairs))
    if (session) throw new CookieError("IS_OT_SESSION", OT_SESSION_HINT)
    throw new CookieError("NOT_A_COOKIE", NOT_A_COOKIE_HINT)
  }

  // 只有 p_uin + p_skey：不是「少粘了一行」，而是上游明确不认这一对。
  if (!uin && !skey && (pUin || pSkey)) {
    throw new CookieError(
      "ONLY_P_STAR",
      "只拿到了 `p_uin` / `p_skey`，这一对上游**不认**：\n" +
        "  实测 `p_uin`+`p_skey` → {\"code\":500,\"message\":\"NEED_UIN_AND_SKEY\"}。\n" +
        "  请在 F12 → Application → Cookies → `cloud.tencent.com` 里把名字正好是 " +
        "`uin` 和 `skey` 的两行复制下来（不是 `p_uin` / `p_skey`）。",
    )
  }

  if (!uin) {
    if (skey) {
      throw new CookieError(
        "MISSING_UIN",
        "只有 `skey`，缺少 `uin`。上游要求两者**成对**出现：只给 skey 会得到 " +
          "{\"code\":500,\"message\":\"NEED_UIN_AND_SKEY\"}。\n" +
          "  请在同一个站点的 Cookie 列表里把 `uin`（形如 `o1234567890`）也一起复制，拼成 " +
          "`uin=o…; skey=…`。",
      )
    }
    const session = extractSession(pairsToText(pairs))
    if (session) throw new CookieError("IS_OT_SESSION", OT_SESSION_HINT)
    throw new CookieError("MISSING_UIN", NOT_A_COOKIE_HINT)
  }

  if (!skey) {
    const hint = pSkey
      ? "只拿到了 `p_skey`；上游不认 `p_uin`/`p_skey` 这一对（回 NEED_UIN_AND_SKEY）。请复制名字正好是 `skey` 的那一行。"
      : "缺少 `skey`。上游要求 `uin` 与 `skey` 成对出现，只给 uin 同样回 NEED_UIN_AND_SKEY。"
    throw new CookieError("MISSING_SKEY", hint)
  }

  if (!UIN_RE.test(uin)) {
    throw new CookieError(
      "BAD_UIN",
      `\`uin\` 的形状不对（收到 ${uin.length} 个字符，期望形如 \`o1234567890\` 的数字串）。` +
        "请只复制值本身，不要带 `uin=` 前缀之外的东西或引号。",
    )
  }
  if (!SKEY_RE.test(skey) || SKEY_PLACEHOLDER_RE.test(skey)) {
    throw new CookieError(
      "BAD_SKEY",
      "`skey` 的形状不对（含分号/空白，或看起来是占位符）。真的 skey 是不含空白的长串，" +
        "请重新从 Cookie 列表里复制 Value 列。",
    )
  }

  return {
    uin,
    skey,
    ...(pUin ? { p_uin: pUin } : {}),
    ...(pSkey ? { p_skey: pSkey } : {}),
  }
}

/**
 * 整条 Cookie 头 → `{ uin, skey }`（`o` 前缀可选）。
 *
 * 这是「旧链路」的严格入口：任何不合格的输入都抛出**可操作**的 CookieError，
 * 而不是等到请求发出去再让用户看 `NEED_UIN_AND_SKEY`。
 *
 * @param {unknown} raw
 * @returns {{ uin: string, skey: string, p_uin?: string, p_skey?: string }}
 * @throws {CookieError}
 */
export function parseCookie(raw) {
  const text = String(raw ?? "").trim()
  if (!text) {
    throw new CookieError(
      "EMPTY",
      "没有收到任何内容。请粘贴 `uin=o…; skey=…`（控制台 Cookie），" +
        "或 `__Secure-ot_session` 的值。",
    )
  }
  return parseCookiePairs(splitPairs(text))
}

/**
 * 不抛异常的版本 —— 给登录流程里「先试旧链路、再试新链路」的分支用。
 *
 * @param {unknown} raw
 * @returns {{ ok: true, creds: { uin: string, skey: string, p_uin?: string, p_skey?: string } }
 *          | { ok: false, code: string, message: string }}
 */
export function tryParseCookie(raw) {
  try {
    return { ok: true, creds: parseCookie(raw) }
  } catch (err) {
    if (err instanceof CookieError) return { ok: false, code: err.code, message: err.message }
    return { ok: false, code: "INTERNAL", message: String(err?.message ?? err) }
  }
}

/**
 * 结构化凭据 → 请求头里那一串 `uin=…; skey=…`。
 *
 * ⚠ 不抛异常：这是**请求热路径**（loader 每次调用都会走），抛出去等于把
 *   「没登录」变成 500。凭据不全时返回空串，上游回 NEED_UIN_AND_SKEY，
 *   由错误分流把它翻成 401 + signIn:expired，语义更准。
 *
 * @param {{ uin?: unknown, skey?: unknown, p_uin?: unknown, p_skey?: unknown } | null | undefined} creds
 * @returns {string}
 */
export function normalizeCookieHeader(creds) {
  if (!isComplete(creds)) return ""
  const uin = String(creds.uin).trim()
  const skey = String(creds.skey).trim()
  const parts = [`uin=${uin}`, `skey=${skey}`]
  const pUin = String(creds.p_uin ?? "").trim()
  const pSkey = String(creds.p_skey ?? "").trim()
  if (pUin && pUin !== uin) parts.push(`p_uin=${pUin}`)
  if (pSkey && pSkey !== skey) parts.push(`p_skey=${pSkey}`)
  return parts.join("; ")
}

/**
 * 凭据是否完整到能发请求。
 *
 * @param {{ uin?: unknown, skey?: unknown } | null | undefined} creds
 * @returns {boolean}
 */
export function isComplete(creds) {
  const uin = String(creds?.uin ?? "").trim()
  const skey = String(creds?.skey ?? "").trim()
  return UIN_RE.test(uin) && SKEY_RE.test(skey) && !SKEY_PLACEHOLDER_RE.test(skey)
}

/**
 * 给日志/报错用的脱敏形态。
 *
 * 铁律：凭据不进日志、不进错误信息。所以任何需要「说明是哪个账号」的地方
 * 都只能打印这个函数的输出。
 *
 * @param {unknown} raw 原始输入（整条 Cookie / 裸值 / 凭据对象）
 * @returns {string}
 */
export function maskCreds(raw) {
  if (raw && typeof raw === "object") {
    const uin = String(raw.uin ?? "")
    const skey = String(raw.skey ?? "")
    if (uin && skey) return `uin=${uin} skey=<隐藏 ${skey.length} 字符>`
  }
  const session = extractSession(raw)
  if (session) return `__Secure-ot_session=<隐藏 ${session.length} 字符>`
  const ok = tryParseCookie(raw)
  if (ok.ok) return `uin=${ok.creds.uin} skey=<隐藏 ${ok.creds.skey.length} 字符>`
  return "<无凭据>"
}

/** 只有新链路凭证时的提示 —— 用户粘错地方时直接告诉他正确的做法。 */
const OT_SESSION_HINT =
  "这是一条 `__Secure-ot_session`（新链路凭证），不是控制台 Cookie。\n" +
  "  它的用法是换一枚 2 小时的 JWT：POST {ORIGIN}/cgi/api?action=OAuthIssueAccessToken。\n" +
  "  在本插件里请选「微信扫码登录」，或把这条值粘到同一个输入框 —— 两种形态都会自动识别。"

/** 既不是 Cookie 也不是 session 时的通用提示。 */
const NOT_A_COOKIE_HINT =
  "没能从粘贴内容里认出凭据。支持两种形态：\n" +
  "  1. 控制台 Cookie：`uin=o1234567890; skey=AbCd…`（F12 → Application → Cookies → cloud.tencent.com）\n" +
  "  2. 新链路凭证：`__Secure-ot_session=<uuid>.<43 字符>`（orcaterm.ai 域名下）"

/**
 * `[name, value]` 拼回文本，只是为了复用 `extractSession()` 的判断。
 * @param {Array<[string, string]>} pairs
 * @returns {string}
 */
function pairsToText(pairs) {
  return (pairs ?? []).map(([k, v]) => `${k}=${v}`).join("; ")
}
