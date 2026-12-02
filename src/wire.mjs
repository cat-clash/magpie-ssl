// src/wire.mjs —— 上游 SSE → OpenAI chat.completion(.chunk)
//
// 上游的流比标准 SSE 脏得多，这个文件就是那层「脏活」：
//   · 三套正文来源：`content`（增量）/ `reasoningContent`（思考增量）/ `fullContent`（累计全文）
//     —— `fullContent` 必须换算成增量，否则整段正文会重复发一遍
//   · 行尾三种：`\n`、`\r\n`、只有 `\r`
//   · 一个 SSE 帧会被拆到多个 chunk 里；多字节汉字会被切在字符中间（TextDecoder 的 stream 模式）
//   · 上游常常**不发 `[DONE]` 就直接关流** → 自己补 finish_reason，否则客户端一直等
//   · 上游可能根本不发 SSE（HTTP 200 + HTML 登录页 / JSON 错误信封）→ 必须抛显式错误，
//     否则解析器静默吞掉，客户端收到一个空的 200 回答（SPEC 铁律 4）
//   · `stream_options.include_usage` → 末尾补一个 `choices: []` 的 usage 帧
//
// 另外透出上游的意图头 `X-OrcaTerm-Action`（ask / review / done）：上游经常先反问
// 「是否按这个思路开始执行？」，那是**正常 200 + finish_reason stop**，意图只在头里；
// 不透出的话客户端会把反问当成最终答案。

import { randomUUID } from "node:crypto"

import { DEFAULT_MODEL } from "./context.mjs"
import { classifyUpstream } from "./errors.mjs"

/** 只在开头读这么多字符用于判断「这是不是 SSE」。够看出 HTML/JSON，又不会拖慢首字节。 */
const HEAD_SNIFF_LIMIT = 4096

/** 收尾标记：OpenAI 客户端认它，缺了它有的 SDK 会一直等。 */
const DONE_FRAME = "data: [DONE]\n\n"

// ---- 错误 -------------------------------------------------------------------

/** classifyUpstream() 的结果 → 带 status/type/signIn 的 Error（loader 直接读这些字段）。 */
function upstreamFailure(info) {
  const err = new Error(String(info?.message ?? "上游返回了未知错误"))
  err.statusCode = Number(info?.status) || 502
  err.type = String(info?.type ?? "upstream_error")
  if (info?.signIn) err.signIn = info.signIn
  if (info?.code !== undefined) err.code = info.code
  return err
}

/** 任何上游 payload（JSON / 文本 / HTML / [ERROR] 文本）→ 归一错误。 */
function failureFrom(payload) {
  return upstreamFailure(classifyUpstream(payload))
}

function emptyFailure(message) {
  return upstreamFailure({ status: 502, type: "upstream_error", message })
}

// ---- 小工具 -----------------------------------------------------------------

/**
 * 从「上游响应」上读一个头。
 * 兼容三种来源：`Response`（有 headers + body）、`{ body, headers }`、以及挂在流对象上的
 * `headers`。头值大小写不敏感。
 */
function headerValue(source, name) {
  const headers = source?.headers
  if (!headers) return ""
  const lower = String(name).toLowerCase()
  if (typeof headers.get === "function") {
    const v = headers.get(name)
    return v == null ? "" : String(v)
  }
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lower) {
      const v = headers[key]
      return v == null ? "" : String(v)
    }
  }
  return ""
}

/** 把意图头交给调用方；回调自己炸了不该拖垮流。 */
function notifyAction(source, onAction) {
  if (typeof onAction !== "function") return
  const value = String(headerValue(source, "x-orcaterm-action") ?? "")
    .trim()
    .toLowerCase()
  if (!value) return
  try {
    onAction(value)
  } catch {
    /* 忽略：诊断回调的问题不是协议问题 */
  }
}

/**
 * 切出完整行。三种行尾（`\n` / `\r\n` / `\r`）都认，剩下的尾巴原样返回。
 *
 * ⚠ 只看到一个 `\r` 就当行尾：`\r\n` 被拆到两个 chunk 时，下一个 chunk 开头的 `\n`
 * 只会多产生一条空行（空行本来就跳过），不会把下一帧的正文粘坏。
 */
function takeLines(buf) {
  const lines = []
  let start = 0
  for (let i = 0; i < buf.length; i++) {
    const ch = buf[i]
    if (ch === "\n") {
      lines.push(buf.slice(start, i))
      start = i + 1
    } else if (ch === "\r") {
      lines.push(buf.slice(start, i))
      if (buf[i + 1] === "\n") i += 1
      start = i + 1
    }
  }
  return { lines, rest: buf.slice(start) }
}

const SSE_FIELDS = ["data", "event", "id", "retry"]

/**
 * 头部嗅探：`html` / `json` / `other`（纯文本）说明上游没发 SSE；
 * `sse` 说明认出了 SSE 字段名；`unknown` 说明还不够判断（字段名可能还没写完）。
 *
 * 为什么必须在这里判：上游 200 + HTML 登录页时，SSE 解析器会一行都认不出来、
 * 静默返回空回答 —— 客户端看到的是「模型不说话」，实际是登录过期了。
 */
function sniffHead(text) {
  const t = String(text ?? "").replace(/^\uFEFF/, "").replace(/^[\s]+/, "")
  if (!t) return "unknown"
  const first = t[0]
  if (first === "<") return "html"
  if (first === "{" || first === "[") return "json"
  const lower = t.toLowerCase()
  if (lower.startsWith(":")) return "sse" // SSE 注释/心跳行
  for (const field of SSE_FIELDS) {
    if (field.startsWith(lower)) return "unknown" // "da" 这种还没写完
    if (lower.startsWith(field)) {
      const rest = lower.slice(field.length).replace(/^\s+/, "")
      if (rest.startsWith(":")) return "sse"
      return rest ? "other" : "unknown"
    }
  }
  return "other"
}

function tryJson(text) {
  try {
    const v = JSON.parse(text)
    return v && typeof v === "object" ? v : null
  } catch {
    return null
  }
}

// ---- 读取上游 ---------------------------------------------------------------

/** 把各种「响应体」摊成字符串块流：string / bytes / ReadableStream / Response / 迭代器。 */
async function* chunksOf(source) {
  if (source == null) return
  if (typeof source === "string") {
    yield source
    return
  }
  if (ArrayBuffer.isView(source) || source instanceof ArrayBuffer) {
    yield source
    return
  }
  // Response 或 { body, headers }：真正的流在 .body 上（头已经被 notifyAction 读过了）
  if (typeof source.getReader !== "function" && "body" in Object(source)) {
    if (!source.body) throw emptyFailure("上游响应没有 body（空响应）")
    yield* chunksOf(source.body)
    return
  }
  if (typeof source.getReader === "function") {
    const reader = source.getReader()
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        if (value !== undefined && value !== null) yield value
      }
    } finally {
      // 客户端断开 / 提前收尾时把上游一起关掉，否则连接泄漏
      try {
        void reader.cancel().catch(() => {})
      } catch {
        /* 已经释放 */
      }
      try {
        reader.releaseLock()
      } catch {
        /* 还有未完成的 read 持有锁，取消完成后自然释放 */
      }
    }
    return
  }
  if (typeof source[Symbol.asyncIterator] === "function") {
    for await (const value of source) yield value
    return
  }
  if (typeof source[Symbol.iterator] === "function") {
    for (const value of source) yield value
    return
  }
  throw emptyFailure("无法读取上游响应体（既不是流也不是文本）")
}

/**
 * 读完整个上游流，逐帧回调；顺手把「这不是 SSE」「这是错误」「这是空流」判掉。
 *
 * @param {any} upstreamBody 上游响应体
 * @param {(frame: object) => void} onFrame 收到一个 `data:` JSON 对象
 * @param {{ cancelled?: boolean }} [control] 客户端取消时会被置位，读到下一块就收手
 * @returns {Promise<{frames: number, cancelled: boolean}>}
 */
async function readUpstream(upstreamBody, onFrame, control) {
  const decoder = new TextDecoder()
  let buf = ""
  let head = ""
  let sawData = false
  let frames = 0

  const absorb = (line) => {
    const trimmed = line.trim()
    if (!trimmed || !trimmed.startsWith("data:")) return
    sawData = true
    const payload = trimmed.slice(5).trim()
    if (!payload) return
    if (payload === "[DONE]") return
    // 上游用这两个标记表达「流结束了」，`[ERROR]` 后面跟的是人话
    if (payload.startsWith("[ABORTED]")) return
    if (payload.startsWith("[ERROR]")) {
      throw failureFrom(payload.replace(/^\[ERROR\]:?\s*/, "") || "上游在流里返回了错误")
    }
    const obj = tryJson(payload)
    if (!obj) return // 半包/脏帧：丢掉，别让它把整条流打断
    frames += 1
    onFrame(obj)
  }

  try {
    for await (const value of chunksOf(upstreamBody)) {
      // 客户端已经断开：立刻收手（chunksOf 的 finally 会把上游 reader 一起取消，
      // 否则调用方放弃之后连接还会一直挂着读下去）
      if (control?.cancelled) return { frames, cancelled: true }
      const text = typeof value === "string" ? value : decoder.decode(value, { stream: true })
      if (!text) continue
      buf += text

      if (head.length < HEAD_SNIFF_LIMIT) {
        head += text
        const verdict = sniffHead(head)
        // html / 纯文本立刻判死：早报错能省掉整条流的等待
        if (verdict === "html" || verdict === "other") throw failureFrom(head)
        if (verdict === "json") {
          // JSON 错误信封（含 `{"code":429}`）可能还没收全，收全了再归一
          const obj = tryJson(head.replace(/^[\s\uFEFF]+/, ""))
          if (obj) throw failureFrom(obj)
        }
      }

      const { lines, rest } = takeLines(buf)
      buf = rest
      for (const line of lines) absorb(line)
    }
    // 冲掉 TextDecoder 里剩余的多字节尾巴
    buf += decoder.decode()
  } finally {
    /* chunksOf 自己负责释放 reader */
  }

  if (buf.trim()) absorb(buf)

  if (!sawData) {
    const text = head.trim()
    if (!text) throw emptyFailure("上游返回了空响应（HTTP 200，没有任何内容）")
    // 流结束时才收全的 JSON / HTML / 纯文本：走同一条归一
    throw failureFrom(text)
  }
  if (frames === 0) throw emptyFailure("上游只发了结束标记，没有正文帧（空回复）")
  return { frames, cancelled: false }
}

// ---- 单帧语义 ---------------------------------------------------------------

/** 帧可能裸着，也可能包一层 `{data: {...}}`（两种都见过）。 */
function unwrapFrame(obj) {
  if (!obj || typeof obj !== "object") return null
  const inner = obj.data
  if (inner && typeof inner === "object" && !Array.isArray(inner)) return inner
  return obj
}

/**
 * `fullContent` 是「到目前完整的全文」，换算成这一帧该发出去的增量。
 *
 * 两种情况：
 *   · 接着上一帧往上写（前缀一致）→ 差值就是增量
 *   · 改写了前面的内容（前缀不一致）→ 差值没有意义，整段重发，让客户端看到完整的新文本。
 *     只取 slice(sent.length) 会把 "abc" 之后的 "xyzw" 发成 "w"，两半拼成乱码。
 */
function fullToDelta(full, sent) {
  if (full === sent) return ""
  if (full.startsWith(sent)) return full.slice(sent.length)
  return full
}

/**
 * 单帧解析：区分正文 / 思考 / 累计全文。
 *
 * `state` 记录已经发出去的内容（`sentContent` / `sentReasoning`），`fullContent` 的换算
 * 全靠它 —— 同一个 state 必须贯穿整条流，否则重复输出。
 *
 * @param {object} obj 上游帧
 * @param {{ sentContent?: string, sentReasoning?: string }} [state]
 * @returns {{ content?: string, reasoning?: string }}
 */
export function parseDelta(obj, state = {}) {
  const d = unwrapFrame(obj)
  const out = {}
  if (!d) return out

  const sentContent = typeof state.sentContent === "string" ? state.sentContent : ""
  const sentReasoning = typeof state.sentReasoning === "string" ? state.sentReasoning : ""

  let content = ""
  if (typeof d.fullContent === "string") {
    content = fullToDelta(d.fullContent, sentContent)
  } else if (typeof d.content === "string") {
    content = d.content
  }
  if (content) {
    out.content = content
    state.sentContent = sentContent + content
  }

  // `reasoningContent` 是思考增量；少数实现叫 `reasoning`（字符串）。
  // `reasoning: true` 只是「这一帧是思考」的布尔标记，没有正文，别当文本发出去。
  let reasoning = ""
  if (typeof d.reasoningContent === "string") reasoning = d.reasoningContent
  else if (typeof d.reasoning === "string") reasoning = d.reasoning
  if (reasoning) {
    out.reasoning = reasoning
    state.sentReasoning = sentReasoning + reasoning
  }

  return out
}

// ---- OpenAI 形状 -------------------------------------------------------------

/** 上游不给 token 数，这里按字符估：CJK 约 1 token/字，拉丁约 4 字符/token。 */
function estimateTokens(text) {
  let tokens = 0
  for (const ch of String(text ?? "")) {
    tokens += ch.codePointAt(0) > 0x2e80 ? 1 : 0.25
  }
  return Math.ceil(tokens)
}

/**
 * 把上游 SSE 翻译成 OpenAI `chat.completion.chunk` 的**文本流**（ReadableStream<string>）。
 *
 * 为什么是字符串而不是字节：调用方拿到就能直接塞进 `Response`/SSE 写回，不需要再编码一次；
 * 解码的责任在这个文件里（多字节汉字切在字符中间只有这里看得见）。
 *
 * @param {any} upstreamBody 上游响应（`Response` / `ReadableStream` / 字符串都收）
 * @param {{ model?: string, includeUsage?: boolean, onAction?: (name: string) => void }} options
 */
export function translateSse(upstreamBody, { model, includeUsage = false, onAction } = {}) {
  const modelName = String(model ?? "").trim() || DEFAULT_MODEL
  const id = `chatcmpl-${randomUUID()}`
  const created = Math.floor(Date.now() / 1000)
  const state = { sentContent: "", sentReasoning: "" }
  /** 客户端断开时置位：让读循环在下一块就收手 */
  const control = { cancelled: false }

  const frame = (delta, finish = null) =>
    `data: ${JSON.stringify({
      id,
      object: "chat.completion.chunk",
      created,
      model: modelName,
      choices: [{ index: 0, delta, finish_reason: finish, logprobs: null }],
    })}\n\n`

  // usage 帧的形状是固定的 `choices: []`：OpenAI 的客户端只在空 choices 的帧里读 usage
  const usageFrame = (usage) =>
    `data: ${JSON.stringify({
      id,
      object: "chat.completion.chunk",
      created,
      model: modelName,
      choices: [],
      usage,
    })}\n\n`

  return new ReadableStream({
    async start(controller) {
      let closed = false
      const push = (text) => {
        if (closed) return
        try {
          controller.enqueue(text)
        } catch {
          closed = true // 客户端已经走了
        }
      }

      try {
        // 意图头先透出：反问（ask/review）在正文开始前就该让调用方知道
        notifyAction(upstreamBody, onAction)

        // 第一帧带 role，客户端靠它初始化 message
        push(frame({ role: "assistant", content: "" }))

        // 边流边发，只在两种情况下刹车：
        //   ① 已经看到信封开口 {"action": → 从那里起一律不发（末尾统一砍掉）；
        //   ② 尾部正好是开口的前半截（跨帧断开，比如这帧末尾只有一个 `{`）→ 留到下一帧再判。
        // 这样普通回答仍然是逐字流式（不改变增量边界），只有真出现信封时才停。
        let emitted = 0
        const MARK = /\{\s*"action"\s*:/i
        const PARTIAL = /\{\s*(?:"(?:a(?:c(?:t(?:i(?:o(?:n)?)?)?)?)?)?)?\s*:?\s*$/i
        // 模型常把信封当代码块写：```json ⏎ {"action":…} ⏎ ```
        // 开头是围栏就整体按住 —— 否则围栏先流出去、收尾再把正文取出来就没处放了（无法回撤）。
        const FENCE_START = /^\s*```/i
        const flushPrefix = () => {
          const acc = state.sentContent ?? ""
          const m = MARK.exec(acc)
          let safeLen
          if (FENCE_START.test(acc)) {
            safeLen = 0 // 可能是围栏包的信封：全部按住，等流结束再判定
          } else if (m) {
            safeLen = m.index // 信封开口之后一律不发
          } else {
            const p = PARTIAL.exec(acc)
            safeLen = p ? p.index : acc.length // 可能是开口的半截 → 先留着
          }
          if (safeLen > emitted) {
            push(frame({ content: acc.slice(emitted, safeLen) }))
            emitted = safeLen
          }
        }

        const done = await readUpstream(
          upstreamBody,
          (obj) => {
            const delta = parseDelta(obj, state)
            if (delta.reasoning) push(frame({ reasoning_content: delta.reasoning }))
            if (delta.content) flushPrefix()
          },
          control,
        )
        // 客户端已经走了：不要再补帧，也别把上游读下去
        if (control.cancelled || done.cancelled) {
          closed = true
          try {
            controller.close()
          } catch {
            /* 已被取消 */
          }
          return
        }

        // 收尾：处理信封，再把手里保留的那段发出去
        let finalText = stripAnswerEnvelope(state.sentContent ?? "")
        // 只有思考没有正文：把思考当正文补发。否则客户端显示一个空白回答，
        // 而用户看到的「模型没说话」其实只是它想完了没说。
        if (!finalText.trim() && state.sentReasoning) finalText = state.sentReasoning
        if (finalText.length > emitted) push(frame({ content: finalText.slice(emitted) }))
        emitted = finalText.length
        state.sentContent = finalText

        // 有帧但一个字都没有 → 显式报错，不做静默空回复（SPEC 铁律 4）
        if (!state.sentContent.trim()) {
          throw emptyFailure("上游返回了空回复（有数据帧但没有正文）")
        }

        // 上游不发 [DONE] 就关流是常态：finish_reason 必须由我们补上
        push(frame({}, "stop"))
        if (includeUsage) {
          const completion = estimateTokens(state.sentContent)
          push(usageFrame({ prompt_tokens: 0, completion_tokens: completion, total_tokens: completion }))
        }
        push(DONE_FRAME)
        closed = true
        try {
          controller.close()
        } catch {
          /* 已经关闭 */
        }
      } catch (err) {
        closed = true
        try {
          controller.error(err)
        } catch {
          /* 流已被取消 */
        }
      }
    },
    cancel() {
      // 客户端断开：标记取消，读循环下一块就 return，chunksOf 的 finally 顺手取消上游
      control.cancelled = true
    },
  })
}

/** JSON 字符串转义表（读信封里的答案用） */
const JSON_ESCAPES = { '"': '"', "\\": "\\", "/": "/", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" }
void JSON_ESCAPES

/**
 * 这个对象是不是上游的「动作信封」：`{action, taskCompletion?}`（键名大小写都认）。
 *
 * 上游把回答包在自己的 ACP 消息里，网页端会 `JSON.parse` 后只显示 `taskCompletion`。
 * 原样透给 OpenAI 客户端，用户看到的就是一坨 JSON。
 */
export function isActionEnvelope(obj) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return false
  const action = obj.action ?? obj.Action
  return typeof action === "string" && action.trim() !== ""
}

/**
 * 整段回答就是信封 → 取出 `taskCompletion`；不是信封就原样返回。
 *
 * 前缀 ```json 围栏先剥掉（模型常把 JSON 当代码块写）。
 */
export function unwrapAnswer(text) {
  const raw = String(text ?? "")
  const s = raw
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "")
    .trim()
  if (!s.startsWith("{")) return raw
  let obj
  try {
    obj = JSON.parse(s)
  } catch {
    return raw // 还在流、或模型自己写了花括号：不动它
  }
  if (!isActionEnvelope(obj)) return raw
  const completion = obj.taskCompletion ?? obj.TaskCompletion
  return typeof completion === "string" ? completion : raw
}

/**
 * 信封缀在正文**后面**（流式最常见的形态）：从尾部把它砍掉。
 *
 * 从最后一个 `{"action"` 往前试：第一个尾部能整体 `JSON.parse` 成功且前面还有正文的位置就砍。
 * 围栏算信封的一部分，不留在正文里。
 */
export function stripTrailingEnvelope(text) {
  const raw = String(text ?? "")
  const opening = /\{\s*"action"\s*:/gi
  const starts = []
  let m
  while ((m = opening.exec(raw))) starts.push(m.index)
  for (let k = starts.length - 1; k >= 0; k--) {
    let idx = starts[k]
    const before = raw.slice(0, idx)
    const fence = before.match(/```(?:json)?\s*$/i)
    if (fence) idx = before.length - fence[0].length
    const tail = raw
      .slice(starts[k])
      .trim()
      .replace(/\s*```$/, "")
      .trim()
    try {
      const obj = JSON.parse(tail)
      if (isActionEnvelope(obj) && raw.slice(0, idx).trim()) return raw.slice(0, idx).replace(/\s+$/, "")
    } catch {
      /* 从这里解析不成一个完整对象：试更靠前的开口 */
    }
  }
  return raw
}

/** 统一入口：整段信封 → 取 taskCompletion；尾部信封 → 砍掉；都不是 → 原样 */
export function stripAnswerEnvelope(text) {
  const raw = String(text ?? "")
  const whole = unwrapAnswer(raw)
  if (whole !== raw) return whole
  return stripTrailingEnvelope(raw)
}

/**
 * 非流式：把 SSE 流聚合成一个完整的 `chat.completion` 对象。
 *
 * 与流式共用同一套帧语义（`parseDelta`），两条路径不会各自漂移。
 */
export async function collectCompletion(upstreamBody, { model, onAction } = {}) {
  const modelName = String(model ?? "").trim() || DEFAULT_MODEL
  const state = { sentContent: "", sentReasoning: "" }

  notifyAction(upstreamBody, onAction)
  await readUpstream(upstreamBody, (obj) => {
    parseDelta(obj, state) // 累积发生在 state 上
  })

  let content = state.sentContent
  if (!content && state.sentReasoning) content = state.sentReasoning
  // 上游常把答案包进自己的动作信封：{"action":"completion","taskCompletion":"…"}
  // 直接透传用户会看到一堆带花括号的 JSON（实测 kimi-k3 就这样）
  content = stripAnswerEnvelope(content)
  if (!String(content).trim()) throw emptyFailure("上游返回了空回复（有数据帧但没有正文）")

  const message = { role: "assistant", content }
  if (state.sentReasoning) message.reasoning_content = state.sentReasoning

  return {
    id: `chatcmpl-${randomUUID()}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: modelName,
    choices: [{ index: 0, message, finish_reason: "stop", logprobs: null }],
  }
}
