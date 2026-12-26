/**
 * 插件自己的同源 HTTP 面（设置页读它，不是 Remote 绑定）。
 *
 * 为什么用 `webServer.register` 而不是带类型的 Remote：后者要求宿主侧的生成式 schema
 * 接线，而这条路由在任何内核线上都由同一个宿主进程提供，与 DSH 版本解耦——
 * 这也是该生态里同类插件的通行做法。
 *
 * 安全边界（本机回环上的一个明文接口，按最坏情况设计）：
 *
 * - **只接受回环 Host**：`Host` 头不是 127.0.0.1 / localhost / [::1] 一律 403。
 *   防的是 DNS rebinding 与「网页偷偷 POST 到本机端口」这类跨站调用。
 * - **绝不下发凭据**：所有响应都走 `AccountsStore.view()`，里面没有任何 token 字段。
 * - **请求体上限 64KiB**：这个接口只收 id 与几个开关。
 *
 * @module src/api.js
 */

import { cstParts } from './schedule.js'
import { clearOpencodeKey, readOpencodeKey, writeOpencodeKey } from './opencode.js'

export const API_PREFIX = '/api/workbuddy'
// 导入 50 个账号的 JWT（每个约 1.5KB）会超过 64KB；上限放宽到 512KB。
const MAX_BODY_BYTES = 512 * 1024
/** 只有回环来源的请求才被受理。 */
export function isLoopbackRequest(req) {
  const host = String(req.headers?.host ?? '')
  const name = host.startsWith('[') ? host.slice(0, host.indexOf(']') + 1) : host.split(':')[0]
  return name === '127.0.0.1' || name === 'localhost' || name === '::1' || name === '[::1]' || name === ''
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload)
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.setHeader('x-content-type-options', 'nosniff')
  res.end(body)
}

async function readBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) throw new Error('request body too large')
    chunks.push(chunk)
  }
  if (chunks.length === 0) return {}
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (text === '') return {}
  try {
    const parsed = JSON.parse(text)
    return parsed !== null && typeof parsed === 'object' ? parsed : {}
  } catch {
    throw new Error('invalid JSON body')
  }
}

/**
 * 登录尝试登记处：一次授权对应一个 `state`，设置页轮询它的状态。
 *
 * 授权在**浏览器**里完成，所以这里只负责「起一次、记着、报状态」，不阻塞任何请求。
 * 每个平台路由（codebuddy / workbuddy）各持一个实例——`start` 不带路由信息，
 * 路由的选择发生在处理器里。
 */
export class LoginCoordinator {
  /**
   * @param {object} input
   * @param {(options: {onProgress: Function}) => Promise<{auth: object, account: object}>} input.begin - 由 index.js 提供的真实登录流程（已绑定到某个路由）
   * @param {{debug?: Function, warn?: Function}} [input.logger]
   */
  constructor({ begin, logger }) {
    this.begin = begin
    this.logger = logger ?? {}
    /** @type {Map<string, {status: string, url?: string, message?: string, account?: object, startedAt: number}>} */
    this.attempts = new Map()
  }

  /** 起一次登录，立刻返回授权链接。 */
  async start() {
    const marker = { status: 'pending', startedAt: Date.now() }
    const key = `pending-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    this.attempts.set(key, marker)
    let resolvedKey
    const onProgress = info => {
      if (typeof info?.url === 'string' && info.url !== '') marker.url = info.url
      if (typeof info?.state === 'string' && info.state !== '' && resolvedKey !== info.state) {
        this.attempts.delete(key)
        resolvedKey = info.state
        this.attempts.set(info.state, marker)
      }
    }
    void (async () => {
      try {
        const result = await this.begin({ onProgress })
        marker.status = 'done'
        marker.account = result?.account ?? undefined
      } catch (error) {
        marker.status = 'failed'
        marker.message = error instanceof Error ? error.message : String(error)
        this.logger.warn?.(`workbuddy: 登录流程结束于失败：${marker.message}`)
      }
      this.sweep()
    })()
    // 给 begin 一个同步窗口把 state/url 打出来（state 请求是一次本地到上游的往返，很快）。
    for (let wait = 0; wait < 40 && marker.url === undefined && marker.status === 'pending'; wait += 1) {
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    return { state: resolvedKey ?? key, url: marker.url }
  }

  status(state) {
    const attempt = this.attempts.get(state)
    if (attempt === undefined) return { status: 'unknown' }
    return {
      status: attempt.status,
      url: attempt.url,
      message: attempt.message,
      account: attempt.account,
    }
  }

  cancel(state) {
    const attempt = this.attempts.get(state)
    if (attempt === undefined) return false
    this.attempts.delete(state)
    return true
  }

  sweep() {
    const cutoff = Date.now() - 15 * 60_000
    for (const [key, attempt] of this.attempts) {
      if (attempt.startedAt < cutoff && attempt.status !== 'pending') this.attempts.delete(key)
    }
  }
}

/**
 * 路由处理器。
 *
 * @param {object} deps
 * @param {import('./accounts.js').AccountsStore} deps.accounts
 * @param {Record<string, LoginCoordinator>} deps.logins - 每个平台路由一个协调器（codebuddy / workbuddy）
 * @param {(platform: string) => string} [deps.routeNameFor] - 平台 -> 实际注册路由名（routeNames 覆盖后）
 * @param {(options: {account?: object, kind: 'checkin'|'credits'|'refresh'|'activity'|'growth'|'tasks'}) => Promise<object>} deps.runTask
 * @param {(options?: {force?: boolean}) => Promise<{rows: object[], error?: string, at: number}>} [deps.catalog]
 * @param {(rows: object[]) => {imported: number, skipped: object[]}} [deps.importAccounts] - 导入 JSON 凭据
 * @param {() => void} [deps.invalidate] - 账号集变化后清缓存（目录/路由可用性）
 * @param {object} [deps.logger]
 * @param {object} [deps.config]
 */
export function createApiHandler(deps) {
  const { accounts, logins = {}, routeNameFor = platform => platform, runTask, catalog, importAccounts, invalidate, logger, config, stateDir, opencode } = deps

  /** 请求里带 `route` 就用对应协调器；缺省用国内（历史行为）。 */
  const coordinatorFor = value => {
    const platform = value === 'workbuddy' || value === 'codebuddy' ? value : 'codebuddy'
    return { platform, coordinator: logins[platform] }
  }

  /** OpenCode Zen 的状态（只有 hasKey/source，绝不下发 key 本身）。 */
  const opencodeStatus = () => {
    if (typeof opencode === 'function') return opencode()
    const probe = readOpencodeKey({ config, stateDir })
    return { hasKey: probe.apiKey !== undefined && probe.apiKey !== '', source: probe.source }
  }

  return async function handle(req, res) {
    try {
      if (isLoopbackRequest(req) !== true) {
        sendJson(res, 403, { error: 'loopback requests only' })
        return
      }
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const path = url.pathname
      if (path.startsWith(API_PREFIX) !== true) {
        sendJson(res, 404, { error: 'not found' })
        return
      }
      const route = path.slice(API_PREFIX.length).replace(/\/+$/, '')
      const method = (req.method ?? 'GET').toUpperCase()

      if (method === 'GET' && (route === '/state' || route === '')) {
        sendJson(res, 200, {
          ...accounts.view(),
          now: cstParts(),
          // 告诉页面各条路由各自的**实际注册名**（routeNames 改名后 UI 要跟着走）。
          routeNames: { codebuddy: routeNameFor('codebuddy'), workbuddy: routeNameFor('workbuddy'), opencode: routeNameFor('opencode') },
          autoLogin: config?.autoLogin !== false,
          opencode: opencodeStatus(),
        })
        return
      }

      if (method === 'GET' && route === '/login/status') {
        // 状态轮询不带路由信息：跨协调器查同一个 state。
        for (const coordinator of Object.values(logins)) {
          const status = coordinator?.status(url.searchParams.get('state') ?? '')
          if (status.status !== 'unknown') {
            sendJson(res, 200, status)
            return
          }
        }
        sendJson(res, 200, { status: 'unknown' })
        return
      }

      // 模型价格表：哪些免费、倍率多少。设置页用它显示「模型与积分」。
      if (method === 'GET' && route === '/models') {
        if (catalog === undefined) {
          sendJson(res, 200, { rows: [], error: 'catalog unavailable' })
          return
        }
        sendJson(res, 200, await catalog({ force: url.searchParams.get('refresh') === '1' }))
        return
      }

      // 导出账号 JSON：与导入同一形状，方便拷给别家 / 备份。凭据字段带不带由 ?withTokens=1 决定，
      // 默认**带**（这个接口只在回环受理，导出的就是完整可迁移的账号数据）。
      if (method === 'GET' && route === '/export') {
        sendJson(res, 200, accounts.exportJson({ withTokens: url.searchParams.get('withTokens') !== '0' }))
        return
      }

      const body = await readBody(req)

      if (method === 'POST' && route === '/login') {
        const { platform, coordinator } = coordinatorFor(body.route)
        if (coordinator === undefined) {
          sendJson(res, 400, { error: `路由 ${platform} 未启用（config.routes 里没有它）` })
          return
        }
        const started = await coordinator.start()
        sendJson(res, 200, { ...started, route: platform })
        return
      }

      if (method === 'POST' && route === '/login/cancel') {
        let cancelled = false
        for (const coordinator of Object.values(logins)) {
          if (coordinator?.cancel(String(body.state ?? '')) === true) cancelled = true
        }
        sendJson(res, 200, { cancelled })
        return
      }

      // 导入 JSON 凭据：形状归一交给 deps.importAccounts（它收到的是整个请求体）。
      if (method === 'POST' && route === '/import') {
        if (importAccounts === undefined) {
          sendJson(res, 400, { error: 'import unavailable' })
          return
        }
        const outcome = await importAccounts(body)
        invalidate?.()
        sendJson(res, 200, { ok: true, ...outcome, ...accounts.view() })
        return
      }

      if (method === 'POST' && route === '/activate') {
        const ok = accounts.activate(String(body.id ?? ''))
        invalidate?.()
        sendJson(res, ok ? 200 : 404, ok ? { ok: true, ...accounts.view() } : { error: 'account not found' })
        return
      }

      if (method === 'POST' && route === '/remove') {
        const ok = accounts.remove(String(body.id ?? ''))
        invalidate?.()
        sendJson(res, ok ? 200 : 404, ok ? { ok: true, ...accounts.view() } : { error: 'account not found' })
        return
      }

      if (method === 'POST' && route === '/settings') {
        accounts.updateSettings(body)
        invalidate?.()
        sendJson(res, 200, { ok: true, ...accounts.view() })
        return
      }

      // 清空某个账号当日的模型禁用表（用户手动解除「这个模型在这个号上被禁」）。
      if (method === 'POST' && route === '/unblock') {
        const id = String(body.id ?? '')
        if (id === '') {
          for (const account of accounts.all()) accounts.clearModelBlocks(account.id)
        } else {
          accounts.clearModelBlocks(id)
        }
        sendJson(res, 200, { ok: true, ...accounts.view() })
        return
      }

      if (method === 'POST' && route === '/checkin') {
        const result = await runTask({ account: body.id === undefined ? undefined : accounts.byId(String(body.id)), kind: 'checkin' })
        sendJson(res, 200, { ok: true, result, ...accounts.view() })
        return
      }

      if (method === 'POST' && route === '/credits') {
        const result = await runTask({ account: body.id === undefined ? undefined : accounts.byId(String(body.id)), kind: 'credits' })
        sendJson(res, 200, { ok: true, result, ...accounts.view() })
        return
      }

      if (method === 'POST' && route === '/refresh') {
        const result = await runTask({ account: body.id === undefined ? undefined : accounts.byId(String(body.id)), kind: 'refresh' })
        sendJson(res, 200, { ok: true, result, ...accounts.view() })
        return
      }

      // 只读刷新成长数据：连登天数 / 档位状态 / 抽奖次数。不签到、不兑换、不抽奖。
      if (method === 'POST' && route === '/growth') {
        const result = await runTask({ account: body.id === undefined ? undefined : accounts.byId(String(body.id)), kind: 'growth' })
        sendJson(res, 200, { ok: true, result, ...accounts.view() })
        return
      }

      // 成长任务自动化：接取 + 领取。付费任务永不触碰（引擎里的一票否决）。
      if (method === 'POST' && route === '/tasks') {
        const result = await runTask({ account: body.id === undefined ? undefined : accounts.byId(String(body.id)), kind: 'tasks' })
        sendJson(res, 200, { ok: true, result, ...accounts.view() })
        return
      }

      // ── OpenCode Zen 直连车道 ────────────────────────────────────────────
      // 它不用 WorkBuddy 账号池，只存一个 opencode API key（落盘 0600）。
      if (method === 'POST' && route === '/opencode/key') {
        const apiKey = String(body.apiKey ?? '').trim()
        if (apiKey === '') {
          sendJson(res, 400, { error: 'apiKey 不能为空' })
          return
        }
        writeOpencodeKey(stateDir, apiKey)
        invalidate?.()
        sendJson(res, 200, { ok: true, ...accounts.view(), opencode: opencodeStatus() })
        return
      }
      if (method === 'POST' && route === '/opencode/clear') {
        clearOpencodeKey(stateDir)
        invalidate?.()
        sendJson(res, 200, { ok: true, ...accounts.view(), opencode: opencodeStatus() })
        return
      }

      sendJson(res, 404, { error: `unknown route ${method} ${route}` })
    } catch (error) {
      logger?.warn?.(`workbuddy: api 处理失败（${error instanceof Error ? error.message : String(error)}）`)
      sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) })
    }
  }
}