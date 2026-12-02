// cookie.mjs 的纯单元测试 —— 不联网、不启浏览器、不碰磁盘。
//
// 重点：**报错本身是可交付物**。用户粘错东西时，错误信息必须直接告诉他下一步做什么，
// 所以这里把每条错误码对应的关键提示词也一起断言了。

import test from "node:test"
import assert from "node:assert/strict"

import {
  CookieError,
  SESSION_COOKIE,
  extractSession,
  isComplete,
  maskCreds,
  normalizeCookieHeader,
  normalizeSessionCookie,
  normalizeSessionValue,
  parseCookie,
  splitPairs,
  tryParseCookie,
} from "../src/login/cookie.mjs"

const SKEY = "AbCdEfGh1234567890XyZ"
const UIN = "o1234567890"
const SESSION = `8f1d9c1e-0c4b-4f0a-9d2e-1a2b3c4d5e6f.${"A".repeat(43)}`

// ── 正常解析 ─────────────────────────────────────────────────────────────

test("整条 Cookie 头 → { uin, skey }，o 前缀可有可无", () => {
  const withPrefix = parseCookie(`uin=${UIN}; skey=${SKEY}`)
  assert.equal(withPrefix.uin, UIN)
  assert.equal(withPrefix.skey, SKEY)

  const bare = parseCookie(`uin=1234567890; skey=${SKEY}`)
  assert.equal(bare.uin, "1234567890", "不带 o 前缀上游也认，不能强行改写")
  assert.equal(bare.skey, SKEY)
})

test("夹杂其它 cookie 不影响解析（真实复制出来的一定有别的字段）", () => {
  const raw = `_ga=GA1.1.123; uin=${UIN}; lang=zh; skey=${SKEY}; qc_stat=1`
  const creds = parseCookie(raw)
  assert.equal(creds.uin, UIN)
  assert.equal(creds.skey, SKEY)
})

test("p_uin / p_skey 在 uin+skey 都在时作为附加字段透传", () => {
  const creds = parseCookie(`uin=${UIN}; skey=${SKEY}; p_uin=${UIN}; p_skey=pSkey123456`)
  assert.equal(creds.p_uin, UIN)
  assert.equal(creds.p_skey, "pSkey123456")
})

test("引号包裹的值会被剥掉（DevTools 复制偶尔会带引号）", () => {
  const creds = parseCookie(`uin="${UIN}"; skey="${SKEY}"`)
  assert.equal(creds.uin, UIN)
  assert.equal(creds.skey, SKEY)
})

// ── 报错：每一条都必须可操作 ──────────────────────────────────────────────

test("空输入 → EMPTY", () => {
  assert.throws(() => parseCookie("   "), (err) => {
    assert.ok(err instanceof CookieError)
    assert.equal(err.code, "EMPTY")
    assert.match(err.message, /uin/)
    return true
  })
})

test("只有 skey → MISSING_UIN，并说明上游的成对要求", () => {
  assert.throws(() => parseCookie(`skey=${SKEY}`), (err) => {
    assert.equal(err.code, "MISSING_UIN")
    assert.match(err.message, /uin/)
    // 把实测的上游返回写进提示，用户才知道为什么必须补
    assert.match(err.message, /NEED_UIN_AND_SKEY/)
    return true
  })
})

test("只有 uin → MISSING_SKEY", () => {
  assert.throws(() => parseCookie(`uin=${UIN}`), (err) => {
    assert.equal(err.code, "MISSING_SKEY")
    assert.match(err.message, /skey/)
    return true
  })
})

test("只有 p_uin + p_skey → ONLY_P_STAR，并指向 cloud.tencent.com", () => {
  assert.throws(() => parseCookie(`p_uin=${UIN}; p_skey=pSkey123456`), (err) => {
    assert.equal(err.code, "ONLY_P_STAR")
    // 这一对上游明确不认，必须说清楚「换个名字复制」，而不是「少粘了一行」
    assert.match(err.message, /p_uin/)
    assert.match(err.message, /cloud\.tencent\.com/)
    assert.match(err.message, /NEED_UIN_AND_SKEY/)
    return true
  })
})

test("uin 形状非法 → BAD_UIN", () => {
  assert.throws(() => parseCookie(`uin=abc; skey=${SKEY}`), (err) => {
    assert.equal(err.code, "BAD_UIN")
    assert.match(err.message, /o1234/)
    return true
  })
})

test("skey 是占位符 → BAD_SKEY（别让 xxx 一路打到上游）", () => {
  assert.throws(() => parseCookie(`uin=${UIN}; skey=xxx`), (err) => {
    assert.equal(err.code, "BAD_SKEY")
    return true
  })
})

test("粘的其实是 __Secure-ot_session → IS_OT_SESSION，并给出正确用法", () => {
  assert.throws(() => parseCookie(`${SESSION_COOKIE}=${SESSION}`), (err) => {
    assert.equal(err.code, "IS_OT_SESSION")
    assert.match(err.message, /OAuthIssueAccessToken/)
    return true
  })
})

test("一坨无关文字 → NOT_A_COOKIE 并列出两种可接受形态", () => {
  assert.throws(() => parseCookie("hello world"), (err) => {
    assert.ok(err.code === "NOT_A_COOKIE" || err.code === "MISSING_UIN")
    assert.match(err.message, /__Secure-ot_session/)
    return true
  })
})

test("tryParseCookie 不抛异常，只给 { ok:false, code, message }", () => {
  const r = tryParseCookie(`uin=${UIN}`)
  assert.equal(r.ok, false)
  assert.equal(r.code, "MISSING_SKEY")
  assert.equal(typeof r.message, "string")
  const ok = tryParseCookie(`uin=${UIN}; skey=${SKEY}`)
  assert.equal(ok.ok, true)
  assert.equal(ok.creds.uin, UIN)
})

// ── 输出侧：normalize / complete / mask ──────────────────────────────────

test("normalizeCookieHeader 往返一致，且带上 p_skey", () => {
  const creds = parseCookie(`uin=${UIN}; skey=${SKEY}; p_skey=pSkey123456`)
  const header = normalizeCookieHeader(creds)
  assert.match(header, /^uin=o1234567890; skey=AbCd/)
  assert.match(header, /p_skey=pSkey123456/)
  // 再解析一次必须等价
  const again = parseCookie(header)
  assert.equal(again.uin, creds.uin)
  assert.equal(again.skey, creds.skey)
})

test("normalizeCookieHeader 对不完整凭据返回空串（热路径不许抛）", () => {
  assert.equal(normalizeCookieHeader({ uin: UIN }), "")
  assert.equal(normalizeCookieHeader(null), "")
  assert.equal(normalizeCookieHeader({ uin: "x", skey: "y" }), "")
})

test("isComplete 只认 uin 形状 + 足够长的 skey", () => {
  assert.equal(isComplete({ uin: UIN, skey: SKEY }), true)
  assert.equal(isComplete({ uin: UIN }), false)
  assert.equal(isComplete({ uin: "abc", skey: SKEY }), false)
  assert.equal(isComplete({ uin: UIN, skey: "skey" }), false)
  assert.equal(isComplete(undefined), false)
})

// ── 新链路：__Secure-ot_session ──────────────────────────────────────────

test("extractSession 认大小写两种 Cookie 名", () => {
  assert.equal(extractSession(`${SESSION_COOKIE}=${SESSION}`), SESSION)
  assert.equal(extractSession(`__Secure-otSession=${SESSION}`), SESSION)
  assert.equal(extractSession(`a=1; __Secure-ot_session=${SESSION}; b=2`), SESSION)
})

test("extractSession 认裸值（用户只复制了 Value 列）", () => {
  assert.equal(extractSession(SESSION), SESSION)
  assert.equal(extractSession(`  ${SESSION}  `), SESSION)
})

test("extractSession 不会把控制台 uin+skey 误认成 session", () => {
  assert.equal(extractSession(`uin=${UIN}; skey=${SKEY}`), null)
  assert.equal(extractSession(""), null)
})

test("normalizeSessionValue 拒绝空白与分号（值里混进它们说明截取有误）", () => {
  assert.equal(normalizeSessionValue(SESSION), SESSION)
  assert.equal(normalizeSessionValue("abc def ghijklmnop"), null)
  assert.equal(normalizeSessionValue("a;b"), null)
})

test("normalizeSessionCookie 归一化成最小串；找不到就抛 NO_SESSION", () => {
  assert.equal(normalizeSessionCookie(`x=1; ${SESSION_COOKIE}=${SESSION}`), `${SESSION_COOKIE}=${SESSION}`)
  assert.throws(() => normalizeSessionCookie(`uin=${UIN}; skey=${SKEY}`), (err) => {
    assert.equal(err.code, "NO_SESSION")
    assert.match(err.message, /__Secure-ot_session/)
    return true
  })
})

// ── 脱敏 ─────────────────────────────────────────────────────────────────

test("maskCreds 绝不带出完整 skey / session", () => {
  const fromCookie = maskCreds(`uin=${UIN}; skey=${SKEY}`)
  assert.ok(!fromCookie.includes(SKEY), "日志/报错里不许出现完整 skey")
  assert.match(fromCookie, new RegExp(UIN))
  assert.match(fromCookie, /隐藏/)

  const fromSession = maskCreds(SESSION)
  assert.ok(!fromSession.includes(SESSION))
  assert.match(fromSession, /隐藏/)
})

// ── splitPairs ──────────────────────────────────────────────────────────

test("splitPairs 认分号 / & / 换行三种分隔", () => {
  assert.deepEqual(splitPairs("a=1; b=2"), [
    ["a", "1"],
    ["b", "2"],
  ])
  assert.deepEqual(splitPairs("a=1&b=2"), [
    ["a", "1"],
    ["b", "2"],
  ])
  assert.deepEqual(splitPairs("a=1\nb=2"), [
    ["a", "1"],
    ["b", "2"],
  ])
  assert.deepEqual(splitPairs("no-equals-here"), [])
})
