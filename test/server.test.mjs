#!/usr/bin/env node
// 央视频独立服务 · HTTP 服务层测试。
// 通过桩掉 global.fetch 走通真实 resolver 全链路（取票 → 选清单 → 下发），不打真实网络。
import assert from 'node:assert/strict'

process.env.YSP_PORT = '0' // 随机空闲端口
process.env.YSP_HOST = '127.0.0.1'

let passed = 0
const check = async (name, fn) => { await fn(); passed++; console.log(`  ✅ ${name}`) }

const realFetch = globalThis.fetch
let seqNo = 100
let fetchCalls = 0
function installFakeFetch(mode = 'ok') {
  seqNo = 100
  fetchCalls = 0
  globalThis.fetch = async (url, options = {}) => {
    const u = String(url)
    // 对本测试服务自己的回环请求放行给真实 fetch，且不计入上游请求账
    if (u.startsWith(origin)) return realFetch(url, options)
    fetchCalls++
    if (mode === 'fail') throw new Error('模拟上游断网')
    if (u.includes('bkliveinfo.ysp.cctv.cn')) {
      return new Response(JSON.stringify({ iretcode: 0, playurl: 'https://good.ysp.cctv.cn/live.m3u8' }), { status: 200 })
    }
    if (u.endsWith('/live.m3u8')) {
      const seq = seqNo++
      return new Response(
        `#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:${seq}\n#EXT-X-TARGETDURATION:6\n#EXTINF:6,\nhttps://good.ysp.cctv.cn/seg-${seq}.ts\n`,
        { status: 200 },
      )
    }
    if (u.includes('/api/yspepg/program/')) return new Response('not found', { status: 404 })
    throw new Error(`测试桩未覆盖的 URL: ${u}`)
  }
}

const { server, buildM3uPlaylist, buildTxtPlaylist } = await import('../src/server.js')
const { clearCache } = await import('../src/resolver.js')
const { decodeProgrammes } = await import('../src/epg.js')
const { FILLER_BODY } = await import('../src/libvlc-view.js')

await new Promise(resolve => server.once('listening', resolve))
const port = server.address().port
const origin = `http://127.0.0.1:${port}`
const get = (path, options = {}) => fetch(`${origin}${path}`, options)

try {
  installFakeFetch('ok')

  await check('健康检查返回频道数与运行时间', async () => {
    const res = await get('/healthz')
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.ok, true)
    assert.equal(body.channels, 63)
  })

  await check('M3U 订阅：63 台、x-tvg-url 指向本服务、直播地址为同源 /live 路径', async () => {
    const res = await get('/playlist.m3u8')
    assert.equal(res.status, 200)
    assert.match(res.headers.get('content-type'), /application\/vnd\.apple\.mpegurl/)
    const text = await res.text()
    assert.match(text, /^#EXTM3U.*x-tvg-url="http[^"]*\/epg\.xml"/)
    const extinfCount = (text.match(/#EXTINF:/g) || []).length
    assert.equal(extinfCount, 63)
    assert.match(text, /#EXTINF:-1 tvg-id="ysp-cctv1"[^]*?CCTV1综合/)
    assert.match(text, /\/live\/ysp-cctv1\.m3u8/)
    assert.ok(!text.includes('ysp-vip-'), '订阅里不得出现会员频道引用')
  })

  await check('TXT 订阅：分组头 + 63 条同源地址', async () => {
    const res = await get('/playlist.txt')
    assert.equal(res.status, 200)
    const text = await res.text()
    assert.ok(text.startsWith('央视频,#genre#'))
    assert.equal((text.match(/\/live\/ysp-/g) || []).length, 63)
  })

  await check('播放列表纯函数输出带基址的绝对地址', () => {
    const m3u = buildM3uPlaylist('https://tv.example.com')
    assert.match(m3u, /https:\/\/tv\.example\.com\/live\/ysp-cctv1\.m3u8/)
    const txt = buildTxtPlaylist('https://tv.example.com')
    assert.match(txt, /CCTV1综合,https:\/\/tv\.example\.com\/live\//)
  })

  await check('未知频道回 404，不触发任何上游请求', async () => {
    const before = fetchCalls
    const res = await get('/live/ysp-notexist.m3u8')
    assert.equal(res.status, 404)
    assert.equal(fetchCalls, before)
  })

  await check('HEAD 直播请求本地应答，不触发取票', async () => {
    const before = fetchCalls
    const res = await get('/live/ysp-cctv1.m3u8', { method: 'HEAD' })
    assert.equal(res.status, 200)
    assert.equal(fetchCalls, before, 'HEAD 不得打上游')
    assert.equal((await res.text()), '')
  })

  await check('GET 直播清单走完整 resolver 链路并直出 HLS（分片地址保持官方 CDN 绝对地址）', async () => {
    const res = await get('/live/ysp-cctv1.m3u8')
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('content-type'), 'application/vnd.apple.mpegurl;charset=UTF-8')
    assert.equal(res.headers.get('cache-control'), 'no-cache, no-store')
    const text = await res.text()
    assert.ok(text.startsWith('#EXTM3U'))
    assert.match(text, /https:\/\/good\.ysp\.cctv\.cn\/seg-\d+\.ts/, '分片不由本机代理，播放器直连 CDN')
    assert.ok(fetchCalls >= 2, '至少发生取票 + 取清单两次上游请求')
  })

  await check('上游全挂时解析失败回 503 与纯文本原因，不抛异常', async () => {
    installFakeFetch('fail')
    clearCache()
    const res = await get('/live/ysp-cctv2.m3u8')
    assert.equal(res.status, 503)
    assert.match(res.headers.get('content-type'), /text\/plain/)
    assert.equal(res.headers.get('retry-after'), '5')
    const text = await res.text()
    assert.ok(text.length > 0)
  })

  await check('垫片路由：GET 返回 200 个 TS 空包、HEAD 无正文、长缓存', async () => {
    installFakeFetch('ok')
    const getRes = await get('/ysp-pad.ts')
    assert.equal(getRes.status, 200)
    assert.equal(getRes.headers.get('content-type'), 'video/mp2t')
    const buf = Buffer.from(await getRes.arrayBuffer())
    assert.equal(buf.length, FILLER_BODY.length)
    assert.equal(getRes.headers.get('cache-control'), 'public, max-age=86400')
    const headRes = await get('/ysp-pad.ts', { method: 'HEAD' })
    assert.equal(headRes.status, 200)
    assert.equal((await headRes.text()), '')
  })

  await check('EPG 接口返回 XMLTV：频道齐全，上游 404 的频道节目为空但不影响整份', async () => {
    const res = await get('/epg.xml')
    assert.equal(res.status, 200)
    const xml = await res.text()
    assert.ok(xml.startsWith('<?xml version="1.0"'))
    assert.ok(xml.includes('<tv generator-info-name="yangshipin-service">'))
    assert.equal((xml.match(/<channel /g) || []).length, 63)
    assert.match(xml, /<channel id="ysp-cctv1">/)
  })

  await check('EPG protobuf 解码：标题与起止时间正确转毫秒', () => {
    // 手工编码：field 2（节目）→ 内层 field 2 标题、field 3 开始秒、field 4 结束秒
    const str = value => {
      const b = Buffer.from(value, 'utf8')
      return Buffer.concat([Buffer.from([0x12, b.length]), b])
    }
    const varint = (tag, value) => {
      const out = [tag]
      let v = value
      while (v > 0x7f) { out.push((v & 0x7f) | 0x80); v = Math.floor(v / 128) }
      out.push(v)
      return Buffer.from(out)
    }
    const inner = Buffer.concat([str('新闻联播'), varint(0x18, 1000), varint(0x20, 11800)])
    const outer = Buffer.concat([Buffer.from([0x12, inner.length]), inner])
    const list = decodeProgrammes(outer)
    assert.equal(list.length, 1)
    assert.equal(list[0].title, '新闻联播')
    assert.equal(list[0].start, 1_000_000)
    assert.equal(list[0].stop, 11_800_000)
  })

  await check('未知路由回 404；根路径给出端点清单', async () => {
    assert.equal((await get('/nope')).status, 404)
    const root = await get('/')
    assert.equal(root.status, 200)
    const body = await root.json()
    assert.deepEqual(body.endpoints.includes('/playlist.m3u8'), true)
  })

  console.log(`\n全部通过：${passed} 项 ✅`)
} finally {
  globalThis.fetch = realFetch
  clearCache()
  server.close()
}
