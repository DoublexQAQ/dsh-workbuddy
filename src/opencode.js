/**
 * OpenCode Zen 网关（opencode 官方模型平台）—— 与 WorkBuddy 账号池完全无关的一条直连车道。
 *
 * 事实（2026-12-26 对本机 http 实测）：
 *   - 端点 `https://opencode.ai`，路径 `/zen/v1/chat/completions`（标准 OpenAI chat），
 *     模型表 `GET /zen/v1/models`（返回 `{object:'list', data:[{id,name,limit,cost,...}]}`，约 145 个）。
 *   - 鉴权 `Authorization: Bearer <opencode api key>`；免费模型同样需要 key（匿名走会 429
 *     `FreeUsageLimitError`）。
 *   - 定价从 `cost.text.input.price` / `cost.text.output.price` 读（美元/百万 token）；
 *     `price: 0` 就是免费。
 *
 * 这条车道**不套 WorkBuddy 指纹**（UA/产品头/会话 id 族都是伪造官方客户端用的，对方不认），
 * 也不进积分账本（它按美元计费，和 WorkBuddy 积分不是一回事）。
 *
 * @module src/opencode.js
 */

import fs from 'node:fs'
import path from 'node:path'

import { jsonRequest } from './http.js'

export const ZEN_ENDPOINT = 'https://opencode.ai'
export const ZEN_MODELS_PATH = '/zen/v1/models'
export const ZEN_CHAT_PATH = '/zen/v1/chat/completions'

/** 本地凭据文件：`~/.dsh-workbuddy/opencode.json`（0600 尽力而为）。 */
export function opencodeStateFile(stateDir) {
  return path.join(stateDir, 'opencode.json')
}

/**
 * 读取 OpenCode ZEN API key。优先级：环境变量 > 本地文件 > 配置。
 *
 * @param {object} input
 * @param {object} [input.config]
 * @param {string} [input.stateDir]
 * @returns {{apiKey?: string, source?: string}}
 */
export function readOpencodeKey({ config = {}, stateDir } = {}) {
  const fromConfig = typeof config.opencodeApiKey === 'string' && config.opencodeApiKey.trim() !== ''
    ? config.opencodeApiKey.trim()
    : undefined
  if (fromConfig !== undefined) return { apiKey: fromConfig, source: 'config' }
  const fromEnv = typeof process.env.OPENCODE_API_KEY === 'string' && process.env.OPENCODE_API_KEY.trim() !== ''
    ? process.env.OPENCODE_API_KEY.trim()
    : undefined
  if (fromEnv !== undefined) return { apiKey: fromEnv, source: 'env' }
  if (typeof stateDir === 'string' && stateDir !== '') {
    try {
      const parsed = JSON.parse(fs.readFileSync(opencodeStateFile(stateDir), 'utf8'))
      if (typeof parsed?.apiKey === 'string' && parsed.apiKey.trim() !== '') return { apiKey: parsed.apiKey.trim(), source: 'file' }
    } catch {
      /* 没存过 */
    }
  }
  return {}
}

/** 保存 API key 到本地文件（0600）。 */
export function writeOpencodeKey(stateDir, apiKey) {
  const file = opencodeStateFile(stateDir)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const temp = `${file}.tmp`
  fs.writeFileSync(temp, JSON.stringify({ apiKey: String(apiKey ?? '').trim(), savedAt: Date.now() }, undefined, 2))
  try {
    fs.chmodSync(temp, 0o600)
  } catch {
    /* Windows 无 0600 语义 */
  }
  fs.renameSync(temp, file)
}

/** 删除本地保存的 key。 */
export function clearOpencodeKey(stateDir) {
  try {
    fs.unlinkSync(opencodeStateFile(stateDir))
  } catch {
    /* 本来就没有 */
  }
}

/**
 * 从 Zen 拉模型清单（带缓存）。返回归一后的行：`{id, name, free, credits, contextWindow, maxOutput, vision, thinking, vendor, description}`。
 *
 * @param {object} input
 * @param {string} [input.apiKey]
 * @param {number} [input.ttlMs]
 * @param {AbortSignal} [input.signal]
 * @param {object} [input.cache]
 */
export async function fetchZenModels({ apiKey, ttlMs = 10 * 60_000, signal, cache } = {}) {
  const key = 'opencode:models'
  if (cache !== undefined && cache.has(key)) {
    const hit = cache.get(key)
    if (Date.now() - hit.at < ttlMs) return hit.value
  }
  const headers = { accept: 'application/json' }
  if (typeof apiKey === 'string' && apiKey !== '') headers.authorization = `Bearer ${apiKey}`
  const response = await jsonRequest({
    url: `${ZEN_ENDPOINT}${ZEN_MODELS_PATH}`,
    method: 'GET',
    headers,
    timeoutMs: 30_000,
    signal,
    keepAlive: false,
  })
  const rows = (Array.isArray(response.json?.data) ? response.json.data : [])
    .filter(row => row !== null && typeof row === 'object' && typeof row.id === 'string' && row.id !== '')
    .filter(row => isChatModel(row))
    .filter(row => isFreeZenModel(row))
    .map(normalizeZenRow)
  const value = { rows, at: Date.now() }
  if (cache !== undefined) cache.set(key, value)
  return value
}

/** Zen 模型行 -> 插件统一行形状（与 catalog.js 的 normalizeModelRow 对齐）。 */
export function normalizeZenRow(row) {
  const price = row?.cost?.text
  const inputPrice = Number(price?.input?.price ?? 0)
  const outputPrice = Number(price?.output?.price ?? 0)
  // 只有**确实有文本计价段**的行才算免费：纯音频/图片/视频模型（gpt-live-1、
  // grok-imagine-image-2.0、minimax-h3-video…）根本没有 cost.text，不能因为
  // 「读不到文本价 = 0」就被误判成免费塞进选择器。
  const hasTextCost = price !== undefined && price !== null
  const free = hasTextCost && inputPrice === 0 && outputPrice === 0
  const limit = row?.limit ?? {}
  const capabilities = row?.capabilities ?? {}
  const modalities = row?.modalities ?? {}
  const inputModalities = Array.isArray(modalities.input) ? modalities.input : ['text']
  const outputModalities = Array.isArray(modalities.output) ? modalities.output : ['text']
  return {
    id: String(row.id),
    name: String(row?.name ?? row.id),
    free,
    // 用美元/百万 token 当「倍率」展示会误导（与 WorkBuddy 积分不是一套单位）。
    // 这里只给免费/付费标记：paid 行 credits 记 undefined，description 里带实际美元价。
    credits: free ? 0 : undefined,
    vendor: typeof row?.owned_by === 'string' ? row.owned_by : undefined,
    description: typeof row?.description === 'string' && row.description !== '' ? row.description : undefined,
    contextWindow: Number(limit.context) || undefined,
    maxOutput: Number(limit.output) || undefined,
    vision: inputModalities.includes('image'),
    tools: capabilities?.tools?.supported !== false,
    thinking: capabilities?.reasoning?.supported === true,
    thinkingMandatory: false,
    inputPrice,
    outputPrice,
    hasTextCost,
    textChat: row?.type === 'chat' && inputModalities.includes('text') && outputModalities.includes('text') && hasTextCost,
  }
}

/** 只留能聊天的文本模型（音频/图片/视频/嵌入模型不进选择器）。 */
export function isChatModel(row) {
  if (row === null || typeof row !== 'object') return false
  if (row.type !== undefined && row.type !== 'chat') return false
  const modalities = row.modalities ?? {}
  const inputs = Array.isArray(modalities.input) ? modalities.input : ['text']
  const outputs = Array.isArray(modalities.output) ? modalities.output : ['text']
  if (inputs.includes('text') !== true) return false
  if (outputs.includes('text') !== true) return false
  // 有 cost 结构时必须带 text 段（纯音频/图片/视频模型的 cost 里只有 audio/image/video）。
  if (row.cost !== undefined && (row.cost === null || typeof row.cost !== 'object' || row.cost.text === undefined)) return false
  return true
}

/**
 * 只保留**免费**的 Zen 模型：用户只要免费模型，付费模型不进选择器。
 * 判据与 normalizeZenRow 一致：必须有文本计价段，且 input/output 价格都为 0。
 */
export function isFreeZenModel(row) {
  const price = row?.cost?.text
  if (price === undefined || price === null) return false
  const inputPrice = Number(price?.input?.price ?? NaN)
  const outputPrice = Number(price?.output?.price ?? NaN)
  return Number.isFinite(inputPrice) && Number.isFinite(outputPrice) && inputPrice === 0 && outputPrice === 0
}

/** 供选择器显示的 Zen 行（名字后带免费/付费标记）。 */
export function zenDisplayName(row) {
  return row.free === true ? `${row.name} · 免费` : row.name
}

/**
 * 构造 Zen chat 请求体：标准 OpenAI chat，不需要 WorkBuddy 那套会话 id / previous_response_id /
 * modalities 字段。
 */
export function zenBody(profile, { model, messages, tools, temperature, maxTokens, reasoningEffort }) {
  const body = { model, messages, stream: true, stream_options: { include_usage: true } }
  if (Array.isArray(tools) && tools.length > 0) {
    body.tools = tools
    body.tool_choice = 'auto'
  }
  if (typeof temperature === 'number') body.temperature = temperature
  if (Number.isFinite(Number(maxTokens)) && Number(maxTokens) > 0) body.max_tokens = Number(maxTokens)
  if (typeof reasoningEffort === 'string' && reasoningEffort !== '') body.reasoning_effort = reasoningEffort
  return body
}
