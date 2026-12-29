import { chromium } from 'playwright'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { dirname, join } from 'node:path'
import { mkdir } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import assert from 'node:assert/strict'
import { binary, report } from './window.mjs'

const run = promisify(execFile)
const bin = join(dirname(binary), 'resources/bin')
const options = { windowsHide: true, timeout: 23000, maxBuffer: 1024 * 1024 * 4 }
const exe = (name, args) => run(join(bin, name + '.exe'), args, options)

export async function fixtures() {
  await mkdir(report, { recursive: true })
  const audioVideo = join(report, '中文路径 (HEVC) & AAC.mp4')
  const audioOnly = join(report, '只有音频.mp4')
  const avi = join(report, 'MPEG4 [小尺寸].avi')
  const vertical = join(report, '竖屏旋转.mp4')
  const silent = join(report, '兼容测试 B frames.mp4')
  const common = ['-v', 'error', '-y', '-f', 'lavfi']
  await exe('ffmpeg', [
    ...common,
    '-i',
    'testsrc2=size=960x540:rate=25',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=550:sample_rate=48000',
    '-t',
    '5',
    '-pix_fmt',
    'yuv420p',
    '-c:v',
    'libx265',
    '-preset',
    'ultrafast',
    '-x265-params',
    'pools=3:log-level=error',
    '-c:a',
    'aac',
    audioVideo,
  ])
  await exe('ffmpeg', [...common, '-i', 'anullsrc=r=48000', '-t', '1', '-c:a', 'aac', audioOnly])
  await exe('ffmpeg', [
    ...common,
    '-i',
    'testsrc2=size=320x240:rate=20',
    '-t',
    '4',
    '-c:v',
    'mpeg4',
    avi,
  ])
  await exe('ffmpeg', [
    ...common,
    '-i',
    'testsrc2=size=720x480:rate=30',
    '-t',
    '6',
    '-c:v',
    'libx264',
    '-threads',
    '3',
    '-g',
    '30',
    '-bf',
    '3',
    silent,
  ])
  await exe('ffmpeg', [
    '-v',
    'error',
    '-y',
    '-display_rotation',
    '90',
    '-i',
    silent,
    '-c',
    'copy',
    vertical,
  ])
  return { audioVideo, audioOnly, avi, vertical, silent }
}

export async function decode(url, rtspTransport = 'tcp') {
  const opt = url.startsWith('rtsp:') ? ['-rtsp_transport', rtspTransport] : []
  const { stdout, stderr } = await exe('ffmpeg', [
    '-v',
    'info',
    '-nostdin',
    '-hide_banner',
    ...opt,
    '-i',
    url,
    '-map',
    '0:V:0',
    '-an',
    '-frames:v',
    '8',
    '-threads',
    '2',
    '-f',
    'framemd5',
    'pipe:1',
  ])
  const lines = stdout.split(/\r?\n/).filter((s) => s.startsWith('0,'))
  assert.equal(lines.length, 8, '无法连续解码 ' + url)
  const different = new Set(lines.map((l) => l.split(',').at(-1).trim())).size
  assert(different > 1, '输出画面不动 ' + url)
  const dimensions = stdout.match(/#dimensions\s+0:\s*(\d+)x(\d+)/)
  const timebase = stdout.match(/#tb\s+0:\s*(\d+)\/(\d+)/)
  assert(dimensions, '无尺寸 ' + stdout.slice(0, 400))
  return {
    url,
    width: +dimensions[1],
    height: +dimensions[2],
    fps: timebase ? Number((Number(timebase[2]) / Number(timebase[1])).toFixed(3)) : null,
    different,
    frames: lines.length,
    audio: [...stderr.matchAll(/Audio: (\w+)/g)].map((m) => m[1]),
  }
}

async function webpage(browser, url, rtc) {
  const page = await browser.newPage()
  const message = []
  page.on('console', (msg) => {
    if (msg.type() === 'error') message.push(msg.text())
  })
  try {
    if (rtc)
      await page.addInitScript(() => {
        window.testPeers = []
        window.RTCPeerConnection = class extends RTCPeerConnection {
          constructor(...args) {
            super(...args)
            window.testPeers.push(this)
          }
        }
      })
    await page.goto(url)
    await page.waitForFunction(
      () => {
        const v = document.querySelector('video')
        return v?.videoWidth > 0 && v.currentTime > 1 && v.getVideoPlaybackQuality().totalVideoFrames > 3
      },
      undefined,
      { timeout: 20000 },
    )
    const inspect = () =>
      page.evaluate(async () => {
        const v = document.querySelector('video')
        const incoming = []
        for (const pc of window.testPeers ?? []) {
          if (pc.connectionState !== 'connected') continue
          const stats = await pc.getStats()
          stats.forEach((report) => {
            if (report.type === 'inbound-rtp' && report.bytesReceived > 0)
              incoming.push({ kind: report.kind, bytes: report.bytesReceived })
          })
        }
        return {
          width: v.videoWidth,
          height: v.videoHeight,
          time: v.currentTime,
          frames: v.getVideoPlaybackQuality().totalVideoFrames,
          incoming,
          decodedAudio: v.webkitAudioDecodedByteCount || 0,
        }
      })
    const before = await inspect()
    await delay(900)
    const after = await inspect()
    assert(after.frames > before.frames && after.time > before.time, '网页画面没有前进')
    if (rtc) assert(after.incoming.some((i) => i.kind === 'video'))
    return { url, ...after }
  } catch (e) {
    throw new Error(
      url + ' ' + e.message + ' ' + (await page.locator('body').innerText()) + ' ' + message.join(' '),
    )
  } finally {
    await page.close()
  }
}

export async function simultaneous(status, { width, height, audio }) {
  const endpoints = Object.fromEntries(status.endpoints.map((e) => [e.protocol, e]))
  const browser = await chromium.launch({ channel: 'msedge', headless: true })
  try {
    const reads = await Promise.all([
      ...['rtsp', 'rtmp', 'hls', 'srt'].map((k) => decode(endpoints[k].url)),
      webpage(browser, endpoints.webrtc.page, true),
      webpage(browser, endpoints.hls.page, false),
    ])
    for (const item of reads) {
      assert.equal(item.width, width, item.url)
      assert.equal(item.height, height, item.url)
      if (item.audio) assert.equal(item.audio.includes('aac'), audio, item.url)
    }
    assert.equal(
      reads[4].incoming.some((i) => i.kind === 'audio'),
      audio,
      'WebRTC 接收音频',
    )
    return reads
  } finally {
    await browser.close()
  }
}

export async function eventually(test, timeout = 9000, what = '等待条件') {
  const begin = Date.now()
  while (Date.now() - begin < timeout) {
    const value = await test()
    if (value) return value
    await delay(125)
  }
  throw new Error(what + ' 超时')
}

export function nativeFile(processId, file) {
  return run(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-File',
      join(import.meta.dirname, 'picker.ps1'),
      '-AppProcessId',
      String(processId),
      '-VideoFile',
      file,
    ],
    options,
  )
}

export async function closeWindow(pid) {
  await run(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `if (!(Get-Process -Id ${Number(pid)}).CloseMainWindow()) { exit 2 }`,
    ],
    options,
  )
}
