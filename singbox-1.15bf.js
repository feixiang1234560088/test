// sing-box 订阅填充脚本（Sub-Store「文件」脚本操作）
// 已适配美化后的 Emoji 分组名称：
//   1. produceArtifact 强制 noCache: true，确保每次拉取最新订阅
//   2. 地区分组精确匹配美化后的中文 + Emoji 组名，面板清爽不重复堆叠单节点
//   3. 自动为未配置 uTLS 的 TLS 节点补齐 chrome 指纹（提升隐蔽性）
//   4. TUIC 与开启 obfs 混淆的 Hysteria2 优化 15s 断线快速恢复；未混淆的 Hysteria2 保留默认 Chrome QUIC 伪装
//   5. 订阅为空时直接报错，客户端保留上一份可用配置；空分组自动补 COMPATIBLE 防止启动失败
//
// 参数（写在脚本链接 # 后面，用 & 连接；粘贴代码使用时改下面的 DEFAULT_*）：
//   name      订阅名称，必填（Sub-Store 里订阅或组合订阅的「名称」）
//   type      组合订阅填 组合订阅；单条订阅不填
//   url       不用 Sub-Store 里的订阅，直接拉这个订阅链接（需 encodeURIComponent）
//   outbound  自定义分组规则，格式同官方脚本；填了就替换下方 RULES
//   includeUnsupportedProxy  填 true 时包含 SSR、Snell 等 sing-box 不支持的协议

const DEFAULT_NAME = '' // 粘贴代码使用时，把订阅名称写在这里
const DEFAULT_TYPE = '' // 组合订阅写 '组合订阅'，单条订阅留空

// 美国节点的 us：前后不能紧挨字母，避免误中 Russia、Australia、Plus
const US = '(^|[^a-z])us(?![a-z])'

// [分组名, 节点名]：节点名匹配的节点会加进分组名匹配的分组（不锁死前缀 Emoji，改图标不影响填充）
const RULES = [
  [/(自动选择|全部节点)$/, /.*/],
  [/香港(自动|节点)$/, /港|hk|hong.?kong|🇭🇰/i],
  [/台湾(自动|节点)$/, /台|台北|新北|彰化|tw|taiwan|taipei|🇹🇼|🇼🇸//🇼🇸i],
  [/日本(自动|节点)$/, /日本|东京|大阪|jp|japan|tokyo|osaka|🇯🇵/i],
  // 排除美国节点：「美国-新泽西」里的「新」不能让它进新加坡
  [/狮城(自动|节点)$/, new RegExp(`^(?!.*(美|🇺🇸|${US})).*(新加坡|狮城|星洲|sg|singapore|🇸🇬)`, 'i')],
  [
    /美国(自动|节点)$/,
    new RegExp(
      `美|洛杉矶|圣何塞|硅谷|西雅图|纽约|达拉斯|芝加哥|凤凰城|波特兰|${US}|usa|united.?states|los.?angeles|san.?jose|seattle|new.?york|dallas|chicago|phoenix|portland|🇺🇸`,
      'i',
    ),
  ],
]

// 支持 uTLS 指纹模拟的非 QUIC 出站协议
const UTLS_TYPES = new Set(['vless', 'vmess', 'trojan', 'anytls', 'shadowtls', 'http'])

log('🚀 开始')

const args = typeof $arguments === 'object' && $arguments ? $arguments : {}
const name = args.name || DEFAULT_NAME
const type = /^1$|col|组合/i.test(args.type || DEFAULT_TYPE) ? 'collection' : 'subscription'
const url = args.url
if (!name && !url) {
  throw new Error('缺少订阅名称：在脚本链接后加 #name=订阅名称，或填写脚本里的 DEFAULT_NAME')
}
log(`订阅: ${name || url}（${type === 'collection' ? '组合订阅' : '单条订阅'}）`)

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
const rawOutbounds = data.outbounds ?? []
const rawEndpoints = data.endpoints ?? []

// 自动去重与防重名：防止 sing-box 报 duplicate outbound/endpoint tag
const usedTags = new Set([
  ...config.outbounds.map(o => o.tag),
  ...(Array.isArray(config.endpoints) ? config.endpoints.map(e => e.tag) : []),
])
const seenNodes = new Set()
function dedupeNodes(list) {
  const result = []
  for (const p of list) {
    if (!p || !p.tag) continue
    const sig = `${p.tag}|${p.type}|${p.server ?? ''}|${p.server_port ?? ''}`
    if (seenNodes.has(sig)) {
      log(`跳过重复节点: ${p.tag}`)
      continue
    }
    seenNodes.add(sig)
    if (usedTags.has(p.tag)) {
      let i = 2
      while (usedTags.has(`${p.tag} ${i}`)) i++
      const newTag = `${p.tag} ${i}`
      log(`节点重名已自动改名: ${p.tag} → ${newTag}`)
      p.tag = newTag
    }
    usedTags.add(p.tag)
    result.push(p)
  }
  return result
}
const outbounds = dedupeNodes(rawOutbounds)
const endpoints = dedupeNodes(rawEndpoints)
const proxies = [...outbounds, ...endpoints]
log(`获取到 ${outbounds.length} 个节点, ${endpoints.length} 个端点`)
if (proxies.length === 0) {
  throw new Error(`订阅「${name || url}」没有可用节点：检查订阅名称、订阅是否过期或拉取失败`)
}

// 节点隐蔽性与断线恢复优化（不覆盖节点原有配置）
let utlsPatched = 0
let hy2ObfsPatched = 0
let tuicPatched = 0
for (const p of outbounds) {
  // 1. 为未设置 uTLS 的 TLS 节点补齐 Chrome 指纹
  if (UTLS_TYPES.has(p.type) && p.tls?.enabled && p.tls.utls === undefined) {
    p.tls.utls = { enabled: true, fingerprint: 'chrome' }
    utlsPatched++
  }

  // 2. TUIC 断线检测改为 15s
  if (p.type === 'tuic') {
    if (p.idle_timeout === undefined) {
      p.idle_timeout = '15s'
      tuicPatched++
    }
    continue
  }

  // 3. Hysteria2：仅在开启 obfs 混淆时关闭 Chrome QUIC 伪装并设 15s 断线检测；
  //    未开混淆时保留 1.14+ 默认 Chrome QUIC 伪装以保证隐蔽性
  if (p.type === 'hysteria2' && p.obfs) {
    let changed = false
    if (p.idle_timeout === undefined) {
      p.idle_timeout = '15s'
      changed = true
    }
    if (p.disable_chrome_parrot === undefined) {
      p.disable_chrome_parrot = true
      changed = true
    }
    if (changed) hy2ObfsPatched++
  }
}
if (utlsPatched) log(`uTLS 指纹兜底：已为 ${utlsPatched} 个 TLS 节点补充 chrome 指纹`)
if (hy2ObfsPatched) log(`Hysteria2（含混淆）${hy2ObfsPatched} 个：已优化 15s 断线恢复`)
if (tuicPatched) log(`TUIC ${tuicPatched} 个：已优化 15s 断线恢复`)

const rules = args.outbound ? parseOutboundArg(args.outbound) : RULES
log(`使用${args.outbound ? '链接参数里的' : '内置'}分组规则，共 ${rules.length} 条`)

for (const ob of config.outbounds) {
  for (const [groupRe, nodeRe] of rules) {
    if (!groupRe.test(ob.tag)) continue
    if (!Array.isArray(ob.outbounds)) ob.outbounds = []
    const tags = proxies.filter(p => nodeRe.test(p.tag)).map(p => p.tag)
    for (const t of tags) if (!ob.outbounds.includes(t)) ob.outbounds.push(t)
    log(`${ob.tag} ← ${tags.length} 个节点`)
  }
}

// 任何分组为空时 sing-box 都无法启动，补一个直连占位
let compatible = false
for (const ob of config.outbounds) {
  if (Array.isArray(ob.outbounds) && ob.outbounds.length === 0) {
    if (!compatible) {
      config.outbounds.push({ tag: 'COMPATIBLE', type: 'direct' })
      compatible = true
    }
    ob.outbounds.push('COMPATIBLE')
    log(`${ob.tag} 没有匹配的节点，已放入直连占位 COMPATIBLE`)
  }
}

config.outbounds.push(...outbounds)
if (endpoints.length) {
  if (!Array.isArray(config.endpoints)) config.endpoints = []
  config.endpoints.push(...endpoints)
}

$content = JSON.stringify(config, null, 2)
log('🔚 结束')

// 官方格式：🕳分组名🏷节点名，多条规则用 🕳 连接；ℹ️ 表示忽略大小写；省略 🏷 表示全部节点
function parseOutboundArg(s) {
  return s
    .split('🕳')
    .map(i => i.trim())
    .filter(Boolean)
    .map(i => {
      const [g, n = '.*'] = i.split('🏷')
      return [toRegExp(g), toRegExp(n)]
    })
}
function toRegExp(p) {
  return new RegExp(p.replace('ℹ️', ''), p.includes('ℹ️') ? 'i' : undefined)
}
function log(v) {
  console.log(`[📦 sing-box 填充脚本] ${v}`)
}
