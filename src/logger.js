// 极简日志：带上海时间戳的控制台输出，替代主项目的 utils/colorOut.js。
// 公开链路只用到 printYellow；其余级别供 server.js 使用。无颜色转义，容器日志好采集。
const pad = n => String(n).padStart(2, '0')

function timestamp() {
  const d = new Date(Date.now() + 8 * 3600 * 1000)
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`
}

function write(level, args) {
  console.log(`[${timestamp()}] [${level}]`, ...args)
}

export const printGrey = (...args) => write('DEBUG', args)
export const printBlue = (...args) => write('INFO', args)
export const printYellow = (...args) => write('WARN', args)
export const printRed = (...args) => write('ERROR', args)
export const printGreen = (...args) => write('OK', args)
