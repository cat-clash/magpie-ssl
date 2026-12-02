// tests/usage.test.mjs —— 额度钩子（纯单元，mock fetch，不联网）
//
// 守三条：
//   1. `data` 里不许有任何字段（上游对 data 的键做严格校验，多一个就 property xxx should not exist）
//   2. 只认 `feature === "hunyuan_ai"` 那条，单位是「次」，remaining 不能是负数
//   3. 未登录 / 网络失败 / 凭据被拒 / 没这条 feature → 一律空数组，**不抛、不编数字**

import { afterEach, test } from "node:test"
import { __setHttpFetchForTest } from "../src/net.mjs"
import assert from "node:assert/strict"

import { billingEndpoint, billingHeaders, csrfCode, parseBilling, usageHook } from "../src/hooks/usage.mjs"
import { CAPI_URL, OAUTH_BASE } from "../src/context.mjs"

const realFetch = globalThis.fetch
// usage 现在走 httpFetch（node:https 直连），测试用同一个注入点


afterEach(() => {
  globalThis.fetch = realFetch
  __setHttpFetchForTest(null)
})

/** 造一份 BillingStatus 响应 */
function billingResponse(stats, extra = {}) {
  return { data: { Response: { usageStats: stats, ...extra } } }
}

function mockFetch(bodies, { ok = true, status = 200 } = {}) {
  const calls = []
  __setHttpFetchForTest(async (url, init) => {
    calls.push({ url: String(url), init })
    const body = bodies.length > 1 ? bodies.shift() : bodies[0]
    const text = typeof body === "string" ? body : JSON.stringify(body)
    return new Response(text, { status: ok ? status : status, headers: { "content-type": "application/json" } })
  })
  return calls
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

test("usageHook：cookie 链路打 CAPI_URL，只取 hunyuan_ai，单位「次」", async () => {
  const calls = mockFetch([
    billingResponse([
      { feature: "session_share", quotaLimit: "999", quotaUsed: "1" },
      { feature: "hunyuan_ai", quotaLimit: "100", quotaUsed: "20" },
    ]),
  ])

  const windows = await usageHook()(COOKIE_CREDS)

  assert.deepEqual(windows, [{ name: "AI 问答", used: 20, remaining: 80, limit: 100, unit: "次" }])
  assert.equal(calls.length, 1)
  assert.ok(calls[0].url.startsWith(`${CAPI_URL}?action=DescribeUserBillingStatus`))
  assert.equal(calls[0].init.method, "POST")
})

test("usageHook：请求体是 {action, data:{}} —— data 里不许有任何字段", async () => {
  const calls = mockFetch([billingResponse([{ feature: "hunyuan_ai", quotaLimit: 10, quotaUsed: 1 }])])

  await usageHook()(COOKIE_CREDS)

  const body = JSON.parse(calls[0].init.body)
  assert.equal(body.action, "DescribeUserBillingStatus")
  assert.deepEqual(Object.keys(body).sort(), ["action", "data"])
  assert.deepEqual(body.data, {}) // 多一个键上游就回 property xxx should not exist
})

test("usageHook：cookie 链路带 uin/skey cookie 与 X-CsrfCode", async () => {
  const calls = mockFetch([billingResponse([{ feature: "hunyuan_ai", quotaLimit: 10, quotaUsed: 0 }])])

  await usageHook()(COOKIE_CREDS)

  const headers = calls[0].init.headers
  assert.equal(headers.cookie, "uin=o1234567890; skey=AbCdEf123456")
  assert.equal(headers["x-csrfcode"], csrfCode("AbCdEf123456"))
})

test("usageHook：oauth 链路走 orcaterm.com，凭据放 ot_session cookie（不放 Authorization）", async () => {
  const calls = mockFetch([billingResponse([{ feature: "hunyuan_ai", quotaLimit: 50, quotaUsed: 5 }])])

  const windows = await usageHook()(OAUTH_CREDS)

  assert.equal(windows[0].remaining, 45)
  assert.ok(calls[0].url.startsWith(`${OAUTH_BASE}/cgi/api?action=DescribeUserBillingStatus`))
  assert.equal(calls[0].init.headers.cookie, `ot_session=${OAUTH_CREDS.access}`)
  assert.equal(calls[0].init.headers.authorization, undefined)
})

test("usageHook：未登录 → 空数组，且根本不发请求", async () => {
  let called = 0
  globalThis.fetch = async () => {
    called += 1
    return new Response("{}")
  }

  assert.deepEqual(await usageHook()(null), [])
  assert.deepEqual(await usageHook()(undefined), [])
  assert.deepEqual(await usageHook()({ type: "success" }), [])
  assert.equal(called, 0)
})

test("usageHook：没有 hunyuan_ai 这条 → 空数组（不拿别的 feature 充数）", async () => {
  mockFetch([billingResponse([{ feature: "session_share", quotaLimit: 10, quotaUsed: 3 }])])
  assert.deepEqual(await usageHook()(COOKIE_CREDS), [])
})

test("usageHook：上游明确拒绝凭据 → 空数组，不抛", async () => {
  mockFetch([{ data: { Response: { Error: { Code: "VERIFY_SKEY_UIN_FAILED", Message: "verify failed" } } } }])
  assert.deepEqual(await usageHook()(COOKIE_CREDS), [])
})

test("usageHook：网络异常 / 非 2xx → 空数组，不抛", async () => {
  globalThis.fetch = async () => {
    throw new Error("ECONNRESET")
  }
  assert.deepEqual(await usageHook()(COOKIE_CREDS), [])

  mockFetch(["<html>502 Bad Gateway</html>"], { ok: false, status: 502 })
  assert.deepEqual(await usageHook()(COOKIE_CREDS), [])
})

test("usageHook：入参是 getAuth() 函数也认", async () => {
  mockFetch([billingResponse([{ feature: "hunyuan_ai", quotaLimit: 8, quotaUsed: 2 }])])

  const windows = await usageHook()(async () => COOKIE_CREDS)
  assert.equal(windows[0].remaining, 6)
})

test("parseBilling：quotaLimit 不是有限数 → 不收（宁可空也不编上限）", () => {
  assert.deepEqual(parseBilling(billingResponse([{ feature: "hunyuan_ai", quotaLimit: "abc", quotaUsed: 1 }])), [])
  assert.deepEqual(parseBilling(billingResponse([{ feature: "hunyuan_ai", quotaUsed: 1 }])), [])
  assert.deepEqual(parseBilling(null), [])
  assert.deepEqual(parseBilling({}), [])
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
