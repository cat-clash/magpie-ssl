// tests/errors.test.mjs —— 上游错误归一
//
// 覆盖：
//   · isRateLimit：**HTTP 200 + body `code: 429`** 是主判定；状态行 429 与额度类文案也算
//   · isAuthFailure：NEED_UIN_AND_SKEY / VERIFY_*_FAILED / code 10050000
//   · classifyUpstream：429 / 401+signIn / HTML 登录页 / 空响应 / 腾讯云信封 / Uint8Array
//   · toOpenAiError：{error:{message,type,code}}，URL 去查询串，不重复加前缀
//   · redactUrl
//
// 全部纯单元，不联网。跑法：node --test tests/errors.test.mjs

import test from "node:test"
import assert from "node:assert/strict"

import {
  classifyUpstream,
  isAuthFailure,
  isRateLimit,
  redactUrl,
  toOpenAiError,
} from "../src/errors.mjs"

test("isRateLimit：HTTP 200 + code 429 就是打满（不是 5xx）", () => {
  assert.equal(isRateLimit({ code: 429, message: "Rate limit exceeded: chat-rpm" }), true)
  assert.equal(isRateLimit({ status: 200, code: 429 }), true, "状态码是 200，错误在 body 里")
  assert.equal(isRateLimit({ code: "429" }), true, "code 也可能以字符串出现")
  assert.equal(isRateLimit(JSON.stringify({ code: 429, message: "too many requests" })), true)
  assert.equal(isRateLimit("[ERROR]: 本月额度已用完"), true, "额度耗尽对 magpie 同样是 429（换号）")
  assert.equal(isRateLimit("Rate limit exceeded: chat-rpm"), true)
  assert.equal(isRateLimit({ httpStatus: 429 }), true, "少数网关正常用状态行")
})

test("isRateLimit：认证失败、普通错误、空 payload 都不算限流", () => {
  assert.equal(isRateLimit({ code: 500, message: "NEED_UIN_AND_SKEY" }), false)
  assert.equal(isRateLimit({ code: 500, message: "internal error" }), false)
  assert.equal(isRateLimit({ code: 0 }), false)
  assert.equal(isRateLimit({}), false)
  assert.equal(isRateLimit(null), false)
})

test("isAuthFailure：四个特征串 + code 10050000", () => {
  for (const message of [
    "NEED_UIN_AND_SKEY",
    "VERIFY_SKEY_UIN_FAILED",
    "VERIFY_LOGIN_FAILED",
    "VERIFY_USER_FAILED",
  ]) {
    assert.equal(isAuthFailure({ code: 500, message }), true, message)
    assert.equal(isAuthFailure(JSON.stringify({ code: 500, message })), true, `${message}（字符串形态）`)
  }
  assert.equal(isAuthFailure({ code: 10050000, message: "whatever" }), true)
  assert.equal(isAuthFailure({ code: "10050000" }), true)
  assert.equal(isAuthFailure({ code: 429, message: "Rate limit exceeded" }), false)
  assert.equal(isAuthFailure("只写了「请重新登录」"), false, "中文「登录」不做判据，避免误标 401")
})

test("classifyUpstream：429 信封 → 429 + rate_limit_error", () => {
  const info = classifyUpstream({ code: 429, message: "Rate limit exceeded: chat-rpm" })
  assert.equal(info.status, 429)
  assert.equal(info.type, "rate_limit_error")
  assert.match(info.message, /Rate limit/)
  assert.equal(info.signIn, undefined)
})

test("classifyUpstream：登录失效 → 401 + signIn: expired", () => {
  for (const payload of [
    { code: 500, message: "NEED_UIN_AND_SKEY" },
    { code: 500, message: "VERIFY_SKEY_UIN_FAILED" },
    { code: 10050000, message: "token expired" },
    '{"code":500,"message":"VERIFY_LOGIN_FAILED"}',
  ]) {
    const info = classifyUpstream(payload)
    assert.equal(info.status, 401, JSON.stringify(payload))
    assert.equal(info.type, "authentication_error")
    assert.equal(info.signIn, "expired", "登录失效必须带 signIn，magpie 才知道要重登")
  }
})

test("classifyUpstream：HTML 登录页 → 502 且说清「非 SSE」", () => {
  const info = classifyUpstream("<!DOCTYPE html><html><body><h1>请先登录</h1></body></html>")
  assert.equal(info.status, 502)
  assert.equal(info.type, "upstream_error")
  assert.match(info.message, /非 SSE/)
  assert.match(info.message, /请先登录/, "页面里的可读文本要留下")
  assert.equal(/<[a-z]/i.test(info.message), false, "标签要去掉")
})

test("classifyUpstream：腾讯云信封 {Response:{Error:{Code,Message}}}", () => {
  const info = classifyUpstream({ Response: { Error: { Code: "VERIFY_USER_FAILED", Message: "user not found" } } })
  assert.equal(info.status, 401)
  assert.equal(info.signIn, "expired")
  assert.match(info.message, /VERIFY_USER_FAILED/, "上游自己的 code 要出现在信息里")
})

test("classifyUpstream：空 payload（上游什么都没给）→ 502 空响应", () => {
  for (const payload of [null, undefined, "", "   "]) {
    const info = classifyUpstream(payload)
    assert.equal(info.status, 502)
    assert.equal(info.type, "upstream_error")
    assert.match(info.message, /空响应/)
  }
})

test("classifyUpstream：认 Uint8Array（loader 可能只拿到字节）", () => {
  const bytes = new TextEncoder().encode(JSON.stringify({ code: 429, message: "Rate limit exceeded" }))
  const info = classifyUpstream(bytes)
  assert.equal(info.status, 429)
})

test("classifyUpstream：未知错误归 502（让 magpie 换号，而不是标成需要重登）", () => {
  const info = classifyUpstream({ code: 500, message: "internal" })
  assert.equal(info.status, 502)
  assert.equal(info.type, "upstream_error")
  assert.match(info.message, /internal/)
  assert.match(info.message, /500/, "上游 code 要留下，便于排查")
  assert.equal(info.signIn, undefined)
})

test("toOpenAiError：Error → {error:{message,type,code}}，带 SSL AI 前缀", () => {
  const err = Object.assign(new Error("Rate limit exceeded: chat-rpm"), {
    statusCode: 429,
    type: "rate_limit_error",
  })
  const body = toOpenAiError(err)
  assert.deepEqual(Object.keys(body), ["error"])
  assert.match(body.error.message, /^SSL AI: /)
  assert.equal(body.error.type, "rate_limit_error")
  assert.equal(String(body.error.code), "429")
})

test("toOpenAiError：直接吃 classifyUpstream 的结果", () => {
  const body = toOpenAiError(classifyUpstream({ code: 500, message: "NEED_UIN_AND_SKEY" }))
  assert.equal(body.error.type, "authentication_error")
  assert.match(body.error.message, /NEED_UIN_AND_SKEY/)
  assert.equal("signIn" in body.error, false, "signIn 走响应头，不进 body")
})

test("toOpenAiError：已经带前缀就不重复加", () => {
  const body = toOpenAiError(new Error("SSL AI: boom"))
  assert.equal(body.error.message, "SSL AI: boom")
})

test("toOpenAiError：没有 message 也要有可读信息", () => {
  const body = toOpenAiError({ status: 502 })
  assert.ok(body.error.message.startsWith("SSL AI: "))
  assert.equal(body.error.type, "upstream_error")
})

test("toOpenAiError：错误信息里的 URL 必须去查询串（csrfCode 是 skey 派生的）", () => {
  const err = new Error(
    "fetch failed for https://lightai.cloud.tencent.com/assistant/chat?name=ssl&csrfCode=123456",
  )
  const body = toOpenAiError(err)
  assert.equal(body.error.message.includes("csrfCode"), false)
  assert.match(body.error.message, /\?…/)
})

test("redactUrl：有查询串就抹，没有就原样", () => {
  assert.equal(redactUrl("see https://a.example/x?token=1 now"), "see https://a.example/x?… now")
  assert.equal(redactUrl("see https://a.example/x now"), "see https://a.example/x now")
  assert.equal(redactUrl(""), "")
})
