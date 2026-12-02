# syntax=docker/dockerfile:1
# 央视频公开频道独立服务：只有 Node 运行时，无 Chromium、无 Python、无 npm 依赖，镜像约 60MB。
# 基础镜像锁到具体 digest，与主项目保持同一 Node 22 / Alpine 3.24 主线。
FROM node:22-alpine@sha256:0e1754758c2df4cfa3e68d59e2e1b7374bb7fd9ea6328eaaacf15cc934af8202

WORKDIR /app

# tini 负责信号转发与僵尸进程回收；tzdata 让日志时间与节目单时段落在上海时区；
# curl 供 HEALTHCHECK 使用（alpine 的 wget 也可，curl 输出更易读）。
RUN apk add --no-cache tini tzdata curl \
  && ln -snf /usr/share/zoneinfo/Asia/Shanghai /etc/localtime \
  && echo "Asia/Shanghai" > /etc/timezone

ENV TZ=Asia/Shanghai \
    NODE_ENV=production \
    YSP_PORT=1910 \
    YSP_HOST=0.0.0.0

# 服务零第三方依赖，直接复制源码即可
COPY package.json ./
COPY src ./src

# 非 root 运行
RUN addgroup -S app && adduser -S app -G app \
  && chown -R app:app /app
USER app

EXPOSE 1910

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD curl -fsS http://127.0.0.1:${YSP_PORT}/healthz || exit 1

ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "src/server.js"]
