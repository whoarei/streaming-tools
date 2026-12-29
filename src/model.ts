export const protocols = ['rtsp', 'rtmp', 'hls', 'webrtc', 'srt'] as const
export type Protocol = (typeof protocols)[number]
export type PortKey = Protocol | 'ice' | 'rtp' | 'rtcp'
export const qualityOptions = {
  source: '原画',
  p1080: '1080p',
  p720: '720p',
  p480: '480p',
  custom: '自定义',
}
export type Quality = keyof typeof qualityOptions
export const accelerators = {
  auto: '自动加速',
  intel: 'Intel QSV 优先',
  nvidia: 'NVIDIA 优先',
  cpu: '仅 CPU',
}
export type Acceleration = keyof typeof accelerators
const engineNames = {
  copy: '直推',
  auto: '转码',
  qsv: 'QSV',
  nvenc: 'NVENC',
  vulkanNvenc: 'NVENC',
  stagedNvenc: 'NVENC',
  cpu: 'x264',
}

export interface Settings {
  stream: string
  bind: string
  allInterfaces: boolean
  enabled: Protocol[]
  ports: Record<PortKey, number>
  rtspUdp: boolean
  quality: Quality
  acceleration: Acceleration
  custom: { height: number; bitrate: number; fps: number }
  looped: boolean
  audio: boolean
}

export interface Endpoint {
  protocol: Protocol
  url: string
  whep: string | null
  page: string | null
}

export type Network = { ip: string; name: string }
export type Conflict = { field: PortKey; reason: string; suggestion: number | null }
export type Plan = {
  copy: boolean
  engine: keyof typeof engineNames
  codec: string
  width: number
  height: number
  fps: number
  fpsCap: number | null
  bitrate: number | null
  aac: boolean
  opus: boolean
  reason: string
}
export type Media = {
  path: string
  name: string
  sample: boolean
  width: number
  height: number
  fps: number
  duration: number
  video: string
  hdr: boolean
  audio: string | null
  thumbnail: string | null
}
export type Status = {
  active: Settings | null
  id: string | null
  elapsed: number
  progress: { frames: number; position: number; fps: number; speed: number }
  plan: Plan | null
  endpoints: Endpoint[]
  error: string | null
  ended: boolean
}
export type Check = { endpoints: Endpoint[]; conflicts: Conflict[]; plan: Plan | null }
export type Bootstrap = {
  portable: boolean
  defaults: Settings
  networks: Network[]
  status: Status
  media: Media | null
  version: string
}
export type LogEntry = { time: number; source: string; level: string; message: string }
export const localIp = '127.0.0.1'
export const prefKey = 'streamdesk-settings-v1'
export const names: Record<PortKey, string> = {
  rtsp: 'RTSP',
  rtmp: 'RTMP',
  hls: 'HLS',
  webrtc: 'WebRTC',
  srt: 'SRT',
  ice: 'WebRTC 媒体',
  rtp: 'RTP',
  rtcp: 'RTCP',
}
export const transport: Record<PortKey, string> = {
  rtsp: 'TCP',
  rtmp: 'TCP',
  hls: 'HTTP',
  webrtc: 'HTTP',
  srt: 'UDP',
  ice: 'UDP',
  rtp: 'UDP',
  rtcp: 'UDP',
}

export function enabledPort(key: PortKey, s: Settings) {
  if (key === 'rtp' || key === 'rtcp') return s.rtspUdp && s.enabled.includes('rtsp')
  return s.enabled.includes(key === 'ice' ? 'webrtc' : key)
}

export function clock(seconds: number, full = false) {
  const time = Math.floor(Math.max(0, seconds))
  const parts = [Math.floor(time / 3600), Math.floor(time / 60) % 60, time % 60]
  if (!full && parts[0] === 0) parts.shift()
  return parts.map((n) => String(n).padStart(2, '0')).join(':')
}

export function rate(n: number) {
  return n ? `${Number(n.toFixed(2))} fps` : ''
}

export function codec(v: string) {
  return v === 'h264' ? 'H.264' : v === 'hevc' ? 'H.265' : v.toUpperCase()
}

export function planInfo(plan: Plan) {
  const audio = [plan.aac ? 'AAC' : '', plan.opus ? 'Opus' : ''].filter(Boolean).join(' / ')
  return [
    `${plan.width} × ${plan.height}`,
    rate(plan.fps),
    plan.codec + ' ' + (plan.copy ? '直推' : engineNames[plan.engine] || '转码'),
    plan.bitrate ? (plan.bitrate >= 10000 ? `${plan.bitrate / 1000} Mbps` : `${plan.bitrate} kbps`) : '',
    audio,
  ]
    .filter(Boolean)
    .join('  ·  ')
}

export function allUrls(endpoints: Endpoint[], enabled: Protocol[]) {
  return endpoints
    .filter((e) => enabled.includes(e.protocol))
    .flatMap((e) => (e.whep ? [e.url, e.whep] : [e.url]))
    .join('\r\n')
}

export function preference(s: Settings) {
  // Never persist a LAN exposure or file path between sessions.
  return JSON.stringify({ ...s, bind: localIp, allInterfaces: false })
}

export function validateLocal(s: Settings) {
  if (!s.enabled.length) return '请至少开启一种输出协议。'
  if (
    s.stream.length > 64 ||
    !/^[A-Za-z0-9_-]+(\/[A-Za-z0-9_-]+)*$/.test(s.stream) ||
    ['all', 'all_others'].includes(s.stream)
  )
    return '流名称可使用英文字母、数字、- 和 _，用 / 分组。请避开 all 和 all_others。'
  for (const k of Object.keys(s.ports) as PortKey[]) {
    const n = s.ports[k]
    if (!Number.isInteger(n) || n < 1 || n > 65535) return names[k] + ' 端口应为 1–65535 的整数。'
  }
  if (s.rtspUdp && (s.ports.rtp % 2 !== 0 || s.ports.rtp + 1 !== s.ports.rtcp))
    return 'RTP 端口需为偶数，RTCP 端口为其下一位。'
  const { height, bitrate, fps } = s.custom
  if (s.quality === 'custom') {
    if (height < 144 || height > 2160 || height % 2 !== 0) return '自定义短边应为 144–2160 之间的偶数。'
    if (!Number.isInteger(bitrate) || bitrate < 128 || bitrate > 40000)
      return '目标码率应为 128–40000 kbps。'
    if (!Number.isInteger(fps) || fps < 1 || fps > 60) return '帧率上限应为 1–60 fps。'
  }
  return ''
}

export function draftKey(s: Settings) {
  // Stringify in canonical field order even after a partial settings update.
  return JSON.stringify([
    s.stream,
    s.bind,
    !!s.allInterfaces,
    protocols.filter((p) => s.enabled.includes(p)),
    ...Object.keys(names).map((key) => s.ports[key as PortKey]),
    s.rtspUdp,
    s.quality,
    s.acceleration || 'auto',
    s.quality === 'custom' ? [s.custom.height, s.custom.bitrate, s.custom.fps] : null,
    s.looped,
    s.audio,
  ])
}

export async function copyText(text: string) {
  if (!text) throw new Error('当前没有可复制的内容。')
  try {
    await navigator.clipboard.writeText(text)
  } catch {
    const el = document.createElement('textarea')
    el.value = text
    el.style.cssText = 'position:fixed;left:-10000px;top:0'
    const previous = document.activeElement
    ;(document.querySelector('dialog[open]') || document.body).append(el)
    el.select()
    const copied = document.execCommand('copy')
    el.remove()
    if (previous instanceof HTMLElement) previous.focus()
    if (!copied) throw new Error('剪贴板暂时不可用，请选中地址并按 Ctrl+C。')
  }
}

export function message(err: unknown) {
  return err instanceof Error ? err.message : String(err)
}
