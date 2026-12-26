/**
 * DSH 的 provider 适配器。
 *
 * 它按**结构化契约**满足 `ctx.llm.registerAdapter()`——内核是按「方法能不能调用」
 * 校验的，不做 `instanceof`，所以这里不需要导入任何 `@deepseek-ai/*` 基类，
 * 也就不会把插件钉死在某个内核版本上。
 *
 * 一次调用的顺序固定为：
 *
 * ```
 * 凭据(登录/刷新) -> 历史配对修复 -> 消息投影 -> 正文指纹清洗 -> 组装官方请求
 *   -> 出站 -> SSE -> DSH StreamChunk
 * ```
 *
 * 任何一步失败都变成终局 chunk（`error` / `aborted`），而不是抛给内核，
 * 这样 DSH 能把失败原因原样呈现给用户，重试策略也仍然按 provider 声明生效。
 *
 * @module src/adapter.js
 */

import { buildHeaders, isBalanceExhausted } from './identity.js'
import { displayDescription, displayName } from './catalog.js'
import { DegradeWindow, NEUTRAL_SYSTEM, isSecurityRejection, neutralizeChatBody } from './prompt.js'
import { openStream, TransportError } from './http.js'
import { needsVision, padEmptyMessages, repairToolPairing, toChatMessages, toToolDefs } from './messages.js'
import { sanitizeOutbound } from './sanitize.js'
import { readChatStream } from './stream.js'
import { DEFAULT_CONTEXT_WINDOW, DEFAULT_MAX_OUTPUT, EFFORT_MAP, PLATFORMS } from './platform.js'
import { fetchZenModels, zenBody, zenDisplayName } from './opencode.js'

/** 模型 id 尾部可能带着 `(high)` 之类的档位后缀，查表前先剥掉。 */
export function baseModelId(model) {
  return String(model ?? '').replace(/\([^()]+\)\s*$/, '').trim()
}

/** 声明给 DSH 的思考强度菜单。 */
const EFFORTS = Object.freeze([
  { id: 'low', name: '低', description: '更快，思考更少' },
  { id: 'medium', name: '中', description: '默认档' },
  { id: 'high', name: '高', description: '上游 thinking 打开，最慢' },
])

export class WorkBuddyAdapter {
  /**
   * @param {object} deps
   * @param {(route: string) => object} deps.profileFor
   * @param {(route: string) => import('./session.js').SessionStore} deps.sessionFor
   * @param {(route: string) => import('./identity.js').IdentityStore} deps.identityFor
   * @param {object} deps.config
   * @param {{debug?: Function, warn?: Function, info?: Function}} [deps.logger]
   * @param {(event: object) => void} [deps.record] - 诊断记录（脱敏后的出站摘要）
   */
  constructor(deps) {
    this.deps = deps
    this.logger = deps.logger ?? {}
    /** 内容安全降级窗口：某条路由被 system 指纹拦过后，当天剩余时间直接走中性提示词。 */
    this.degrade = new DegradeWindow()
  }

  /** @param {string} provider */
  providerInfo(provider) {
    const profile = this.deps.profileFor(provider)
    return { id: provider, name: profile?.label ?? provider }
  }

  /**
   * 重试策略：**顶层**放退避字段（内核直接读这几个字段，嵌在 `backoff` 里会让
   * 每次延迟变成 NaN，进而被持久日志拒收）。
   *
   * 频控与凭据类失败刻意不在可重试集合里：上游的 retry-after 是「越来越大」的形状，
   * 自动重试只会把一次配额墙变成三次。
   */
  providerRetryPolicy() {
    return Object.freeze({
      mode: 'normal',
      maxRetries: 1,
      retryableCodes: Object.freeze(['EMPTY_RESPONSE', 'SERVER', 'TIMEOUT', 'TRANSPORT']),
      initialDelayMs: 800,
      maxDelayMs: 8000,
      jitterRatio: 0.2,
    })
  }

  /** 上游没有统一的图像计价协议：不声明，交给宿主自己的估算。 */
  imageRequestPricing() {
    return undefined
  }

  /** 视觉请求的目标尺寸（上游把图片下载成 data URI 再内联）。 */
  imageRequestTarget(provider, model, image) {
    const maxBytes = Number(this.deps.config.imageMaxBytes ?? 4 * 1024 * 1024)
    const width = Number(image?.width) > 0 ? Number(image.width) : 1568
    const height = Number(image?.height) > 0 ? Number(image.height) : 1568
    void provider
    void model
    return { width, height, maxBytes }
  }

  /**
   * 模型选择器里的清单。
   *
   * 名字里**必须**带计价（`免费` / `×0.29`）：DSH 的模型选择器按 provider 分组、
   * 稳定显示的只有 name，所以「是不是免费、倍率多少」只有写进 name 才看得见。
   * 数据来自该账号可见的上游模型目录（倍率是**按账号权限**下发的），取不到就回落静态表。
   *
   * @param {string} provider
   */
  async listModels(provider) {
    const profile = this.deps.profileFor(provider)
    const zen = profile?.openaiCompat === true
    const staticRows = (profile?.models ?? []).map(entry => ({
      provider,
      id: entry.id,
      // Zen 的静态回落行也按免费模型显示（清单只收免费模型）。
      name: zen ? `${entry.name} · 免费` : entry.name,
      description: zen
        ? `免费${entry.efforts ? ' · 可调思考' : ''}${entry.vision ? ' · 视觉' : ''}`
        : (entry.efforts ? '思考强度可调 · 倍率未知' : undefined),
      inputModalities: entry.vision ? ['text', 'image'] : ['text'],
    }))
    const rows = await this.catalogRows(provider)
    if (rows.length === 0) return staticRows
    const hidden = new Set(Array.isArray(this.deps.config.hideModels) ? this.deps.config.hideModels : [])
    return rows
      .filter(row => row.id !== '' && hidden.has(row.id) !== true)
      .map(row => ({
        provider,
        id: row.id,
        // Zen 行没有 WorkBuddy 积分倍率：免费标「免费」，付费只写名字（美元价放 description）。
        name: zen ? zenDisplayName(row) : displayName(row),
        description: zen
          ? zenDescription(row)
          : displayDescription(row),
        inputModalities: row.vision === true ? ['text', 'image'] : ['text'],
      }))
  }

  /**
   * 取本路由当前账号可见的上游模型目录（带缓存；没有账号或取不到就回落静态表）。
   *
   * OpenCode Zen 是直连 OpenAI 兼容网关，没有「账号池」——模型清单直接从 Zen 的
   * `/zen/v1/models` 拉（需要 key 才有免费额度），行形状统一成插件内部行。
   *
   * @param {string} provider
   * @returns {Promise<object[]>}
   */
  async catalogRows(provider) {
    const profile = this.deps.profileFor(provider)
    if (profile?.openaiCompat === true) {
      const cache = this.deps.zenCache ?? (this.deps.zenCache = new Map())
      try {
        const { apiKey } = this.deps.opencodeKey?.() ?? {}
        const fetched = await this.deps.zenModels?.({ apiKey, cache, ttlMs: this.deps.config.catalogTtlMs })
          ?? await fetchZenModels({ apiKey, cache, ttlMs: this.deps.config.catalogTtlMs })
        return Array.isArray(fetched?.rows) ? fetched.rows : []
      } catch {
        return []
      }
    }
    const catalog = this.deps.catalog
    const accounts = this.deps.accounts
    if (catalog === undefined || accounts === undefined) return []
    const account = accounts.active(provider)
    if (account === undefined) return []
    const cached = catalog.peek({ route: provider, account })
    if (cached !== undefined && Array.isArray(cached.rows) && cached.rows.length > 0) return cached.rows
    try {
      const session = this.deps.sessionFor(provider)
      const auth = await session.credentialsFor(account)
      const fetched = await catalog.get({ route: provider, account, auth, config: this.deps.config })
      return Array.isArray(fetched.rows) ? fetched.rows : []
    } catch {
      return []
    }
  }

  /**
   * @param {string} provider
   * @param {string} model
   */
  async resolveModel(provider, model) {
    const profile = this.deps.profileFor(provider)
    const id = baseModelId(model)
    const entry = (profile?.models ?? []).find(candidate => candidate.id === id)
    const catalogRow = (await this.catalogRows(provider)).find(row => row.id === id)
    const contextWindow = Number(catalogRow?.contextWindow) || Number(entry?.contextWindow) || Number(this.deps.config.contextWindow) || DEFAULT_CONTEXT_WINDOW
    const defaultMaxTokens = Number(catalogRow?.maxOutput) || Number(entry?.maxOutput) || Number(this.deps.config.maxTokens) || DEFAULT_MAX_OUTPUT
    const thinking = catalogRow?.thinking === true || (catalogRow === undefined && entry?.efforts === true)
    const reasoning = thinking
      ? { efforts: EFFORTS, defaultEffort: normaliseEffort(catalogRow?.defaultEffort) }
      : undefined
    return {
      provider,
      id: entry?.id ?? id,
      name: catalogRow?.name ?? entry?.name ?? id,
      inputModalities: (catalogRow?.vision === true || entry?.vision === true) ? ['text', 'image'] : ['text'],
      context: { contextWindow },
      defaultMaxTokens,
      ...(reasoning === undefined ? {} : { reasoning }),
    }
  }

  /**
   * 绑定一次调用：模型元信息 + 派发闭包。
   *
   * @param {string} provider
   * @param {string} model
   */
  async prepareCall(provider, model) {
    const resolved = await this.resolveModel(provider, model)
    return {
      model: resolved,
      stream: options => this.stream({ ...options, provider, model: resolved.id }),
    }
  }

  /**
   * 一次模型调用的入口（DSH 直接调用这条）。
   *
   * 原生 async generator 的 `return` 会排在 pending 的 `next` 之后，所以先取消出站请求，
   * 才能立刻退出——否则用户点「停止」后要等上游把整轮吐完。
   *
   * @param {object} options - GenerateOptions
   */
  stream(options) {
    const controller = new AbortController()
    const onAbort = () => controller.abort(options.signal?.reason)
    if (options.signal?.aborted === true) onAbort()
    else options.signal?.addEventListener('abort', onAbort, { once: true })
    const iterator = this.runStream({ ...options, signal: controller.signal })
    const cleanup = () => options.signal?.removeEventListener('abort', onAbort)
    const step = async (method, value) => {
      try {
        const row = await iterator[method](value)
        if (row.done === true) cleanup()
        return row
      } catch (error) {
        cleanup()
        throw error
      }
    }
    return {
      [Symbol.asyncIterator]() {
        return this
      },
      next: value => step('next', value),
      return: value => {
        controller.abort()
        cleanup()
        return step('return', value)
      },
      throw: error => {
        controller.abort(error)
        cleanup()
        return step('throw', error)
      },
    }
  }

  /**
   * 一轮真实调用。
   *
   * @param {object} options - GenerateOptions（signal 已换成内部 controller 的）
   */
  async * runStream(options) {
    const provider = String(options.provider ?? 'workbuddy')
    const profile = this.deps.profileFor(provider)
    if (profile === undefined) {
      yield errorChunk(`unknown provider route "${provider}"`, 'CLIENT')
      return
    }
    // OpenCode Zen：标准 OpenAI 兼容直连，不套 WorkBuddy 账号池/指纹/积分账本。
    if (profile.openaiCompat === true) {
      yield* this.runZenStream(options, profile)
      return
    }
    const session = this.deps.sessionFor(provider)
    const identity = this.deps.identityFor(provider)
    const requestedModel = baseModelId(options.model)
    let model = requestedModel
    let entry = (profile.models ?? []).find(candidate => candidate.id === model)

    // 没有账号是**最常见的「用不了」**：给一句能照着做的错误，而不是让上游回 401。
    // （账号按路由隔离：国内账号不能给海外路由用，反之亦然。）
    const accounts = this.deps.accounts
    /** 本轮模型轮换链（用于报错时点名），默认就是请求的那一个。 */
    let modelChain = [requestedModel]
    if (accounts !== undefined) {
      // 模型轮换链：用户选定 3–4 个模型按顺序 fallback；整条链在该账号上都被禁用
      // 就自动换账号，新账号从链的第一个模型重新试。pickForModel 一次给出账号 + 模型。
      const picked = accounts.pickForModel(provider, requestedModel)
      modelChain = Array.isArray(picked.chain) && picked.chain.length > 0 ? picked.chain : [requestedModel]
      if (picked.account === undefined) {
        const others = accounts.all().length
        if (picked.chainExhausted === true) {
          yield errorChunk(
            `模型链 [${modelChain.join(' → ')}] 在所有 ${profile.label} 账号上都被禁用（模型下线 / 无权限 / 限流）。`
            + '明天（北京日）自动解除，或在「设置 → WorkBuddy 账号」里换一组模型 / 手动清空禁用记录。',
            'CLIENT',
          )
        } else if (picked.allDrained === true) {
          // 全部账号余额都低于下限：停止使用，点名每个账号的余额，用户自己去充值/等签到回血。
          const detail = picked.drained
            .map(row => `${row.nickname ?? row.uid ?? row.id}：${row.credits}`)
            .join('，')
          yield errorChunk(
            `所有 ${profile.label} 账号的积分都已低于 ${accounts.creditFloor}，本路由停止使用（${detail}）。等每日签到回血或充值后自动恢复。`,
            'CLIENT',
          )
        } else {
          yield errorChunk(
            others === 0
              ? `还没有登录账号：打开「设置 → WorkBuddy 账号」登录一个（当前路由 ${profile.label}）`
              : `路由 ${profile.label} 下没有账号：你登录的 ${others} 个账号属于另一个平台，请在这个路由下也登录一个`,
            'CREDENTIAL',
          )
        }
        return
      }
      if (typeof picked.model === 'string' && picked.model !== '' && picked.model !== model) {
        model = picked.model
        entry = (profile.models ?? []).find(candidate => candidate.id === model)
        this.logger.info?.(`workbuddy: 模型链生效，本轮用 ${model}`)
      }
    }

    let credentials
    try {
      credentials = await session.ensureAuth({ signal: options.signal })
    } catch (error) {
      yield errorChunk(error instanceof Error ? error.message : String(error), 'CREDENTIAL')
      return
    }
    if (credentials.accessToken === undefined) {
      yield errorChunk(`没有可用的 ${profile.label} 凭据（token 缺失或已过期）`, 'CREDENTIAL')
      return
    }
    if (profile.deviceToken && session.deviceToken() === undefined) {
      // 国内版的一设备一账号：没有 device token 就**不发假的**，按纯 JWT 走。
      // 实测（2026-10-21）国内 chat 端点在没有 device token 时依然 200 并正常流式，
      // 所以这条只记 debug，不当成故障——它只在平台真的收紧时才需要补。
      this.logger.debug?.(`workbuddy: ${profile.label} 未配置 x-device-token，本次按纯 JWT 出站`)
    }

    // ── 请求体 ────────────────────────────────────────────────────────────────
    const repaired = repairToolPairing(options.messages ?? [])
    const projected = toChatMessages(repaired, {
      onImageDropped: reason => this.logger.debug?.(`workbuddy: dropped an image block (${reason}); 该路由暂不做视觉内联`),
    })
    const tools = toToolDefs(options.tools ?? [])
    // 内容安全降级期：直接把 system 换成中性提示词，不再先撞一次 400。
    const degraded = this.degrade.isActive(provider)
    const sanitized = sanitizeOutbound({
      system: degraded ? undefined : options.system,
      messages: projected,
      options: this.deps.config.sanitize ?? {},
    })
    const messages = [...sanitized.messages]
    if (degraded) {
      // neutralizeChatBody 返回处理后的对象：拿回它的 messages，别指望原地改本地数组。
      messages.splice(0, messages.length, ...neutralizeChatBody({ messages }).messages)
    } else if (typeof sanitized.system === 'string' && sanitized.system !== '') {
      const first = messages[0]
      if (first?.role === 'system') messages[0] = { role: 'system', content: `${sanitized.system}\n\n${first.content}` }
      else messages.unshift({ role: 'system', content: sanitized.system })
    }
    // 国际版实测硬规则：messages 首条必须是 system，否则 400
    // `first message is not system prompt`。降级分支给的中性 system 已在首位，这里
    // 只兜「宿主这轮压根没传 system」的情况，官方客户端在这条上补的也是这句。
    if (profile.requiresSystemFirst === true && messages[0]?.role !== 'system') {
      messages.unshift({ role: 'system', content: NEUTRAL_SYSTEM })
    }

    const chain = identity.chainFor(options.sessionId, this.deps.config.conversationIdFormat)
    // 国内域实测硬校验（2026-11-16）：user 消息 content 为空（`[]` 或 `[{text:''}]`）
    // 直接 400 `a message has empty content`。清洗掏空、图片块被丢弃都会造成这种形状，
    // 而且一旦进了持久历史就会**每轮都 400**。发出去之前统一补位。
    const body = {
      model: entry?.id ?? model,
      messages: padEmptyMessages(messages),
      stream: true,
    }
    // 官方客户端用会话 id + previous_response_id 串同一条对话；这也是上游做额度/风控计账的键。
    body.conversation_id = chain.conversationId
    const previous = identity.previousResponseId(chain.key)
    if (previous !== undefined) body.previous_response_id = previous
    if (tools.length > 0) {
      body.tools = tools
      body.tool_choice = 'auto'
    }
    if (typeof options.temperature === 'number') body.temperature = options.temperature
    const maxTokens = Number(options.maxTokens) || Number(entry?.maxOutput) || Number(this.deps.config.maxTokens) || DEFAULT_MAX_OUTPUT
    body.max_tokens = maxTokens
    if (entry?.vision === true && needsVision(repaired)) body.modalities = ['text', 'image']
    if (entry?.requireEffort === true && options.reasoningEffort === undefined) {
      // glm-5.1 不带 reasoning_effort 会被上游拒（code 11150），官方客户端会补一个默认档。
      body.reasoning_effort = 'medium'
    }
    if (typeof options.reasoningEffort === 'string') {
      body.reasoning_effort = EFFORT_MAP[options.reasoningEffort] ?? options.reasoningEffort
    }
    for (const [key, value] of Object.entries(this.deps.config.bodyExtras ?? {})) body[key] = value

    const headers = buildHeaders({
      profile,
      auth: credentials,
      deviceToken: session.deviceToken(),
      session: chain,
      stream: true,
      userAgent: this.deps.config.userAgent,
      extra: this.deps.config.headerExtras,
    })

    this.deps.record?.({
      at: Date.now(),
      provider,
      model: body.model,
      endpoint: `${profile.endpoint}${profile.chatPath}`,
      headerNames: Object.keys(headers),
      body,
      sanitize: sanitized.report,
    })

    // ── 出站 ──────────────────────────────────────────────────────────────────
    try {
      const response = await openStream({
        url: `${profile.endpoint}${profile.chatPath}`,
        method: 'POST',
        headers,
        body,
        signal: options.signal,
        timeoutMs: Number(this.deps.config.requestTimeoutMs ?? 120_000),
        // 上游不接收 gzip 请求体（实测 400），默认不压；配置给正数才会压。
        gzipThresholdBytes: Number(this.deps.config.gzipThresholdBytes ?? 0),
        keepAlive: this.deps.config.keepAlive !== false,
      })
      const reader = readChatStream(response.lines, {
        onResponseId: id => identity.noteResponseId(chain.key, id),
      })
      let last
      while (true) {
        const row = await reader.next()
        if (row.done === true) {
          last = row.value
          break
        }
        yield row.value
      }
      if (last !== undefined && last.sawText !== true && last.sawReasoning !== true && last.sawToolCall !== true && last.sawFinish !== true) {
        // HTTP 200 但一帧不给：上游对超长上下文的一种「静默拒绝」形状。
        yield errorChunk('upstream answered 200 with no stream frames', 'EMPTY_RESPONSE')
        return
      }
      // 记下这一轮**真实扣掉的积分**（末帧 usage.credit；免费模型就是 0）。
      // 设置页会把它显示成「上次消耗」，这比「倍率 × token」的估算可靠。
      const account = this.deps.accounts?.active?.(provider)
      if (account !== undefined && last !== undefined && (last.credit !== undefined || last.usage !== undefined)) {
        this.deps.accounts.recordUsage(account.id, {
          model: body.model,
          credit: last.credit,
          inputTokens: last.usage?.inputTokens,
          outputTokens: last.usage?.outputTokens,
        })
        if (last.credit !== undefined) {
          this.logger.debug?.(`workbuddy: ${body.model} 本轮消耗 ${last.credit} 积分（账号 ${account.nickname ?? account.uid ?? account.id}）`)
        }
      }
    } catch (error) {
      if (options.signal?.aborted === true) {
        yield abortChunk('aborted', error)
        return
      }
      const failure = toLlmFailure(error)
      // 内容安全拒答（unapproved channel / blocked by security policy）：拦的是 system
      // 提示词的内容，不是账号也不是凭据——换号重发照样 400。解法：删掉客户端 system，
      // 换内置中性提示词**同请求内重试一次**；仍被拦说明用户内容自己撞了审核，如实上抛。
      if (isSecurityRejection(failure.message) && options.securityRetry !== true && this.deps.config.promptMode !== 'passthrough') {
        const until = this.degrade.engage(provider)
        this.logger.warn?.(`workbuddy: 上游按内容安全策略拒掉了本次 system（${failure.message}）；已降级为中性提示词重试，并持续到 ${new Date(until).toISOString()}`)
        yield* this.runStream({ ...options, securityRetry: true })
        return
      }
      if (failure.code === 'CREDENTIAL'
        && options.retryAfterAuth !== true
        && this.deps.config.autoRefresh !== false
        && (await session.refresh())) {
        this.logger.debug?.('workbuddy: retried once after a credential rejection')
        yield* this.runStream({ ...options, retryAfterAuth: true })
        return
      }
      // 上游点名「积分/额度不足」（402 或余额文案）：这个账号的已知余额直接归零，
      // 于是下一次调用就会被积分闸门切到别的账号——不需要再猜，也不浪费请求。
      if (this.deps.accounts !== undefined && isBalanceExhausted(failure)) {
        const drainedAccount = this.deps.accounts.active(provider)
        if (drainedAccount !== undefined && Number.isFinite(Number(drainedAccount.credits))) {
          this.deps.accounts.update(drainedAccount.id, { credits: 0, creditsAt: Date.now(), lastError: { at: Date.now(), message: failure.message } })
          this.logger.warn?.(`workbuddy: 上游报 ${drainedAccount.nickname ?? drainedAccount.id} 额度不足，已按 0 记账并交给积分闸门切换`)
        }
      }
      // ── 失败分两类，别混着处理 ─────────────────────────────────────────────
      //   · 模型级：MODEL(11102 下线) / PERMISSION(11158 该号不能用这个模型)
      //     → 换号**解决不了**，同一个模型在别的号上一样被拒。只有 RATE_LIMIT
      //       （6004 / 14003 / 429）可能是号级冷却，才值得换号。
      //   · 账号级：CREDENTIAL / 余额见底 / 429
      //     → 换号才有意义。
      const modelOnly = failure.code === 'MODEL' || failure.code === 'PERMISSION'
      const chain = this.deps.accounts?.modelChain ?? []

      // ① 有链：只把**这个模型**在这个号上标禁用，同一个号换链里的下一个重试。
      //    整条链在这个号上都被禁了，才交给 ② 去换号。
      if (this.deps.accounts !== undefined && modelOnly && chain.length > 0
        && Number(options.chainRetries ?? 0) < 8) {
        const current = this.deps.accounts.active(provider)
        if (current !== undefined) {
          this.deps.accounts.blockModel(current.id, model, `${failure.code}: ${failure.message}`)
          const next = this.deps.accounts.chainForAccount(current, requestedModel)
          this.logger.warn?.(`workbuddy: ${model} 在 ${current.nickname ?? current.id} 上被禁用（${failure.code}）`
            + (next.exhausted === true ? '，该账号的模型链已空，准备换号' : `，同账号改用 ${next.model}`))
          if (next.exhausted !== true) {
            yield* this.runStream({ ...options, retryAfterAuth: false, chainRetries: Number(options.chainRetries ?? 0) + 1 })
            return
          }
        }
      }

      // ② 没有链 + 模型级失败：这个模型本身不可用，换号只会把整池账号挨个撞一遍。
      //    直接如实报错，账号一个都不动（不写 lastError，不切当前账号）。
      if (this.deps.accounts !== undefined && modelOnly && chain.length === 0) {
        this.logger.warn?.(`workbuddy: ${model} 被上游拒绝（${failure.code}），换账号同样无效，本次不轮换`)
        yield { type: 'finish', reason: { kind: 'error', failure } }
        return
      }

      // ③ 换号重发：只对「这个账号被拒」这类失败做，且每个账号最多试一次。
      //    RATE_LIMIT 留在这里 —— 它可能是号级冷却，换个号就能继续。
      if (this.deps.accounts !== undefined && this.deps.config.failover !== false) {
        const tried = Array.isArray(options.triedAccounts) ? options.triedAccounts : []
        const rejected = this.deps.accounts.active(provider)
        if (rejected !== undefined && !tried.includes(rejected.id)) {
          this.deps.accounts.noteFailure(rejected.id, failure)
          const switchable = failure.code === 'CREDENTIAL' || isBalanceExhausted(failure) || failure.code === 'RATE_LIMIT'
          if (switchable) {
            const next = this.deps.accounts.failover(provider, [...tried, rejected.id], requestedModel)
            if (next !== undefined && next.id !== rejected.id) {
              this.logger.info?.(`workbuddy: ${rejected.nickname ?? rejected.id} 被上游拒绝（${failure.code}），本轮换到 ${next.nickname ?? next.id} 重发`)
              yield* this.runStream({ ...options, triedAccounts: [...tried, rejected.id], retryAfterAuth: false })
              return
            }
          }
        }
      }
      yield { type: 'finish', reason: { kind: 'error', failure } }
    }
  }

  /**
   * OpenCode Zen 车道：标准 OpenAI 兼容请求，不碰 WorkBuddy 账号池 / 指纹头 / 积分账本。
   *
   * 鉴权用 `~/.dsh-workbuddy/opencode.json`（或 OPENCODE_API_KEY / config.opencodeApiKey）里的
   * API key。没 key 直接给一句可行动的提示，而不是让上游回 401。
   *
   * @param {object} options
   * @param {object} profile
   */
  async * runZenStream(options, profile) {
    const { apiKey } = this.deps.opencodeKey?.() ?? {}
    if (typeof apiKey !== 'string' || apiKey === '') {
      yield errorChunk(
        '还没有配置 OpenCode API key：打开「设置 → WorkBuddy 账号」填一个（在 opencode.ai 后台领取），'
        + '或设环境变量 OPENCODE_API_KEY',
        'CREDENTIAL',
      )
      return
    }
    const requestedModel = baseModelId(options.model)
    // 这条车道只跑免费模型：模型清单本身已经过滤成免费，这里再拦一次
    // （用户手填/历史配置里的付费模型 id 不该悄悄扣钱）。
    try {
      const freeRows = await this.catalogRows(provider)
      if (freeRows.length > 0 && freeRows.some(row => row.id === requestedModel) !== true) {
        yield errorChunk(
          `opencode 路由只允许免费模型：${requestedModel} 不是免费模型（或已下架）。`
          + `可选：${freeRows.slice(0, 8).map(row => row.id).join('、')}${freeRows.length > 8 ? ' 等' : ''}`,
          'CLIENT',
        )
        return
      }
    } catch {
      /* 清单拉不到就不拦，让上游自己判 */
    }
    const entry = (profile.models ?? []).find(candidate => candidate.id === requestedModel)
    const repaired = repairToolPairing(options.messages ?? [])
    const projected = toChatMessages(repaired)
    const messages = [...projected]
    if (typeof options.system === 'string' && options.system !== '') {
      const first = messages[0]
      if (first?.role === 'system') messages[0] = { role: 'system', content: `${options.system}\n\n${first.content}` }
      else messages.unshift({ role: 'system', content: options.system })
    }
    const tools = toToolDefs(options.tools ?? [])
    const maxTokens = Number(options.maxTokens) || Number(entry?.maxOutput) || Number(this.deps.config.maxTokens) || undefined
    const body = zenBody(profile, {
      model: requestedModel,
      messages: padEmptyMessages(messages),
      tools,
      temperature: options.temperature,
      maxTokens,
      reasoningEffort: typeof options.reasoningEffort === 'string' ? (EFFORT_MAP[options.reasoningEffort] ?? options.reasoningEffort) : undefined,
    })
    const headers = {
      authorization: `Bearer ${apiKey}`,
      'content-type': 'application/json',
      accept: 'text/event-stream',
    }
    try {
      const response = await openStream({
        url: `${profile.endpoint}${profile.chatPath}`,
        method: 'POST',
        headers,
        body,
        signal: options.signal,
        timeoutMs: Number(this.deps.config.requestTimeoutMs ?? 120_000),
        gzipThresholdBytes: 0,
        keepAlive: this.deps.config.keepAlive !== false,
      })
      const reader = readChatStream(response.lines, {})
      let last
      while (true) {
        const row = await reader.next()
        if (row.done === true) {
          last = row.value
          break
        }
        yield row.value
      }
      if (last !== undefined && last.sawText !== true && last.sawReasoning !== true && last.sawToolCall !== true && last.sawFinish !== true) {
        yield errorChunk('opencode zen answered 200 with no stream frames', 'EMPTY_RESPONSE')
      }
    } catch (error) {
      if (options.signal?.aborted === true) {
        yield abortChunk('aborted', error)
        return
      }
      const failure = toLlmFailure(error)
      // 免费额度用尽（429 FreeUsageLimitError）给一句可行动的话，别把上游英文原文糊上去。
      if (/FreeUsageLimitError|Free usage limit/i.test(failure.message)) {
        yield { type: 'finish', reason: { kind: 'error', failure: { ...failure, message: 'OpenCode Zen 免费额度已用完（订阅 OpenCode Go 或换付费模型）' } } }
        return
      }
      yield { type: 'finish', reason: { kind: 'error', failure } }
    }
  }
}

/** Zen 行的说明：免费/美元价 + 上下文 + 思考/工具能力。 */
function zenDescription(row) {
  const parts = []
  if (row?.free === true) parts.push('免费')
  else if (Number.isFinite(Number(row?.inputPrice)) && Number.isFinite(Number(row?.outputPrice))) {
    parts.push(`$${row.inputPrice}/M 入 · $${row.outputPrice}/M 出`)
  }
  if (row?.contextWindow !== undefined) parts.push(`上下文 ${Math.round(row.contextWindow / 1000)}K`)
  if (row?.thinking === true) parts.push('可调思考')
  if (row?.vision === true) parts.push('视觉')
  return parts.join(' · ') || undefined
}

/** 把上游的默认思考档归一成我们声明的三个 id 之一。 */
function normaliseEffort(value) {
  const text = String(value ?? '').toLowerCase()
  if (text === 'low' || text === 'minimal') return 'low'
  if (text === 'high' || text === 'xhigh' || text === 'max') return 'high'
  return 'medium'
}

/** 把任意异常压成 DSH 的失败对象。 */
function toLlmFailure(error) {
  if (error instanceof TransportError) {
    const failure = { message: error.message, code: error.code }
    if (error.status !== undefined) failure.status = error.status
    if (error.providerRetryAfterMs !== undefined) failure.providerRetryAfterMs = error.providerRetryAfterMs
    if (error.requestId !== undefined) failure.requestId = error.requestId
    return failure
  }
  return {
    message: error instanceof Error ? error.message : String(error),
    code: typeof error?.code === 'string' ? error.code : 'SERVER',
  }
}

function errorChunk(message, code) {
  return { type: 'finish', reason: { kind: 'error', failure: { message, code } } }
}

function abortChunk(message, cause) {
  return {
    type: 'finish',
    reason: { kind: 'aborted', failure: { message, code: 'ABORTED', ...(cause instanceof Error ? { detail: cause.message } : {}) } },
  }
}

export { PLATFORMS }