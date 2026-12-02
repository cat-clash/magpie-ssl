// tests/usage.test.mjs —— 额度钩子（纯单元，不联网）
//
// 守三条：
//   1. 钩子**不发网络请求**：静态返回「免费」text 窗口（0.3.0 起，见 usage.mjs 头注释的崩溃根因）
//   2. 未登录也返回同一个窗口 —— 它是产品事实，不是账号状态
//   3. parseBilling / billingHeaders / csrfCode 作为纯函数仍然正确（它们描述的是上游契约，
//      将来若要恢复真实额度查询，这些是现成的积木）

import { afterEach, test } from "node:test"
import { __setHttpFetchForTest } from "../src/net.mjs"
import assert from "node:assert/strict"

import { billingEndpoint, billingHeaders, csrfCode, parseBilling, usageHook, FREE_DISPLAY } from "../src/hooks/usage.mjs"
import { CAPI_URL, OAUTH_BASE } from "../src/context.mjs"

const realFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = realFetch
  __setHttpFetchForTest(null)
})

/** 造一份 BillingStatus 响应 */
function billingResponse(stats, extra = {}) {
  return { data: { Response: { usageStats: stats, ...extra } } }
}

/** 把两层网络都拦住：httpFetch 注入点 + globalThis.fetch，任何一条被调用都算失败 */
function guardNetwork() {
  const hits = { httpFetch: 0, fetch: 0 }
  __setHttpFetchForTest(async () => {
    hits.httpFetch += 1
    return new Response("{}", { status: 200 })
  })
  globalThis.fetch = async () => {
    hits.fetch += 1
    return new Response("{}", { status: 200 })
  }
  return hits
}

const COOKIE_CREDS = {
  type: "success",
  access: "uin=o1234567890; skey=AbCdEf123456",
  refresh: "uin=o1234567890; skey=AbCdEf123456",
  expires: 0,
  accountId: "控制台号",
  uid: "o1234567890",
  metadata: { kind: "cookie", uin: "o1234567890", skey: "AbCdEf123456" },
}

const OAUTH_CREDS = {
  type: "success",
  access: "eyJhbGciOiJIUzI1NiJ9.cGF5bG9hZA.c2ln",
  refresh: "eyJhbGciOiJIUzI1NiJ9.cGF5bG9hZA.c2ln",
  expires: 0,
  accountId: "扫码号",
  uid: "openid-1",
  metadata: { kind: "oauth", openid: "openid-1" },
}

// ── 钩子契约 ───────────────────────────────────────────────────────────────

test("usageHook：返回 { windows: [...] } 的 text 窗口，display 是「免费」且不编数字", async () => {
  const report = await usageHook()(COOKIE_CREDS)
  assert.deepEqual(Object.keys(report), ["windows"], "必须是 { windows: [...] } 形状（裸数组会被当成没配额度）")
  const windows = report.windows
  assert.equal(windows.length, 1)
  const w = windows[0]
  assert.equal(w.display, FREE_DISPLAY)
  assert.match(w.display, /免费/)
  assert.equal(w.name, "AI 问答")
  // aside: true = 纯文字窗格；没有 limit / unit —— 有就会渲染成「x / y」的数字进度条
  assert.equal(w.aside, true)
  assert.equal(w.limit, undefined)
  assert.equal(w.unit, undefined)
})

test("usageHook：不发任何网络请求（httpFetch 与 globalThis.fetch 都不许碰）", async () => {
  const hits = guardNetwork()
  await usageHook()(COOKIE_CREDS)
  await usageHook()(OAUTH_CREDS)
  await usageHook()(null)
  assert.equal(hits.httpFetch, 0, "httpFetch 被调用了 —— 这是 0.3.0 前导致宿主崩溃的那条路径")
  assert.equal(hits.fetch, 0)
})

test("usageHook：未登录 / 空参 / 非对象 → 同一个窗口（产品事实，不依赖账号）", async () => {
  const expected = (await usageHook()(COOKIE_CREDS)).windows
  assert.deepEqual((await usageHook()(null)).windows, expected)
  assert.deepEqual((await usageHook()(undefined)).windows, expected)
  assert.deepEqual((await usageHook()({ type: "success" })).windows, expected)
  assert.deepEqual((await usageHook()("nope")).windows, expected)
})

test("usageHook：入参是 getAuth() 函数也认，且不调用它（钩子不需要凭据）", async () => {
  let called = 0
  const windows = await usageHook()(async () => {
    called += 1
    return COOKIE_CREDS
  })
  assert.equal(called, 0, "钩子不该解析凭据 —— 解析凭据 = 多一个炸点，而这里用不上")
  assert.equal(windows.windows[0].display, FREE_DISPLAY)
})

test("usageHook：getAuth() 抛错也不影响（凭据来源与钩子解耦）", async () => {
  const report = await usageHook()(async () => {
    throw new Error("not signed in")
  })
  assert.equal(report.windows[0].display, FREE_DISPLAY)
})

// ── 上游契约的纯函数（描述 DescribeUserBillingStatus 的形状，恢复真实查询时的积木）──────

test("parseBilling：只取 hunyuan_ai，单位「次」", () => {
  const [w] = parseBilling(
    billingResponse([
      { feature: "session_share", quotaLimit: "999", quotaUsed: "1" },
      { feature: "hunyuan_ai", quotaLimit: "100", quotaUsed: "20" },
    ]),
  )
  assert.deepEqual(w, { name: "AI 问答", used: 20, remaining: 80, limit: 100, unit: "次" })
})

test("parseBilling：quotaLimit 不是有限数 → 不收（宁可空也不编上限）", () => {
  assert.deepEqual(parseBilling(billingResponse([{ feature: "hunyuan_ai", quotaLimit: "abc", quotaUsed: 1 }])), [])
  assert.deepEqual(parseBilling(billingResponse([{ feature: "hunyuan_ai", quotaUsed: 1 }])), [])
  assert.deepEqual(parseBilling(null), [])
  assert.deepEqual(parseBilling({}), [])
})

test("parseBilling：没有 hunyuan_ai 这条 → 空数组（不拿别的 feature 充数）", () => {
  assert.deepEqual(parseBilling(billingResponse([{ feature: "session_share", quotaLimit: 10, quotaUsed: 3 }])), [])
})

test("parseBilling：用超了 remaining 也不为负", () => {
  const [window] = parseBilling(billingResponse([{ feature: "hunyuan_ai", quotaLimit: 10, quotaUsed: 13 }]))
  assert.equal(window.used, 13)
  assert.equal(window.remaining, 0)
  assert.equal(window.unit, "次")
})

test("billingEndpoint/billingHeaders：链路决定域名与凭据位置", () => {
  const cookie = { kind: "cookie", token: "", uin: "o1", skey: "s1", p_uin: "", p_skey: "" }
  const oauth = { kind: "oauth", token: "tok", uin: "", skey: "", p_uin: "", p_skey: "" }

  assert.ok(billingEndpoint(cookie, 1).startsWith(CAPI_URL))
  assert.ok(billingEndpoint(cookie, 1).endsWith("&t=1"))
  assert.ok(billingEndpoint(oauth, 1).startsWith(`${OAUTH_BASE}/cgi/api`))
  assert.equal(billingHeaders(cookie, 1).cookie, "uin=o1; skey=s1")
  assert.equal(billingHeaders(oauth, 1).cookie, "ot_session=tok")
  assert.equal(billingHeaders(oauth, 1)["x-csrfcode"], undefined) // JWT 链路不需要 csrf
})

test("csrfCode：djb2 低 31 位（十进制字符串）", () => {
  assert.equal(csrfCode(""), "")
  assert.match(csrfCode("AbCdEf123456"), /^\d+$/)
  assert.equal(csrfCode("abc"), csrfCode("abc"))
})
