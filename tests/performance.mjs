import { launch, freePort } from './window.mjs'
import { closeWindow } from './streams.mjs'
import { join, resolve } from 'node:path'
import { cpus } from 'node:os'
import { existsSync } from 'node:fs'
import { writeFile, mkdir } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import assert from 'node:assert/strict'
import { createSocket } from 'node:dgram'

const src = resolve(process.env.BENCH_SOURCE || 'media/sample.mp4')
assert(src && existsSync(src), 'Select the local benchmark file first')
const label = process.argv[2] || 'local'
assert(/^[a-z0-9_-]+$/i.test(label))
const duration = Number(process.env.BENCH_SECONDS || 35)
assert(Number.isInteger(duration) && duration >= 10 && duration <= 3600)
const options = process.env.BENCH_OPTS ? JSON.parse(process.env.BENCH_OPTS) : {}
const dir = resolve('artifacts/bench')
await mkdir(dir, { recursive: true })
const app = await launch()
const { page, button, ipc, proc } = app
let meter
async function udp() {
  const s = createSocket('udp4'),
    ready = once(s, 'listening')
  s.bind(0, '127.0.0.1')
  await ready
  const port = s.address().port
  await new Promise((r) => s.close(r))
  return port
}
function summarize(samples) {
  const first = samples[0],
    last = samples.at(-1)
  const elapsed = (last.t - first.t) / 1000
  const r = {
    seconds: +elapsed.toFixed(2),
    frames: last.frames - first.frames,
    mediaSeconds: +(last.position - first.position).toFixed(3),
  }
  r.fps = +(r.frames / elapsed).toFixed(2)
  r.speed = +(r.mediaSeconds / elapsed).toFixed(3)
  return r
}
function usage(perf, start, end) {
  const valid = perf.filter((e) => e.t >= start && e.t <= end)
  const stats = {}
  let maxRss = 0
  for (let i = 1; i < valid.length; i++) {
    const a = valid[i - 1],
      b = valid[i]
    let total = 0
    for (const p of b.p) {
      total += p.rss
      const prev = a.p.find((e) => e.id === p.id)
      if (!prev) continue
      stats[p.role] = (stats[p.role] || 0) + Math.max(0, p.cpu - prev.cpu)
    }
    maxRss = Math.max(maxRss, total)
  }
  const all = Object.values(stats).reduce((a, b) => a + b, 0)
  const elapsed = valid.at(-1)?.t - valid[0]?.t
  if (!elapsed) return null
  for (const key in stats) stats[key] = +(((stats[key] / elapsed) * 100) / cpus().length).toFixed(2)
  return {
    ...stats,
    total: +(((all / elapsed) * 100) / cpus().length).toFixed(2),
    maxRssMiB: Math.round(maxRss / 1048576),
  }
}
const result = { label, cores: cpus().length }
let meterDone
try {
  const boot = await ipc('bootstrap')
  const c = {
    ...boot.defaults,
    ...options,
    bind: '127.0.0.1',
    allInterfaces: false,
    stream: 'benchmark',
    looped: true,
  }
  for (const k of ['rtsp', 'rtmp', 'hls', 'webrtc']) c.ports[k] = await freePort()
  c.ports.srt = await udp()
  c.ports.ice = await udp()
  result.version = boot.version
  result.protocols = c.enabled
  const selection = Date.now()
  const media = await ipc('inspect_source', { path: src })
  result.probeMs = Date.now() - selection
  result.input = {
    hdr: media.hdr,
    width: media.width,
    height: media.height,
    video: media.video,
    audio: media.audio,
    fps: media.fps,
    duration: media.duration,
  }
  const ck = await ipc('preflight', { config: c })
  assert.equal(ck.conflicts.length, 0)
  result.expected = ck.plan
  await page.evaluate((c) => {
    localStorage.setItem('streamdesk-settings-v1', JSON.stringify(c))
    localStorage.setItem('streamdesk-auto-update', 'off')
  }, c)
  await page.reload()
  await button('开始推流').waitFor()
  const out = [],
    stderr = []
  meter = spawn(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-File',
      join(import.meta.dirname, 'process-sample.ps1'),
      '-RootId',
      String(proc.pid),
      '-Seconds',
      String(duration + 30),
    ],
    { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
  )
  meterDone = once(meter, 'close')
  meter.stdout.on('data', (d) => out.push(d))
  meter.stderr.on('data', (d) => stderr.push(d))
  const before = Date.now()
  await button('开始推流').click()
  await button('停止推流').waitFor({ timeout: 22000 })
  const started = Date.now()
  const status = await ipc('status')
  result.startupMs = started - before
  result.plan = status.plan
  assert.equal(status.active.bind, '127.0.0.1')
  assert(!status.active.allInterfaces)
  const data = []
  let draw = 0
  if (process.env.BENCH_NO_PREVIEW === '1') await button('暂停预览').click()
  const id = status.id
  for (let n = 0; n <= duration; n++) {
    const wait = started + 1000 * n - Date.now()
    if (wait > 0) await delay(wait)
    const current = await ipc('status')
    if (current.id !== id) throw Error('Stream unexpectedly stopped')
    if (!draw && (await page.getByRole('img', { name: '推流回读画面' }).isVisible()))
      draw = Date.now() - before
    data.push({ t: Date.now(), ...current.progress })
    if (n % 10 === 0) console.log(label, n, 's', current.progress)
  }
  result.monitorFirstMs = draw
  const steady = data.filter((row) => row.t > started + Math.min(5000, duration * 330))
  result.steady = summarize(steady)
  result.all = summarize(data)
  result.metrics = data
  const messages = await ipc('read_logs')
  result.discards = messages.filter((e) => e.message.includes('reader is too slow')).length
  result.hlsFailures = messages.filter((e) => e.message.includes('muxer instance crashed')).length
  result.errors = messages.filter((e) => e.level === 'error').length
  result.warnings = messages.filter((e) => e.level === 'warn').length

  await button('停止推流').click()
  await button('开始推流').waitFor()
  meter.kill()
  await meterDone
  const raw = Buffer.concat(out).toString().trim().split(/\r?\n/).filter(Boolean).map(JSON.parse)
  result.cpuPct = usage(raw, steady[0].t, steady.at(-1).t)
  if (!result.cpuPct) console.error('Missing perf meter', Buffer.concat(stderr).toString().slice(-360))
  result.preview = process.env.BENCH_NO_PREVIEW !== '1'
  if (result.preview) assert(draw > 0, '监看未出帧')
  assert(result.cpuPct, '未得到进程 CPU 样本')
  result.meter = raw
  console.log('RESULT', JSON.stringify({ ...result, metrics: undefined, meter: undefined }))
  await writeFile(join(dir, label + '.json'), JSON.stringify(result, null, 2))
  await closeWindow(proc.pid)
  await app.exited
} catch (e) {
  console.error(String(e).split(src).join('input-video').slice(0, 700))
  process.exitCode = 1
} finally {
  if (meter && meter.exitCode === null) meter.kill()
  await app.close()
}
