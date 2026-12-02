// tests/pacing.test.mjs —— 令牌桶语义
//
// 假时钟 + 「睡着就把表拨快」的 sleep：令牌桶的 wait() 会循环等到有令牌，
// 如果 sleep 不推进时钟就会死循环 —— 这是本文件最容易写错的地方。
import assert from "node:assert/strict"
import { test } from "node:test"

import { createPacer } from "../src/pacing.mjs"
import { MIN_REQUEST_INTERVAL_MS } from "../src/context.mjs"

/** 造一个假时钟；sleep 记录时长并把时间往前拨 */
function fakeClock(start = 1_000_000) {
  let t = start
  const naps = []
  return {
    now: () => t,
    sleep: async (ms) => {
      naps.push(ms)
      t += ms
    },
    advance: (ms) => {
      t += ms
    },
    get time() {
      return t
    },
    naps,
    totalSlept: () => naps.reduce((a, b) => a + b, 0),
  }
}

test("默认参数：回令牌间隔 = MIN_REQUEST_INTERVAL_MS，桶容量 = 一分钟配额（10）", () => {
  const c = fakeClock()
  const p = createPacer({ now: c.now, sleep: c.sleep })
  // 连发 10 次不该等（突发配额）
  for (let i = 0; i < 10; i++) p.wait("k")
  assert.equal(c.totalSlept(), 0, "前 10 次是突发额度，不该睡")
  assert.ok(Math.abs(MIN_REQUEST_INTERVAL_MS - 6000) < 1, "默认间隔应仍是 6000ms")
})

test("第 11 次开始才需要等，且等待约等于一个回令牌间隔", async () => {
  const c = fakeClock()
  const p = createPacer({ now: c.now, sleep: c.sleep })
  for (let i = 0; i < 10; i++) await p.wait("k")
  await p.wait("k") // 第 11 个
  assert.ok(c.totalSlept() >= 5900 && c.totalSlept() <= 6100, `等待应约 6000ms，实际 ${c.totalSlept()}`)
})

test("按 key 分桶：A 号桶空了不影响 B 号突发", async () => {
  const c = fakeClock()
  const p = createPacer({ now: c.now, sleep: c.sleep })
  for (let i = 0; i < 10; i++) await p.wait("A")
  await p.wait("B") // B 有满桶，立刻走
  assert.equal(c.totalSlept(), 0, "B 不该被 A 拖慢")
})

test("并发同 key：同步扣令牌，前 10 个立即放行", async () => {
  const c = fakeClock()
  const p = createPacer({ now: c.now, sleep: c.sleep })
  const all = Array.from({ length: 10 }, () => p.wait("k"))
  await Promise.all(all)
  assert.equal(c.totalSlept(), 0, "10 个并发应全部落在突发额度内")
  assert.ok(p.tokens("k") < 1e-6, "桶应被扣空")
})

test("时间流逝会回令牌，最多回满容量", async () => {
  const c = fakeClock()
  const p = createPacer({ now: c.now, sleep: c.sleep, minIntervalMs: 6000, capacity: 3 })
  for (let i = 0; i < 3; i++) await p.wait("k")
  assert.ok(p.tokens("k") < 1e-6)
  c.advance(6000)
  assert.ok(Math.abs(p.tokens("k") - 1) < 1e-6, "6 秒应回 1 个令牌")
  c.advance(60_000)
  assert.equal(p.tokens("k"), 3, "回满即止，不会超过容量")
})

test("penalize 之后：先等冷却，再把桶清零", async () => {
  const c = fakeClock()
  const p = createPacer({ now: c.now, sleep: c.sleep, penaltyMs: 60_000 })
  p.penalize("k")
  assert.equal(p.tokens("k"), 0, "冷却时桶必须清零，免得欠的额度攒成突发")
  await p.wait("k")
  assert.ok(c.totalSlept() >= 59_000, `应至少等约 60s，实际 ${c.totalSlept()}`)
})

test("冷却期间桶按流逝时间回满，冷却一结束就能突发", async () => {
  const c = fakeClock()
  // 冷却 30 秒 = 5 个回令牌周期，容量 4 → 冷却结束桶已回满
  const p = createPacer({ now: c.now, sleep: c.sleep, minIntervalMs: 6000, capacity: 4, penaltyMs: 30_000 })
  p.penalize("k")
  await p.wait("k") // 等过冷却，同时桶回满
  const before = c.totalSlept()
  await p.wait("k") // 应该还有额度，不用再等
  assert.equal(c.totalSlept(), before, "冷却结束后应能立刻再用（桶已回满）")
})

test("可注入自定义间隔与容量", async () => {
  const c = fakeClock()
  const p = createPacer({ now: c.now, sleep: c.sleep, minIntervalMs: 1000, capacity: 2 })
  await p.wait("k")
  await p.wait("k")
  await p.wait("k") // 第三个要等约 1000ms
  assert.ok(c.totalSlept() >= 900 && c.totalSlept() <= 1100, `实际 ${c.totalSlept()}`)
})

test("没有 key 的调用共用同一个桶", async () => {
  const c = fakeClock()
  const p = createPacer({ now: c.now, sleep: c.sleep, capacity: 2 })
  await p.wait()
  await p.wait()
  await p.wait() // 共享桶已空 → 要等
  assert.ok(c.totalSlept() > 0, "无 key 的调用应落在同一个 `*` 桶里")
})

test("minIntervalMs=0 关闭闸：永不等待", async () => {
  const c = fakeClock()
  const p = createPacer({ now: c.now, sleep: c.sleep, minIntervalMs: 0 })
  for (let i = 0; i < 50; i++) await p.wait("k")
  assert.equal(c.totalSlept(), 0)
})

test("tokens() 是只读诊断，不会把桶扣掉", () => {
  const c = fakeClock()
  const p = createPacer({ now: c.now, sleep: c.sleep, capacity: 5 })
  assert.equal(p.tokens("k"), 5)
  assert.equal(p.tokens("k"), 5, "连查两次结果不变")
})
