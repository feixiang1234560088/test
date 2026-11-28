// sing-box 台湾单分组填充脚本（Sub-Store「文件」脚本操作）
// 优化点：
//   1. produceArtifact 强制 noCache: true，确保每次拉取最新订阅
//   2. 移除偏小的 4MB/8MB 接收窗口覆盖，使用 sing-box 1.14+ 默认上限（8MB/20MB），不限制单连接速度
//   3. 没拿到任何台湾节点时直接报错，客户端保留上一份可用配置，不会生成全直连配置
//   4. 支持 type=组合订阅 / col / 1，兼容 endpoints（如 WireGuard）
//   5. 自动为未设置 uTLS 的 TLS 节点补齐 chrome 指纹；TUIC 与含混淆 Hysteria2 启用 15s 断线恢复；Hysteria2 保留 bbr_profile: aggressive

const DEFAULT_NAME = '' // 粘贴代码使用时，把订阅名称写在这里
const DEFAULT_TYPE = '' // 组合订阅写 '组合订阅'，单条订阅留空

// 台湾节点匹配：国名 + 常见城市叫法
const TW = /台|台北|新北|彰化|tw|taiwan|taipei|🇹🇼/i

// 支持 uTLS 指纹模拟的非 QUIC 出站协议
const UTLS_TYPES = new Set(['vless', 'vmess', 'trojan', 'anytls', 'shadowtls', 'http'])

const args = typeof $arguments === 'object' && $arguments ? $arguments : {}
const name = args.name || DEFAULT_NAME
const type = /^1$|col|组合/i.test(args.type || DEFAULT_TYPE) ? 'collection' : 'subscription'
const url = args.url
if (!name && !url) {
  throw new Error('缺少订阅名称：在脚本链接后加 #name=订阅名称，或填写脚本里的 DEFAULT_NAME')
}

const parser = ProxyUtils.JSON5 || JSON
let config
try {
  config = parser.parse($content ?? $files[0])
} catch (e) {
  throw new Error(`配置文件不是合法的 JSON：${e.message ?? e}`)
}
if (!Array.isArray(config.outbounds)) config.outbounds = []

const produceOpts = { 'include-unsupported-proxy': args.includeUnsupportedProxy }
const raw = await produceArtifact(
  url
    ? {
        name,
        type,
        platform: 'sing-box',
        noCache: true,
        produceOpts,
        subscription: { name, url, source: 'remote', noCache: true },
      }
    : { name, type, platform: 'sing-box', noCache: true, produceOpts },
)
const data = JSON.parse(raw)
const outbounds = (data.outbounds ?? []).filter(p => p && TW.test(p.tag))
const endpoints = (data.endpoints ?? []).filter(p => p && TW.test(p.tag))
const tw = [...outbounds, ...endpoints]

if (tw.length === 0) {
  throw new Error(`订阅「${name || url}」没有匹配到任何台湾节点：已中止更新以保留客户端现有可用配置`)
}

for (const p of outbounds) {
  // 1. 为未设置 uTLS 的 TLS 节点补齐 Chrome 指纹
  if (UTLS_TYPES.has(p.type) && p.tls?.enabled && p.tls.utls === undefined) {
    p.tls.utls = { enabled: true, fingerprint: 'chrome' }
  }

  // 2. TUIC 断线检测优化为 15s
  if (p.type === 'tuic') {
    if (p.idle_timeout === undefined) p.idle_timeout = '15s'
    continue
  }

  // 3. Hysteria2：保留 BBR 激进档；仅在开启 obfs 混淆时关闭 Chrome 伪装换取 15s 断线恢复
  if (p.type === 'hysteria2') {
    if (p.bbr_profile === undefined) p.bbr_profile = 'aggressive'
    if (p.obfs) {
      if (p.idle_timeout === undefined) p.idle_timeout = '15s'
      if (p.disable_chrome_parrot === undefined) p.disable_chrome_parrot = true
    }
  }
}

const tags = tw.map(p => p.tag)
for (const o of config.outbounds) {
  // tw-auto 只装台湾节点；proxy 在 tw-auto / direct 之外也列出各节点，方便手动指定
  if (o.tag === 'tw-auto') {
    if (!Array.isArray(o.outbounds)) o.outbounds = []
    for (const t of tags) if (!o.outbounds.includes(t)) o.outbounds.push(t)
  }
  if (o.tag === 'proxy') {
    if (!Array.isArray(o.outbounds)) o.outbounds = []
    const insert = tags.filter(t => !o.outbounds.includes(t))
    o.outbounds.splice(1, 0, ...insert)
  }
}

config.outbounds.push(...outbounds)
if (endpoints.length) {
  if (!Array.isArray(config.endpoints)) config.endpoints = []
  config.endpoints.push(...endpoints)
}

$content = JSON.stringify(config, null, 2)
