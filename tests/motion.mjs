import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createSocket } from 'node:dgram'
import { writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium } from 'playwright'
import { launch, freePort, report } from './window.mjs'
import { intervals, observeRtp } from './frame-timing.mjs'

const source = process.env.BENCH_SOURCE
const seconds = Number(process.env.BENCH_SECONDS || 15)
assert(Number.isInteger(seconds) && seconds >= 8 && seconds <= 3600)
async function udp() {
  const s = createSocket('udp4')
  const bound = once(s, 'listening')
  s.bind(0, '127.0.0.1')
  await bound
  const port = s.address().port
  await new Promise((r) => s.close(r))
  return port
}

async function browserStats(page) {
  return page.evaluate(async () => {
    const video = document.querySelector('video')
    const quality = video.getVideoPlaybackQuality()
    const receiver = {
      time: video.currentTime,
      total: quality.totalVideoFrames,
      dropped: quality.droppedVideoFrames,
    }
    for (const pc of window.players) {
      if (pc.connectionState !== 'connected') continue
      const stats = await pc.getStats()
      stats.forEach((s) => {
        if (s.type === 'inbound-rtp' && s.kind === 'video')
          for (const k of [
            'framesReceived',
            'framesDecoded',
            'framesDropped',
            'freezeCount',
            'totalFreezesDuration',
            'packetsLost',
          ])
            receiver[k] = s[k]
      })
    }
    return receiver
  })
}

const app = await launch()
const { ipc, page, button } = app
let browser
try {
  const { defaults, version } = await ipc('bootstrap')
  const config = {
    ...defaults,
    ...JSON.parse(process.env.BENCH_OPTS || '{}'),
    stream: 'motion',
    looped: true,
    enabled: defaults.enabled,
    ports: { ...defaults.ports },
    bind: '127.0.0.1',
    allInterfaces: false,
    rtspUdp: false,
  }
  for (const p of ['rtsp', 'rtmp', 'hls', 'webrtc']) config.ports[p] = await freePort()
  config.ports.ice = await udp()
  config.ports.srt = await udp()
  if (source) await ipc('inspect_source', { path: resolve(source) })
  await page.evaluate((c) => {
    localStorage.setItem('streamdesk-settings-v1', JSON.stringify(c))
    localStorage.setItem('streamdesk-auto-update', 'off')
  }, config)
  await page.reload()
  await button('开始推流').click()
  await button('停止推流').waitFor({ timeout: 35000 })
  const first = await ipc('status')
  assert(first.active.bind === '127.0.0.1' && !first.active.allInterfaces)
  const preview = page.getByRole('img', { name: '推流回读画面' })
  await preview.waitFor({ timeout: 18000 })
  browser = await chromium.launch({ channel: 'msedge', headless: true })
  const rtc = await browser.newPage({ viewport: { width: 1024, height: 576 } })
  await rtc.addInitScript(() => {
    window.players = []
    window.RTCPeerConnection = class extends RTCPeerConnection {
      constructor(...args) {
        super(...args)
        window.players.push(this)
      }
    }
  })
  await rtc.goto(first.endpoints.find((e) => e.protocol === 'webrtc').page)
  await rtc.waitForFunction(() => document.querySelector('video')?.currentTime > 1, undefined, {
    timeout: 24000,
  })
  const before = await browserStats(rtc)
  await page.evaluate(() => {
    const seen = { paints: [], updates: [] }
    let previous
    function update(t) {
      const node = document.querySelector('.preview > canvas, .preview > img')
      const frame = node?.dataset.frame || (node?.complete ? node.src : null)
      seen.paints.push(t)
      if (frame && previous !== frame) {
        seen.updates.push(t)
        previous = frame
      }
      seen.handle = requestAnimationFrame(update)
    }
    window.monitorTiming = seen
    seen.handle = requestAnimationFrame(update)
  })
  const rtp = await observeRtp(first.endpoints.find((e) => e.protocol === 'rtsp').url, seconds)
  const { paints, updates } = await page.evaluate(() => {
    const seen = window.monitorTiming
    cancelAnimationFrame(seen.handle)
    delete window.monitorTiming
    return seen
  })
  const after = await browserStats(rtc)
  const deltas = Object.fromEntries(
    Object.keys(after).map((key) => [key, Number((after[key] - before[key]).toFixed(3))]),
  )
  const results = {
    version,
    seconds,
    plan: first.plan,
    window: intervals(paints),
    preview: intervals(updates),
    rtsp: rtp,
    webrtc: deltas,
  }
  console.log(results)
  await writeFile(join(report, 'motion.json'), JSON.stringify(results, null, 2))
  assert.equal((await ipc('status')).id, first.id)
  assert.equal(rtp.sequenceGaps, 0)
  assert(deltas.framesDecoded > 0 && deltas.time > seconds * 0.8, 'WebRTC 播放停滞')
  if (!source) {
    assert(results.preview.fps >= Math.min(results.window.fps * 0.65, 17), '预览刷新过慢')
    assert(rtp.fps >= 22 && rtp.fps < 28, '示例输出偏离 25 fps')
    const canvas = page.locator('.preview > canvas')
    if (await canvas.count()) {
      await button('暂停预览').click()
      await delay(180)
      const old = await canvas.getAttribute('data-frame')
      await delay(400)
      assert.equal(await canvas.getAttribute('data-frame'), old)
      await button('放大预览').click()
      const large = page.locator('.large-dialog canvas')
      await large.waitFor()
      assert.equal(await large.getAttribute('data-frame'), old)
      await page.getByRole('button', { name: '关闭', exact: true }).click()
      await button('恢复预览').click()
      await page.waitForFunction(
        (prev) => document.querySelector('.preview canvas')?.dataset.frame !== prev,
        old,
      )
      assert.equal((await ipc('status')).id, first.id)
    }
  }
  assert.deepEqual(app.errors, [])
} finally {
  await ipc('stop').catch(() => {})
  await browser?.close()
  await app.close()
}
