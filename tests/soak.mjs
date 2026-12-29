// Exercise timestamp continuity across a large number of short input loops.
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { dirname, join } from 'node:path'
import { writeFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import assert from 'node:assert/strict'
import { chromium } from 'playwright'
import { binary, launch, report } from './window.mjs'
import { fixtures, nativeFile } from './streams.mjs'

const seconds = Number(process.env.STREAM_TEST_SECONDS || 125)
assert(Number.isInteger(seconds) && seconds >= 15 && seconds <= 3600)
const files = await fixtures()
const app = await launch()
const browser = await chromium.launch({ channel: 'msedge', headless: true })
const ff = join(dirname(binary), 'resources/bin/ffmpeg.exe')
const run = promisify(execFile)
async function continuous(ep) {
  const opt = ep.protocol === 'rtsp' ? ['-rtsp_transport', 'tcp'] : []
  const { stdout, stderr } = await run(
    ff,
    [
      '-nostdin',
      '-hide_banner',
      '-loglevel',
      'error',
      ...opt,
      '-threads',
      '2',
      '-i',
      ep.url,
      '-t',
      String(seconds),
      '-map',
      '0:V:0',
      '-map',
      '0:a:0',
      '-threads',
      '2',
      '-filter_threads',
      '2',
      '-vf',
      'fps=2,scale=112:64',
      '-f',
      'framemd5',
      'pipe:1',
    ],
    { windowsHide: true, timeout: (seconds + 35) * 1000, maxBuffer: 64 * 1024 * 1024 },
  )
  const items = stdout
    .split(/\r?\n/)
    .filter((l) => /^[01],/.test(l))
    .map((l) => l.split(',').map((q) => q.trim()))
  const video = items.filter((r) => r[0] === '0'),
    audio = items.filter((r) => r[0] === '1')
  assert(video.length >= seconds * 2 - 3, ep.protocol + ' 视频帧数 ' + video.length)
  assert(audio.length >= seconds * 35, ep.protocol + ' 音频帧数 ' + audio.length)
  for (let from = 0; from + 10 <= video.length; from += 10) {
    const different = new Set(video.slice(from, from + 10).map((r) => r.at(-1))).size
    assert(different >= 4, ep.protocol + ' 画面停滞 ' + from)
  }
  return {
    protocol: ep.protocol,
    videoSamples: video.length,
    audioFrames: audio.length,
    errors: stderr.slice(0, 360),
  }
}
try {
  const { page, button, ipc, proc } = app
  await button('选择视频').click()
  await nativeFile(proc.pid, files.audioVideo)
  await page.getByText('中文路径 (HEVC) & AAC.mp4', { exact: true }).waitFor()
  await button('开始推流').click()
  await button('停止推流').waitFor()
  const first = await ipc('status')
  const rtc = first.endpoints.find((e) => e.protocol === 'webrtc')
  const live = await browser.newPage()
  await live.goto(rtc.page)
  await live.waitForFunction(() => document.querySelector('video')?.currentTime > 0.5)
  const start = Date.now()
  const sample = async () => {
    const timer = (Date.now() - start) / 1000
    const s = await ipc('status')
    assert.equal(s.id, first.id)
    const video = await live.evaluate(() => {
      const v = document.querySelector('video')
      return { time: v.currentTime, decoded: v.getVideoPlaybackQuality().totalVideoFrames }
    })
    return {
      timer,
      frames: s.progress.frames,
      position: s.progress.position,
      rtc: video.time,
      rtcFrames: video.decoded,
    }
  }
  const watch = async () => {
    const checks = [await sample()]
    while ((Date.now() - start) / 1000 < seconds) {
      await delay(5000)
      const point = await sample(),
        last = checks.at(-1)
      assert(point.frames > last.frames && point.rtcFrames > last.rtcFrames, '推流或 WebRTC 画面停滞')
      assert(point.position > last.position && point.rtc > last.rtc, '时间戳没有前进')
      checks.push(point)
      if (checks.length % 5 === 1) console.log('播放检查', point)
    }
    return checks
  }
  const [checks, ...reads] = await Promise.all([
    watch(),
    ...first.endpoints.filter((e) => e !== rtc).map(continuous),
  ])
  const result = { seconds, loops: Math.floor(checks.at(-1).position / 5), reads, checks }
  console.log('持续播放', seconds, '秒，已跨过', result.loops, '次循环', reads)
  await writeFile(join(report, 'soak.json'), JSON.stringify(result, null, 2))
  await button('停止推流').click()
  await button('开始推流').waitFor()
  assert.deepEqual(app.errors, [])
} finally {
  await browser.close()
  await app.close()
}
