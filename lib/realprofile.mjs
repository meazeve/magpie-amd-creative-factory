// 「日常浏览器读取」：不开隔离窗口，直接以你平时的浏览器配置文件
// （真实指纹、真实历史、真实登录态）打开目标站点。滑块等人机验证拦的
// 是「干净环境 + 调试特征」的组合；在你每天用的浏览器里，验证通常能
// 正常通过。如果你平时就登录过目标站点，甚至不会再见到登录页。
//
// Cookie 读取方式与隔离窗口相同（CDP），但范围收紧为 Network.getCookies
// 并按目标站点过滤——只读目标站的 Cookie，其它站点的不读、不存、不外传。
//
// 前提：Chrome/Edge 的 profile 同一时间只能被一个进程使用。日常浏览器
// 必须先完全退出（包括托盘里的后台图标），否则新进程只是把参数转发给
// 正在运行的实例然后退出，调试管道建立不起来——此时报 browserBusy。

import { spawn } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import os from "node:os"
import { CdpPipe, EDGE_RE, candidatePaths, findBrowser, cookieHeaderFor, browserEnv } from "./browser.mjs"

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

function killTree(child) {
  try {
    if (process.platform === "win32" && child.pid) {
      spawn("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" })
    } else {
      child.kill()
    }
  } catch {
    /* ignore */
  }
}

// exe → 该浏览器的日常用户数据目录（只认 Chrome / Edge 的标准布局）
export function userDataFor(exe) {
  const base = path.basename(String(exe || "")).toLowerCase()
  const local = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local")
  if (base === "chrome.exe") return path.join(local, "Google", "Chrome", "User Data")
  if (base === "msedge.exe") return path.join(local, "Microsoft", "Edge", "User Data")
  return ""
}

// Local State 里记录的「最近使用」profile —— 就是用户每天在用的那个
export function lastUsedProfile(userData) {
  try {
    const ls = JSON.parse(fs.readFileSync(path.join(userData, "Local State"), "utf8"))
    const p = ls?.profile || {}
    const used =
      p.last_used ||
      (Array.isArray(p.last_active_profiles) ? p.last_active_profiles[p.last_active_profiles.length - 1] : "") ||
      ""
    if (typeof used === "string" && used) return used
  } catch {
    /* 没用过/旧版本浏览器：落到 Default */
  }
  return "Default"
}

// 依序找「装了且日常用过」的浏览器：findBrowser 的选择优先（含
// MAGPIE_*_BROWSER 环境变量覆盖，Chrome 优先于 Edge），随后兜底其余候选
export function realProfileCandidates() {
  const out = []
  const seen = new Set()
  const push = (exe) => {
    if (!exe || seen.has(exe)) return
    seen.add(exe)
    const userData = userDataFor(exe)
    try {
      if (!userData || !fs.existsSync(userData)) return
    } catch {
      return
    }
    out.push({ exe, userData, profileName: lastUsedProfile(userData) })
  }
  try {
    push(findBrowser())
  } catch {
    /* ignore */
  }
  for (const exe of candidatePaths()) push(exe)
  return out
}

export function pickRealProfile() {
  return realProfileCandidates()[0] || null
}

/**
 * 用日常浏览器 profile 打开目标站点，轮询读取该站 Cookie 直到 verify 成功。
 *
 * @param {object} opts
 * @param {string} opts.exe          浏览器可执行文件
 * @param {string} opts.userData     日常用户数据目录（如 %LOCALAPPDATA%\Google\Chrome\User Data）
 * @param {string} [opts.profileName] profile 目录名（Local State 的 last_used）
 * @param {string} opts.startUrl     打开的地址（已登录则直达站点，未登录则是登录页）
 * @param {string} opts.cookieHost   站点 host
 * @param {(cookieHeader: string) => Promise<any>} opts.verify
 * @param {number} [opts.timeoutMs]
 * @param {AbortSignal} [opts.signal]
 * @param {boolean} [opts.headless]   仅测试用：无头模式 + 临时目录
 * @param {boolean} [opts.killOnDone] 仅测试用：结束时结束浏览器进程（生产环境永远不关用户的浏览器）
 * @param {string[]} [opts.extraArgs]
 * @returns {Promise<{ cookieHeader: string, verified: any, browser: string, profileName?: string }>}
 */
export async function readSiteCookies({
  exe,
  userData,
  profileName,
  startUrl,
  cookieHost,
  verify,
  timeoutMs = 240000,
  signal,
  headless = false,
  killOnDone = false,
  extraArgs = [],
}) {
  const args = [
    `--user-data-dir=${userData}`,
    ...(!headless && profileName ? [`--profile-directory=${profileName}`] : []),
    "--remote-debugging-pipe",
    ...(EDGE_RE.test(path.basename(exe)) ? ["--edge-skip-compat-layer-relaunch"] : []),
    headless
      ? ["--headless=new", "--disable-sync", "--no-first-run", "--no-default-browser-check"]
      : ["--no-first-run", "--no-default-browser-check"],
    "--new-window",
    ...extraArgs,
    startUrl,
  ].flat()
  const child = spawn(exe, args, {
    stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"],
    detached: false,
    env: browserEnv(), // 剥掉宿主注入的沙箱代理：与日常浏览器同网络路径，风控才认
  })
  let exitInfo = null
  child.on("exit", (code, sig) => {
    exitInfo = { code, sig }
  })
  child.on("error", (e) => {
    exitInfo = { error: e }
  })

  const busyError = () =>
    Object.assign(
      new Error(
        "日常浏览器正在运行，无法读取它的登录态：请先完全退出 Chrome/Edge（右下角托盘里的后台图标也要退出），再重新点登录",
      ),
      { browserBusy: true },
    )

  let cdp = null
  try {
    // 握手：浏览器启动要几秒；期间若进程先退出，几乎必然是 profile 被占用
    const handshakeDeadline = Date.now() + 20000
    let ok = false
    while (Date.now() < handshakeDeadline) {
      if (signal?.aborted) throw Object.assign(new Error("cancelled"), { cancelled: true })
      if (exitInfo) throw busyError()
      try {
        cdp = cdp || new CdpPipe(child)
        await cdp.send("Browser.getVersion", {}, 5000)
        ok = true
        break
      } catch {
        await sleep(400)
      }
    }
    if (!ok) throw new Error("CDP 调试管道握手失败")

    const urls = /^https?:/i.test(startUrl) ? [new URL(startUrl).origin, new URL(startUrl).origin + "/"] : undefined

    // Network.getCookies 是页面级命令：附着到站点页面的会话上查询（只按目标站过滤）。
    // 页面被关掉/导航导致会话失效时下一轮重取；实在没有页面目标才退回
    // Storage.getCookies（全量返回但内存里即被 cookieHeaderFor 按 host 过滤，只使用目标站条目）。
    let sessionId = null
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (signal?.aborted) throw Object.assign(new Error("cancelled"), { cancelled: true })
      if (exitInfo) throw Object.assign(new Error("浏览器在读取完成前被关闭了"), { userClosed: true })

      let cookies = []
      try {
        if (!sessionId) {
          const t = await cdp.send("Target.getTargets", {}, 6000)
          const pages = (t?.targetInfos || []).filter((x) => x.type === "page")
          const pick = pages.find((x) => (x.url || "").includes(cookieHost)) || pages[0]
          if (pick) sessionId = (await cdp.send("Target.attachToTarget", { targetId: pick.targetId, flatten: true }, 6000))?.sessionId
        }
        if (sessionId) {
          const res = await cdp.send("Network.getCookies", urls ? { urls } : {}, 8000, sessionId)
          cookies = res?.cookies || []
        } else {
          const res = await cdp.send("Storage.getCookies", {}, 8000)
          cookies = res?.cookies || []
        }
      } catch {
        sessionId = null // 会话失效或浏览器忙：下一轮重新附着
      }
      const header = cookieHeaderFor(cookies, cookieHost)
      if (header) {
        try {
          const done = await verify(header)
          if (done) return { cookieHeader: header, verified: done, browser: exe, profileName }
        } catch {
          /* verify 未通过：还没登录或网络抖动，继续等 */
        }
      }
      await sleep(1500)
    }
    throw new Error("等待登录/读取超时，请重试")
  } finally {
    cdp?.close()
    if (killOnDone) killTree(child)
    else {
      // 不关用户的浏览器；解除引用让插件宿主可以正常退出
      try {
        child.unref()
      } catch {
        /* ignore */
      }
      try {
        for (const s of child.stdio || []) s?.unref?.()
      } catch {
        /* ignore */
      }
    }
  }
}
