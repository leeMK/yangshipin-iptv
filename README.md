# 央视频 IPTV 独立服务

![Node](https://img.shields.io/badge/Node.js-%3E%3D20-339933?logo=node.js&logoColor=white)
![Deps](https://img.shields.io/badge/依赖-零第三方-blue)
![Channels](https://img.shields.io/badge/公开频道-63-orange)
![License](https://img.shields.io/badge/License-GPL--3.0--only-red)

把央视频官方匿名开放的 **63 个公开频道**（CCTV 全系、CGTN、各省卫视等）转换成标准 IPTV 订阅：
输出通用的 **M3U / TXT 播放列表** 与 **XMLTV 节目单（EPG）**，可直接填入电视盒子、手机播放器或任何支持 HLS 的客户端。

- **纯 Node.js、零第三方依赖**：只用 Node 内置模块（`node:http` / `node:crypto` / 全局 `fetch`），无 Chromium、无 Python、无 npm install。
- **轻量**：单进程、无落盘状态，容器实测常驻内存约 **31 MiB**，空闲 CPU 接近 0%。
- **为长期运行设计**：取票单飞合并、实例级令牌桶、403 冷却、版权停播冷却、共享刷新自停，主动保护本机出口不被官方限流。
- **容器友好**：非 root 运行、tini 信号回收、内置健康检查、日志轮转配置，一条 `docker compose up -d` 即可常驻。

> 适用形态：部署主机能访问互联网（央视频官方接口），播放器在家庭/办公内网通过本服务订阅。本服务不是纯离线服务，也不代理媒体分片——分片始终由播放器直连官方 CDN。

---

## 目录

- [功能特性](#功能特性)
- [工作原理](#工作原理)
- [目录结构](#目录结构)
- [快速开始](#快速开始)
- [环境变量](#环境变量)
- [HTTP 端点](#http-端点)
- [播放器接入](#播放器接入)
- [反向代理](#反向代理)
- [监控与健康检查](#监控与健康检查)
- [资源占用与实测数据](#资源占用与实测数据)
- [运行测试](#运行测试)
- [设计取舍与限制](#设计取舍与限制)
- [免责声明与开源协议](#免责声明与开源协议)

---

## 功能特性

- **63 个公开频道**：CCTV-1~17、CCTV-4K/8K、CGTN 多语种、30 余个省级卫视及 CETV、国学频道等；每个频道的清晰度档（fhd/shd）按官方接口要求逐频道固定。
- **标准订阅输出**：M3U（带 `x-tvg-url` 节目单关联与台标）和 diyp/影视仓风格 TXT 两种格式。
- **XMLTV 节目单**：直接解码官方 protobuf 节目单，覆盖今天 + 明天，TTL 缓存 + 单飞合并，单频道失败不影响整份 EPG。
- **抗限流的取票/取流闭环**：
  - 同频道并发请求合并为一次取票，入口缓存 5 分钟、清单正文绝不缓存（直播分片每数秒滚动）。
  - 实例级令牌桶（默认 20 张票/分钟），挡住播放器批量扫台，正在观看的频道不受影响。
  - 主备 CDN 全部 403 时按频道冷却 30 秒，一枪不打上游；版权停播按节目单时段冷却。
  - 官方入口抖动时先回上一份清单，后台继续取新；恢复后自动接回跳过的分片。
- **播放器兼容处理**：固定同一序号的分片地址（避免 hls.js / AVPlayer 因地址变化拒绝新清单）；为 libVLC 内核提供 TS 空包垫片视图，消除长片周期卡顿。
- **安全默认值**：媒体地址只接受央视官方 HTTPS 域名白名单；默认不信任 `X-Forwarded-*` 请求头；容器以非 root 用户运行。

## 工作原理

```mermaid
flowchart LR
    P[播放器/盒子] -->|GET /playlist.m3u8| S[本服务 node:http]
    P -->|GET /live/ysp-cctv1.m3u8| S
    S -->|cKey 票据 TEA 加密| A[官方取票接口 bkliveinfo.ysp.cctv.cn]
    A -->|主/备 CDN 入口| S
    S -->|选路取媒体清单| C[官方 CDN *.ysp.cctv.cn]
    S -->|改写后清单| P
    P -->|分片直连，不经过本服务| C
    S -->|protobuf 节目单| E[capi.yangshipin.cn EPG]
```

1. 播放器请求订阅，得到 63 个频道的 `/live/:ref.m3u8` 地址。
2. 首次观看某频道时，服务用本地实现的 TEA 加密生成客户端指纹票据（`cKey`），向官方取票接口换取主/备 CDN 入口。
3. 服务逐一探测主备入口取回媒体清单，经跳片接回、地址固定、历史窗口扩展（必要时叠加 libVLC 垫片）后下发给播放器。
4. 播放器拿到清单后**直连官方 CDN 拉取 TS 分片**，媒体流量不经过本服务，因此带宽占用极低。
5. 频道被持续观看时，服务每 5 秒共享刷新一次清单；停播 15 秒后自动停止，不留后台任务。

## 目录结构

```
yangshipin-service/
├── src/
│   ├── server.js            # HTTP 路由、M3U/TXT 订阅、EPG 编排与缓存、进程兜底
│   ├── channels.js          # 63 个公开频道静态表（channelId/livePid/清晰度档）与台标
│   ├── ckey.js              # 腾讯 TEA 加密的客户端票据 cKey 本地实现（无需账号）
│   ├── api.js               # 官方取票接口调用、官方域名白名单、主备 CDN 选路
│   ├── resolver.js          # 核心状态机：单飞/令牌桶/冷却/共享刷新/跳片接回/地址固定
│   ├── epg.js               # 官方节目单 protobuf 手写解码 → XMLTV 数据
│   ├── playlist-history.js  # 直播清单历史窗口（约 30 秒）与短分片缺口补回
│   ├── libvlc-view.js       # libVLC 专用垫片清单视图与 TS 空包垫片
│   └── logger.js            # 带上海时区时间戳的极简日志
├── test/
│   ├── core.test.mjs        # 核心链路测试（注入假对象，不打真实网络）
│   └── server.test.mjs      # HTTP 服务层测试（桩掉 fetch 走通完整 resolver）
├── Dockerfile               # node:22-alpine，非 root，含 HEALTHCHECK
├── docker-compose.yml       # 一键部署：内存限额、日志轮转、健康检查
└── package.json             # 零 dependencies
```

## 快速开始

### 方式一：Docker Compose（推荐）

```bash
docker compose up -d --build
docker compose logs -f
```

服务随即在 `http://主机IP:1910` 监听。compose 已内置：

- `restart: unless-stopped`：宿主机重启或进程异常退出后自动拉起；
- `mem_limit: 256m`：内存上限（实测常驻仅约 31 MiB）；
- `logging`：json-file 单文件 10MB、最多 3 个，防止长期运行日志涨盘；
- 健康检查：每 30 秒探测 `/healthz`，连续 3 次失败标记 unhealthy。

### 方式二：裸 Node 运行

需要 Node.js **20 及以上**（依赖全局 `fetch`、`AbortController` 等内置能力）。

```bash
node src/server.js
# 或
npm start
```

零依赖，无需 `npm install`。

## 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `YSP_PORT` | `1910` | 监听端口（`PORT` 作为兜底别名） |
| `YSP_HOST` | `0.0.0.0` | 监听地址 |
| `YSP_EPG_TTL_HOURS` | `6` | EPG 缓存时长（小时）。上游整体故障时不会缓存空节目单，且有旧单会先沿用旧单 |
| `YSP_PUBLIC_BASE` | 空（按请求 Host 自动识别） | 显式指定对外基址，如 `https://iptv.example.com/ysp`，反向代理子路径部署时建议设置 |
| `YSP_TRUST_FORWARDED` | `false` | 是否采信 `X-Forwarded-Proto` / `X-Forwarded-Host`。**仅当反向代理会覆盖（而非透传客户端原值）这些头时才设为 `1`**，否则播放列表地址可能被伪造头指向外部域名 |

## HTTP 端点

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET/HEAD | `/playlist.m3u8`（兼容 `.m3u`） | 63 频道 M3U 订阅，`x-tvg-url` 指向本服务 `/epg.xml` |
| GET/HEAD | `/playlist.txt` | 同内容的 TXT 订阅（diyp/影视仓风格） |
| GET/HEAD | `/live/:ref.m3u8` | 频道直播清单；HEAD 本地应答不触发取票，解析失败回 503 + 纯文本原因 |
| GET/HEAD | `/ysp-pad.ts` | libVLC 垫片（200 个 TS 空包），长缓存 |
| GET/HEAD | `/epg.xml` | XMLTV 节目单（今天 + 明天） |
| GET | `/healthz` | 健康检查，含进程信息与解析器内存状态（不触发上游请求） |
| GET | `/`、`/index.json` | 服务简介与端点清单 |

## 播放器接入

在播放器的「直播订阅 / IPTV 源」中填入（把 IP 换成部署主机的内网地址）：

- M3U 订阅：`http://192.168.x.x:1910/playlist.m3u8`
- TXT 订阅：`http://192.168.x.x:1910/playlist.txt`
- 节目单地址一般由 M3U 头部的 `x-tvg-url` 自动带出；需要手填时用 `http://192.168.x.x:1910/epg.xml`

兼容性说明：

- 分片地址保持官方 CDN 绝对地址，播放器需要能直接访问互联网。
- 已针对 hls.js、AVPlayer/APTV（Apple 内核）、libVLC（VLC/Ceau Player 等）的不同行为做适配；libVLC 客户端会自动收到带本机垫片的清单视图。
- 只申报 H.264/AVC 能力，不申报 HEVC，兼容电视盒子与内置播放器。

## 反向代理

直连场景无需任何配置。放在 Nginx/Caddy 后面时，**推荐直接用 `YSP_PUBLIC_BASE` 固定对外基址**，最省心：

```bash
YSP_PUBLIC_BASE=https://iptv.example.com/ysp
```

Nginx 片段示例：

```nginx
location /ysp/ {
    proxy_pass http://127.0.0.1:1910/;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
}
```

若希望服务按转发头自动识别基址，则在确认代理会**覆盖**这些头的前提下设置 `YSP_TRUST_FORWARDED=1`。

## 监控与健康检查

`/healthz` 返回示例：

```json
{
  "ok": true,
  "service": "yangshipin-iptv",
  "channels": 63,
  "uptimeSeconds": 3600,
  "resolver": {
    "cachedTickets": 12,
    "inFlight": 0,
    "forbiddenCooldown": 0,
    "blackout": 0,
    "channelsServed": 8
  }
}
```

- 该端点只反映进程存活与内存状态，**不发起任何上游请求**，可高频探测。
- `channelsServed` 长期为 0，通常意味着官方接口协议漂移或本机出口被封；`forbiddenCooldown` 持续偏高说明出口正被 CDN 限流。
- 要监控「上游是否还能出流」，建议外部探测一个具体频道（如 `/live/ysp-cctv1.m3u8`）：HTTP 200 为正常，503 表示官方侧暂时不可用，连接拒绝才是进程故障。

## 资源占用与实测数据

以下数据于 2026-12 在 macOS + OrbStack（Docker 机器 4 核 /3.9 GiB）环境实测，引用时请注意测试条件：

| 指标 | 实测值 | 测试条件 |
| --- | --- | --- |
| 容器常驻内存 | **31 MiB**（占限额 0.78%） | 真实容器空闲 + 偶发播放，运行 54 分钟，零重启 |
| 空闲 CPU | 0.00% | 同上，`docker stats` 瞬时采样 |
| 镜像体积 | 约 243 MB | `node:22-alpine` 基础镜像 + tini/tzdata/curl，无 npm 依赖 |
| 直播清单延迟 | p50 **15 ms** / p95 310 ms | 4 个模拟播放器 × 10 频道、每 5 秒轮询、持续 70 秒，共 440 次请求全部成功，真实上游 |
| 单频道首取 / 再取 | 0.31 s / 4 ms | 真实取票 + CDN 选路；再取命中共享缓存 |
| EPG 冷构建 | 1.7 s | 63 频道 × 2 天，并发 6，产出约 746 KB / 5000+ 条节目 |
| CCTV8K 冷起 | 约 9.5 s（上限 12 s） | 2 秒短分片频道需先攒够 14 秒清单历史，仅首个观看者承担 |

压力/泄漏测试（60 轮播放→停播循环、200 并发同频道）表明：所有内存 Map 按窗口有界裁剪，共享刷新器停播后自动停止，无定时器/句柄泄漏。

## 运行测试

```bash
npm test
```

共 56 个断言用例（核心链路 44 + HTTP 服务层 12），全部通过注入的假对象运行，**不会向官方接口发真实请求**。覆盖：票据生成、域名白名单、主备选路、单飞合并、令牌桶、403/版权冷却、旧清单兜底、跳片接回、libVLC 垫片、短分片冷起、HTTP 路由与 EPG 解码等。

## 设计取舍与限制

- **仅匿名公开频道**：10 个需登录的剧场/会员频道不在范围内，官方 App 不登录同样无法观看。
- **不做回看（catchup）**：所有频道标记 `catchup="none"`，只提供直播。
- **不代理媒体分片**：分片由播放器直连官方 CDN，本服务几乎不占带宽；因此部署主机与播放器都需要能访问央视域名（`bkliveinfo.ysp.cctv.cn`、`*.ysp.cctv.cn`、`capi.yangshipin.cn`、`resources.yangshipin.cn`）。
- **无鉴权端点**：设计面向可信内网，任何能访问该端口的设备都可订阅；如需暴露到公网，请在反向代理层加访问控制。
- **上游协议是最大外部依赖**：频道表、票据版本与加密常量均来自对官方客户端的兼容实现，官方升级接口后可能需要跟进更新。
- **无状态重启**：所有缓存都在内存，重启后首次观看各频道需重新取票，不影响后续使用。

## 免责声明与开源协议

- 本项目仅聚合央视频**公开匿名可访问**的免费频道，不提供任何需登录/付费的内容，不存储、不中转媒体流，所有版权归原权利人所有。
- 仅供个人学习与家庭内网使用，请勿用于商业用途、公开转播或任何违反央视网相关服务条款的场景。
- 开源协议：**GPL-3.0-only**（见 `package.json`）。
