// magpie-amd-creative-factory：把 AMD Creative Factory（creative.oneclickamd.ai）
// 变成 Magpie 的一个供应商卡片：浏览器登录（ADP 账号）、每日自动签到 +20 积分、积分余额。
//
// 站点事实（2027-01-01 实测）：
//   - 个人 API key（Bearer）能用 /v1/*（/v1/models、/v1/account/credits）和 /api/auth/me，
//     但 POST/GET /api/checkin 一律 403 「需要网页登录」——签到只认网页会话 Cookie。
//   - 网页登录 = ADP OAuth：/api/oauth/login → developer.amd.com.cn 登录并同意授权 →
//     回调 /api/oauth/callback 后在 creative.oneclickamd.ai 种下会话 Cookie。
//   - 签到接口 POST /api/checkin 不带验证码；今天已签返回 409；
//     账号注册不满 1 天或停用返回 403（error.type 为 account_too_new / account_inactive）。
//
// 所以插件提供两种登录方式：
//   1) 浏览器登录（推荐）：开一个专用 Chrome/Edge profile 走完 ADP 登录，
//      CDP 读回 Cookie 存进 magpie 的 plugin-auth.json（access 字段）；签到与余额都用它。
//   2) 个人 API Key：只够查余额；签到会明确提示需要网页登录。
//
// magpie 会把入口文件导出的每个函数都当作插件入口，只导出 default 与纯对象 testables。

import path from "node:path"
import os from "node:os"
import { browserSignIn } from "./lib/browser.mjs"
import { pickRealProfile, readSiteCookies } from "./lib/realprofile.mjs"

const PROVIDER = "amd-creative-factory"
const NAME = "AMD Creative Factory"
// 测试时可用环境变量指向本地假站点；正常使用不设它。
const BASE = (process.env.MAGPIE_CREATIVE_BASE || "https://creative.oneclickamd.ai").replace(/\/+$/, "")

// 登录窗口等待时长：默认 5 分钟，可用 MAGPIE_CREATIVE_LOGIN_TIMEOUT_MS 调大（单位毫秒）
function loginTimeoutMs() {
  const raw = Number(process.env.MAGPIE_CREATIVE_LOGIN_TIMEOUT_MS)
  return Number.isFinite(raw) && raw > 0 ? raw : 300000
}
const API = `${BASE}/v1`
const LOGIN_URL = `${BASE}/api/oauth/login`
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
const CHECKIN_BUDGET_MS = 20000

function cookieOf(auth) {
  const direct = auth?.access ?? auth?.cookie ?? ""
  if (typeof direct === "string" && direct.trim()) return direct.trim()
  // 粘贴 Cookie 的登录方式存在 api 的 key 里（一段含 = 的 Cookie 头）
  if (auth?.type === "api" && typeof auth.key === "string" && auth.key.includes("=")) return auth.key.trim()
  return ""
}

function apiKeyOf(auth) {
  // key 里带 = 视为粘贴的 Cookie 头，不是 API Key
  if (auth?.type === "api" && typeof auth.key === "string" && auth.key.trim() && !auth.key.includes("=")) return auth.key.trim()
  return ""
}

async function jsonFetch(url, { method = "GET", headers = {}, body, timeoutMs = 20000 } = {}) {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const res = await fetch(url, {
      method,
      headers: { "User-Agent": UA, Accept: "application/json", ...headers },
      body,
      signal: ctrl.signal,
    })
    const text = await res.text()
    let data = null
    try {
      data = text ? JSON.parse(text) : null
    } catch {
      data = null
    }
    return { status: res.status, ok: res.ok, data, text }
  } catch (e) {
    return { status: 0, ok: false, data: null, text: "", error: String(e?.name === "AbortError" ? "请求超时" : (e?.message ?? e)) }
  } finally {
    clearTimeout(timer)
  }
}

function errorText(data) {
  if (!data) return ""
  if (typeof data === "string") return data
  const e = data.error
  if (e) {
    if (typeof e === "string") return e
    if (e.message) return String(e.message)
    if (e.type) return String(e.type)
  }
  if (typeof data.detail === "string") return data.detail
  if (typeof data.message === "string") return data.message
  return ""
}

function errorType(data) {
  const t = data?.error?.type ?? data?.type ?? data?.error_code ?? ""
  return typeof t === "string" ? t : ""
}

// 用网页 Cookie 调 /api/auth/me；登录成功时返回用户对象。
async function webMe(cookie, timeoutMs = 15000) {
  const res = await jsonFetch(`${BASE}/api/auth/me`, {
    headers: { Cookie: cookie, Referer: `${BASE}/` },
    timeoutMs,
  })
  if (res.ok && res.data && typeof res.data.user_id === "string" && res.data.user_id) return { ok: true, user: res.data, status: res.status }
  return { ok: false, status: res.status, data: res.data }
}

// 把 POST /api/checkin 的响应翻译成 magpie 的签到结果
// { outcome, credit?, streak?, message? }；outcome ∈ claimed/done/inactive/ineligible/failed。
function interpretCheckin(res) {
  const s = res.status
  const d = res.data
  if (s === 0) return { outcome: "failed", message: `连接 Creative Factory 失败：${res.error}` }
  if (s === 200) {
    const body = d && typeof d === "object" && d.data && typeof d.data === "object" ? d.data : d
    const rawCredit = body?.credits_awarded ?? body?.credits ?? body?.credit ?? body?.reward ?? body?.amount ?? body?.checkin?.credits
    const rawStreak = body?.streak ?? body?.streak_days ?? body?.days ?? body?.checkin?.streak
    const credit = Number.isFinite(Number(rawCredit)) && rawCredit !== null && rawCredit !== undefined ? Number(rawCredit) : undefined
    const streak = Number.isFinite(Number(rawStreak)) && rawStreak !== null && rawStreak !== undefined ? Number(rawStreak) : undefined
    return {
      outcome: "claimed",
      ...(credit !== undefined ? { credit } : {}),
      ...(streak !== undefined ? { streak } : {}),
      message: credit !== undefined ? `签到成功，+${credit} 积分${streak ? `（连续 ${streak} 天）` : ""}` : "签到成功",
    }
  }
  if (s === 409) return { outcome: "done", message: "今天已经签过了" }
  if (s === 401) return { outcome: "failed", message: "网页登录已过期，请重新登录", signIn: "expired" }
  if (s === 403) {
    const type = errorType(d)
    if (type === "account_too_new") return { outcome: "ineligible", message: "账号注册满 1 天后才能签到" }
    if (type === "account_inactive") return { outcome: "ineligible", message: "账号已停用，无法签到" }
    return { outcome: "failed", message: errorText(d) || "签到时被拒绝（HTTP 403）" }
  }
  if (s === 429) return { outcome: "failed", message: "签到请求过于频繁（HTTP 429），稍后重试" }
  return { outcome: "failed", message: errorText(d) || `签到失败（HTTP ${s}）` }
}

function interpretCredits(res) {
  if (res.status === 0) return { error: `连接 Creative Factory 失败：${res.error}` }
  if (res.status === 401 || res.status === 403) return { error: "登录已失效或凭据无效，请重新登录", expired: true }
  if (!res.ok) return { error: errorText(res.data) || `积分查询失败（HTTP ${res.status}）` }
  const balance = Number(res.data?.balance)
  const held = Number(res.data?.held ?? 0)
  if (!Number.isFinite(balance)) return { error: "积分响应里没有 balance" }
  return { balance, held: Number.isFinite(held) ? held : 0 }
}

function creditsCard(info, user) {
  const held = info.held > 0 ? `，冻结 ${info.held}` : ""
  return {
    plan: "Creative Factory",
    ...(user ? { user } : {}),
    balance: `${info.balance} 积分可用${held}`,
    windows: [
      {
        name: "积分",
        display: `余额 ${info.balance} 积分${held}`,
        unit: "积分",
      },
    ],
  }
}

function defaultConfigDir() {
  const home = os.homedir()
  if (process.platform === "win32") {
    const appdata = process.env.APPDATA || path.join(home, "AppData", "Roaming")
    return path.join(appdata, "magpie")
  }
  return path.join(home, ".config", "magpie")
}

/** 插件入口。magpie 会把 config/auth 钩子挂到这个 provider 上。 */
export default async function CreativeFactoryPlugin({ directory } = {}) {
  const configDir = directory || defaultConfigDir()
  const profileDir = path.join(configDir, "creative-factory-browser")
  let cachedUser = ""

  return {
    // 不注册任何聊天模型：只让这个供应商以名字出现在 magpie 里（签到与余额卡片挂在它下面）。
    config: async (cfg) => {
      if (!cfg.provider || typeof cfg.provider !== "object") cfg.provider = {}
      const was = cfg.provider[PROVIDER] && typeof cfg.provider[PROVIDER] === "object" ? cfg.provider[PROVIDER] : {}
      cfg.provider[PROVIDER] = {
        ...was,
        name: typeof was.name === "string" && was.name ? was.name : NAME,
      }
    },

    auth: {
      provider: PROVIDER,

      methods: [
        {
          type: "oauth",
          label: "日常浏览器登录（推荐：滑块在你真实环境里能过）",
          authorize() {
            return {
              url: "",
              opened: true,
              instructions:
                "先完全退出 Chrome/Edge（右下角托盘里的后台图标也要退出），再点确认。插件会用你平时的浏览器配置打开 Creative Factory：平时登录过的话会直接读取登录态，无需再登录；没登录过就在窗口里正常登录（滑块验证在你真实环境里通常能通过）。只读取 creative.oneclickamd.ai 这一个站的 Cookie，读完后浏览器保持打开。",
              method: "auto",
              async callback(_code, { signal } = {}) {
                try {
                  const cand = pickRealProfile()
                  if (!cand) {
                    return {
                      type: "failed",
                      error: "没有找到带日常使用记录的 Chrome/Edge（改用「浏览器登录」或「粘贴 Cookie」方式）",
                    }
                  }
                  const { cookieHeader, verified } = await readSiteCookies({
                    ...cand,
                    startUrl: LOGIN_URL,
                    cookieHost: "creative.oneclickamd.ai",
                    timeoutMs: loginTimeoutMs(),
                    signal,
                    verify: async (cookie) => {
                      const me = await webMe(cookie)
                      return me.ok ? me.user : null
                    },
                  })
                  const user = verified || {}
                  cachedUser = String(user.display_name || "")
                  return {
                    type: "success",
                    access: cookieHeader, // 网页会话 Cookie，签到与余额都用它
                    refresh: "",
                    expires: 0,
                    accountId: `creative-${user.user_id ?? "account"}`,
                    uid: user.user_id,
                    username: user.display_name || undefined,
                    source: "browser-profile",
                  }
                } catch (e) {
                  if (e?.cancelled) return { type: "failed", error: "登录已取消" }
                  if (e?.browserBusy) return { type: "failed", error: String(e?.message ?? e) }
                  return { type: "failed", error: `Creative Factory 登录失败：${String(e?.message ?? e)}` }
                }
              },
            }
          },
        },
        {
          type: "oauth",
          label: "浏览器登录（自动签到 + 积分余额）",
          authorize() {
            return {
              url: "",
              opened: true,
              instructions:
                "会打开一个专用于 Creative Factory 的浏览器窗口。请在窗口里用 AMD AI 开发者账号登录并同意授权；登录完成后窗口会自动关闭，无需手动操作。若窗口里已经登录过，会自动完成。",
              method: "auto",
              async callback(_code, { signal } = {}) {
                try {
                  const { cookieHeader, verified } = await browserSignIn({
                    profileDir,
                    startUrl: LOGIN_URL,
                    cookieHost: "creative.oneclickamd.ai",
                    timeoutMs: loginTimeoutMs(),
                    signal,
                    verify: async (cookie) => {
                      const me = await webMe(cookie)
                      return me.ok ? me.user : null
                    },
                  })
                  const user = verified || {}
                  cachedUser = String(user.display_name || "")
                  return {
                    type: "success",
                    access: cookieHeader, // 网页会话 Cookie，签到与余额都用它
                    refresh: "",
                    expires: 0,
                    accountId: `creative-${user.user_id ?? "account"}`,
                    uid: user.user_id,
                    username: user.display_name || undefined,
                    source: "browser",
                  }
                } catch (e) {
                  if (e?.cancelled) return { type: "failed", error: "登录已取消" }
                  return { type: "failed", error: `Creative Factory 登录失败：${String(e?.message ?? e)}` }
                }
              },
            }
          },
        },
        {
          type: "api",
          label: "粘贴 Cookie（可自动签到）或个人 API Key（仅积分余额）",
          placeholder: "creative.oneclickamd.ai=... 粘贴 Cookie 头；或粘个人 API Key",
        },
      ],

      // 每日自动签到：只有网页会话 Cookie 能签（API Key 会得到 403 需要网页登录）。
      async checkin(getAuth) {
        let auth
        try {
          auth = await Promise.resolve().then(getAuth)
        } catch (e) {
          const msg = String(e?.message ?? e)
          return { outcome: "failed", message: msg || "读取登录信息失败", ...(/401|403|expired|sign.?in/i.test(msg) ? { signIn: "expired" } : {}) }
        }
        const cookie = cookieOf(auth)
        if (!cookie) {
          if (apiKeyOf(auth)) {
            return { outcome: "action_required", message: "签到需要网页登录：请改用「浏览器登录」方式登录 Creative Factory" }
          }
          return { outcome: "failed", message: "尚未登录 Creative Factory", signIn: "expired" }
        }
        const res = await jsonFetch(`${BASE}/api/checkin`, {
          method: "POST",
          headers: {
            Cookie: cookie,
            Origin: BASE,
            Referer: `${BASE}/`,
            Accept: "application/json, text/plain, */*",
          },
          body: "",
          timeoutMs: 15000,
        })
        return interpretCheckin(res)
      },

      async usage(getAuth) {
        let auth
        try {
          auth = await Promise.resolve().then(getAuth)
        } catch (e) {
          return { error: String(e?.message ?? e) || "读取登录信息失败", windows: [] }
        }
        if (!auth) return { error: "尚未登录 Creative Factory", windows: [] }
        const cookie = cookieOf(auth)
        const key = apiKeyOf(auth)
        if (!cookie && !key) return { error: "尚未登录 Creative Factory", windows: [] }

        if (!cachedUser) {
          const name = auth.username || auth.name || auth.accountId || auth.uid || ""
          if (name) cachedUser = String(name)
        }

        const res = cookie
          ? await jsonFetch(`${API}/account/credits`, { headers: { Cookie: cookie, Referer: `${BASE}/` } })
          : await jsonFetch(`${API}/account/credits`, { headers: { Authorization: `Bearer ${key}` } })
        const info = interpretCredits(res)
        if (info.error) {
          return {
            plan: "Creative Factory",
            error: info.error,
            windows: [],
            ...(info.expired ? { signIn: "expired" } : {}),
          }
        }
        return creditsCard(info, cachedUser || undefined)
      },

      async action(_getAuth, _provider, { id } = {}) {
        if (id === "open-console" || !id) return { url: `${BASE}/` }
        return { message: "未知操作" }
      },
    },
  }
}

/** 纯函数与常量，供测试读取（magpie 会跳过非函数导出）。 */
export const testables = {
  PROVIDER,
  NAME,
  BASE,
  API,
  LOGIN_URL,
  CHECKIN_BUDGET_MS,
  cookieOf,
  apiKeyOf,
  errorText,
  errorType,
  interpretCheckin,
  interpretCredits,
}
