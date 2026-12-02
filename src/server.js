/**
 * 央视频公开频道独立 IPTV 服务（零第三方依赖，node:http 单进程）。
 *
 * 路由：
 *   GET /playlist.m3u8   63 个公开频道的 M3U 订阅（x-tvg-url 指向本服务 /epg.xml）
 *   GET /playlist.txt    同内容的 TXT（diyp/影视仓风格）
 *   GET /live/:ref.m3u8  频道直播清单：resolver 取回官方清单后本机直出，分片仍由播放器直连 CDN
 *   GET /ysp-pad.ts      libVLC 垫片（TS 空包），可长缓存
 *   GET /epg.xml         官方节目单 XMLTV（今天+明天，构建一次后按 TTL 缓存，单飞合并）
 *   GET /healthz         健康检查
 *
 * 设计要点：
 *   - HEAD /live 不触发取票，本地直接 200，挡掉播放器批量探测的一半请求（与主项目同策略）。
 *   - 所有响应禁缓存的只禁清单；垫片与台标走长缓存。
 *   - 解析失败回 503 + 纯文本原因，播放器按自己的节奏重试；冷却/令牌桶在 resolver 内闭环。
 */
import http from 'node:http'
import { URL } from 'node:url'

import { CHANNELS, CHANNEL_BY_REF, buildChannels, logoFor } from './channels.js'
import { resolveChannel, clearCache, getResolverStats } from './resolver.js'
import { FILLER_BODY, FILLER_PATH } from './libvlc-view.js'
import epg from './epg.js'
import { printBlue, printYellow, printRed } from './logger.js'

const PORT = Number(process.env.YSP_PORT || process.env.PORT || 1910)
const HOST = process.env.YSP_HOST || '0.0.0.0'
// 反向代理后若自动识别的基址不对，可用 YSP_PUBLIC_BASE 显式指定（如 https://iptv.example.com/ysp）
const PUBLIC_BASE = process.env.YSP_PUBLIC_BASE ? process.env.YSP_PUBLIC_BASE.replace(/\/+$/, '') : ''
// 默认不采信 X-Forwarded-*：这些头客户端可任意伪造，直接信任会让播放列表里的地址被指向外部域名。
// 确认前置反代会覆盖（而非透传客户端原值）这些头时，再显式打开 YSP_TRUST_FORWARDED。
const TRUST_FORWARDED = ['1', 'true', 'yes'].includes(String(process.env.YSP_TRUST_FORWARDED || '').toLowerCase())
const EPG_TTL_MS = Number(process.env.YSP_EPG_TTL_HOURS || 6) * 3600 * 1000
const EPG_FETCH_CONCURRENCY = 6
const GROUP_NAME = '央视频'

// ── 通用工具 ────────────────────────────────────────────────────────────────
function xmlEscape(value) {
  return String(value)
    .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&apos;')
}

function shanghaiDay(ms) {
  return new Date(ms + 8 * 3600 * 1000).toISOString().slice(0, 10).replaceAll('-', '')
}

function xmltvTime(ms) {
  const d = new Date(ms + 8 * 3600 * 1000)
  const p = n => String(n).padStart(2, '0')
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())} +0800`
}

function baseOf(req) {
  if (PUBLIC_BASE) return PUBLIC_BASE
  // 直连或反代已重写 Host 时用 Host 头；X-Forwarded-* 仅在显式信任时采信
  const proto = TRUST_FORWARDED
    ? req.headers['x-forwarded-proto']?.split(',')[0].trim() || 'http'
    : 'http'
  const host = TRUST_FORWARDED
    ? req.headers['x-forwarded-host']?.split(',')[0].trim() || req.headers.host
    : req.headers.host
  return `${proto}://${host}`
}

function send(res, status, contentType, body, extraHeaders = {}) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf-8')
  res.writeHead(status, {
    'Content-Type': contentType,
    'Content-Length': buf.length,
    'Access-Control-Allow-Origin': '*',
    ...extraHeaders,
  })
  res.end(buf)
}

// 成功日志每频道每分钟最多一行，避免 5 秒一次的清单轮询刷屏
const lastSuccessLog = new Map()
function throttleSuccessLog(ref) {
  const now = Date.now()
  const last = lastSuccessLog.get(ref) || 0
  if (now - last < 60_000) return
  lastSuccessLog.set(ref, now)
  if (lastSuccessLog.size > 256) lastSuccessLog.clear()
  printBlue(`直播清单下发: ${ref}`)
}

async function poolMap(items, limit, worker) {
  const results = new Array(items.length)
  let cursor = 0
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++
      results[index] = await worker(items[index], index)
    }
  })
  await Promise.all(runners)
  return results
}

// ── 播放列表 ────────────────────────────────────────────────────────────────
function buildM3uPlaylist(base) {
  const lines = [
    '#EXTM3U x-tvg-url="' + `${base}/epg.xml` + '" catchup="noop"',
  ]
  for (const channel of buildChannels()) {
    const logo = channel.logo ? ` tvg-logo="${channel.logo}"` : ''
    lines.push(
      `#EXTINF:-1 tvg-id="${channel.deferredRef}" tvg-name="${xmlEscape(channel.name)}"${logo} group-title="${GROUP_NAME}",${xmlEscape(channel.name)}`,
      `${base}/live/${channel.deferredRef}.m3u8`,
    )
  }
  return lines.join('\n') + '\n'
}

function buildTxtPlaylist(base) {
  const lines = [`${GROUP_NAME},#genre#`]
  for (const channel of buildChannels()) {
    lines.push(`${channel.name},${base}/live/${channel.deferredRef}.m3u8`)
  }
  return lines.join('\n') + '\n'
}

// ── EPG（XMLTV，TTL 缓存 + 单飞）────────────────────────────────────────────
let epgCache = { xml: '', builtAt: 0 }
let epgBuilding = null

async function buildEpg() {
  const now = Date.now()
  const days = [shanghaiDay(now), shanghaiDay(now + 24 * 3600 * 1000)]
  const refs = epg.channels()
  const failures = []
  // 并发上限内逐频道逐天拉取；单个频道失败只丢它自己的节目，不拖垮整份 EPG
  const programmes = await poolMap(refs, EPG_FETCH_CONCURRENCY, async item => {
    const shows = []
    for (const day of days) {
      try {
        const list = await epg.programmes(item.key, day, { timeoutMs: 10_000 })
        for (const show of list) shows.push(show)
      } catch (error) {
        failures.push(`${item.name} ${day}: ${error?.message || error}`)
      }
    }
    return { item, shows }
  })

  // 全部抓取都报错（上游整体不可用）时直接抛错：否则一份 0 节目的空 EPG 会被
  // 按完整 TTL 缓存 6 小时，期间再也不重试。404（频道当天没发节目单）返回空数组、
  // 不算失败，所以正常情况下不会走到这里。部分失败仍照常缓存其余频道的节目。
  if (failures.length === refs.length * days.length) {
    throw new Error(`节目单上游整体不可用，${failures.length} 次抓取全部失败，首个错误：${failures[0]}`)
  }
  // 部分失败：逐条留黄字，便于发现个别频道异常（全失败时只打一行汇总，见 getEpgXml）
  for (const line of failures) printYellow(`EPG 抓取失败 ${line}`)

  const lines = ['<?xml version="1.0" encoding="UTF-8"?>', '<tv generator-info-name="yangshipin-service">']
  for (const { item } of programmes) {
    const logo = logoFor(CHANNELS.find(c => `ysp-${c.id}` === item.ref)?.livePid)
    lines.push(
      `  <channel id="${item.ref}">`,
      `    <display-name lang="zh">${xmlEscape(item.name)}</display-name>`,
      logo ? `    <icon src="${xmlEscape(logo)}"/>` : '',
      '  </channel>',
    )
  }
  for (const { item, shows } of programmes) {
    for (const show of shows) {
      lines.push(
        `  <programme start="${xmltvTime(show.start)}" stop="${xmltvTime(show.stop)}" channel="${item.ref}">`,
        `    <title lang="zh">${xmlEscape(show.title)}</title>`,
        '  </programme>',
      )
    }
  }
  lines.push('</tv>')
  return lines.filter(Boolean).join('\n') + '\n'
}

async function getEpgXml() {
  const now = Date.now()
  if (epgCache.xml && now - epgCache.builtAt < EPG_TTL_MS) return epgCache.xml
  if (!epgBuilding) {
    epgBuilding = buildEpg()
      .then(xml => {
        epgCache = { xml, builtAt: Date.now() }
        printBlue(`EPG 已重建：${(xml.length / 1024).toFixed(1)} KB`)
        return xml
      })
      .catch(error => {
        // 重建失败不写缓存：没有旧单就抛错让路由回 502，下次请求会重新拉取；
        // 手里还有旧节目单时先沿用，避免上游短暂故障让播放器直接没节目可显示。
        if (epgCache.xml) {
          printYellow(`EPG 重建失败，先沿用 ${Math.round((now - epgCache.builtAt) / 1000)} 秒前的旧节目单：${error?.message || error}`)
          return epgCache.xml
        }
        printRed(`EPG 重建失败且无缓存可用：${error?.message || error}`)
        throw error
      })
      .finally(() => { epgBuilding = null })
  }
  return epgBuilding
}

// ── HTTP 路由 ────────────────────────────────────────────────────────────────
async function handle(req, res) {
  const url = new URL(req.url, 'http://localhost')
  const path = url.pathname
  const method = req.method || 'GET'
  const base = baseOf(req)

  // CORS 预检
  if (method === 'OPTIONS') return send(res, 204, 'text/plain', '', { 'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS' })

  if (path === '/healthz') {
    return send(res, 200, 'application/json;charset=UTF-8', JSON.stringify({
      ok: true,
      service: 'yangshipin-iptv',
      channels: CHANNELS.length,
      uptimeSeconds: Math.round(process.uptime()),
      // 解析器内存状态，不触发上游请求；监控上游可用性请另探 /live/:ref.m3u8
      resolver: getResolverStats(),
    }))
  }

  if (path === '/' || path === '/index.json') {
    return send(res, 200, 'application/json;charset=UTF-8', JSON.stringify({
      service: 'yangshipin-iptv',
      channels: CHANNELS.length,
      endpoints: ['/playlist.m3u8', '/playlist.txt', '/epg.xml', '/healthz', '/live/:ref.m3u8'],
    }, null, 2))
  }

  if (path === '/playlist.m3u8' || path === '/playlist.m3u') {
    if (method !== 'GET' && method !== 'HEAD') return send(res, 405, 'text/plain;charset=UTF-8', '只支持 GET')
    return send(res, 200, 'application/vnd.apple.mpegurl;charset=UTF-8', buildM3uPlaylist(base),
      { 'Cache-Control': 'public, max-age=300' })
  }

  if (path === '/playlist.txt') {
    if (method !== 'GET' && method !== 'HEAD') return send(res, 405, 'text/plain;charset=UTF-8', '只支持 GET')
    return send(res, 200, 'text/plain;charset=UTF-8', buildTxtPlaylist(base),
      { 'Cache-Control': 'public, max-age=300' })
  }

  if (path === '/epg.xml') {
    if (method !== 'GET' && method !== 'HEAD') return send(res, 405, 'text/plain;charset=UTF-8', '只支持 GET')
    try {
      const xml = await getEpgXml()
      return send(res, 200, 'application/xml;charset=UTF-8', xml,
        { 'Cache-Control': `public, max-age=${Math.round(EPG_TTL_MS / 1000)}` })
    } catch (error) {
      printRed(`EPG 构建失败: ${error?.message || error}`)
      return send(res, 502, 'text/plain;charset=UTF-8', '节目单暂时不可用，请稍后重试')
    }
  }

  // libVLC 垫片：与频道/账号无关的 TS 空包，长缓存
  if (path === FILLER_PATH) {
    return send(res, 200, 'video/mp2t', method === 'GET' ? FILLER_BODY : '',
      { 'Cache-Control': 'public, max-age=86400' })
  }

  const liveMatch = path.match(/^\/live\/(ysp-[a-z0-9]+)\.m3u8$/i)
  if (liveMatch) {
    const ref = liveMatch[1].toLowerCase()
    if (!CHANNEL_BY_REF.has(ref)) return send(res, 404, 'text/plain;charset=UTF-8', '没有这个央视频频道')
    // HEAD 本地应答，不触发取票/取清单，播放器探活零上游成本
    if (method === 'HEAD') return send(res, 200, 'application/vnd.apple.mpegurl', '', { 'Cache-Control': 'no-store' })
    if (method !== 'GET') return send(res, 405, 'text/plain;charset=UTF-8', '只支持 GET/HEAD', { Allow: 'GET, HEAD' })

    const result = await resolveChannel(ref, {
      client: { ua: String(req.headers['user-agent'] || ''), tag: req.socket.remoteAddress || '' },
      selfBase: base,
    })
    if (!result.url || !result.manifestText) {
      if (!result.silent) printRed(result.desc || `${ref} 解析失败`)
      return send(res, 503, 'text/plain;charset=UTF-8', result.desc || '直播地址暂时不可用',
        { 'Cache-Control': 'no-store', 'Retry-After': '5' })
    }
    throttleSuccessLog(ref)
    return send(res, 200, 'application/vnd.apple.mpegurl;charset=UTF-8', result.manifestText,
      { 'Cache-Control': 'no-cache, no-store' })
  }

  return send(res, 404, 'text/plain;charset=UTF-8', 'Not Found')
}

const server = http.createServer((req, res) => {
  handle(req, res).catch(error => {
    printRed(`请求处理异常 ${req.url}: ${error?.stack || error}`)
    if (!res.headersSent) send(res, 500, 'text/plain;charset=UTF-8', '服务器内部错误')
  })
})

server.listen(PORT, HOST, () => {
  printBlue(`央视频 IPTV 独立服务已启动: http://${HOST}:${PORT}`)
  printBlue(`订阅地址: /playlist.m3u8（M3U）或 /playlist.txt（TXT），节目单: /epg.xml，频道数: ${CHANNELS.length}`)
})

function shutdown(signal, code = 0) {
  printBlue(`收到 ${signal}，开始关闭：停止共享刷新与计时器`)
  clearCache()
  server.close(() => process.exit(code))
  // 兜底：连接保活时 5 秒后强制退出
  setTimeout(() => process.exit(code), 5000).unref()
}
process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('SIGINT', () => shutdown('SIGINT'))

// 最后一道防线：请求级异常已在 createServer 的 catch 里收口，这里只兜计时器等
// 路径上的漏网异常。未处理的 Promise 拒绝只记录、不杀进程；未捕获异常意味着进程
// 状态可能已损坏，记录后优雅退出，交给 Docker 的 restart 策略拉起，避免带故障硬撑。
process.on('unhandledRejection', reason => {
  printRed(`未处理的 Promise 拒绝: ${reason?.stack || reason}`)
})
process.on('uncaughtException', error => {
  printRed(`未捕获异常，进程将退出并交由编排重启: ${error?.stack || error}`)
  shutdown('uncaughtException', 1)
})

export { server, buildM3uPlaylist, buildTxtPlaylist, buildEpg, getEpgXml }
