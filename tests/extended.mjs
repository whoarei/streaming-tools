import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { existsSync, writeFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { launch, report, binary } from './window.mjs'
import { eventually, decode, nativeFile } from './streams.mjs'

const app = await launch()
const { button, shot, ipc, page, proc } = app
const facts = []
function verify(title, detail = true) {
  facts.push({ title, detail })
  console.log('PASS', title)
}
const folder = join(dirname(binary), 'resources/bin')
const video = join(report, '1080p 画质实测.mp4')
try {
  const gen = spawnSync(
    join(folder, 'ffmpeg.exe'),
    [
      '-v',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=1920x1080:rate=30',
      '-t',
      '5',
      '-pix_fmt',
      'yuv420p',
      '-c:v',
      'libx264',
      '-preset',
      'superfast',
      '-bf',
      '2',
      '-g',
      '30',
      '-threads',
      '5',
      video,
    ],
    { windowsHide: true, timeout: 30000 },
  )
  assert.equal(gen.status, 0, gen.stderr?.toString())
  await button('选择视频').click()
  await nativeFile(proc.pid, video)
  await page.getByText('1080p 画质实测.mp4', { exact: true }).waitFor()
  await button('仅 RTSP').click()
  await button('1080p').click()
  await button('开始推流').click()
  await button('停止推流').waitFor()
  for (const [preset, width, height] of [
    ['1080p', 1920, 1080],
    ['720p', 1280, 720],
    ['480p', 854, 480],
  ]) {
    if (preset !== '1080p') {
      await button(preset).click()
      await button('应用并重启').click()
      await button('应用并重启').waitFor({ state: 'hidden' })
    }
    const stat = await ipc('status')
    const stream = await decode(stat.endpoints[0].url)
    assert.deepEqual([stream.width, stream.height], [width, height])
    verify('实测画质 ' + preset, stream)
  }
  await button('停止推流').click()
  await button('使用示例').click()
  await button('全部开启').click()
  await button('原画').click()
  await button('开始推流').click()
  await button('停止推流').waitFor()
  for (const p of ['RTSP', 'RTMP', 'SRT']) {
    const lines = await ipc('read_logs')
    await button('播放 ' + p).click()
    const connected = await eventually(
      async () => {
        const more = (await ipc('read_logs')).slice(lines.length)
        return more.find(
          (l) => l.message.startsWith('[' + p + ']') && l.message.includes('is reading from path'),
        )
      },
      8000,
      '内置播放器 ' + p,
    )
    await delay(1500)
    assert(
      !(await ipc('read_logs')).slice(lines.length).some((l) => l.message.startsWith('独立播放器未能')),
    )
    verify('内置播放器连接 ' + p, connected.message)
  }
  await button('停止推流').click()
  const original = (await ipc('bootstrap')).defaults
  const lan = (await ipc('bootstrap')).networks.find((n) => n.ip !== '127.0.0.1')
  if (lan) {
    // Inspect generated URLs without serving any data on the LAN.
    const s = { ...original, bind: lan.ip, stream: 'lan/test' }
    const c = await ipc('preflight', { config: s })
    assert(c.endpoints.every((e) => e.url.includes(lan.ip)))
    await button('端口设置').click()
    await page.getByLabel('访问范围').selectOption(lan.ip)
    await page.getByText(/免密观看/).waitFor()
    await button('取消').click()
    verify('本机可选网卡、局域网地址生成与访问提示，未在局域网发布')
  }
  for (const [key, label] of [
    ['rtmp', 'RTMP'],
    ['srt', 'SRT'],
    ['webrtc', 'WebRTC'],
  ]) {
    const s = await ipc('start', { config: { ...original, enabled: [key], stream: 'lab/camera' } })
    assert(s.active)
    const e = s.endpoints.find((e) => e.protocol === key)
    if (key === 'webrtc') {
      const response = await fetch(e.page)
      assert.equal(response.status, 200)
      verify('单独启用 WebRTC 网页')
    } else {
      const result = await decode(e.url)
      assert(result.width === 1280)
      verify('单独启用 ' + label, result)
    }
    await ipc('stop')
  }
  await button('开始推流').click()
  await button('停止推流').waitFor()
  await page.getByRole('img', { name: '推流回读画面' }).waitFor()
  const log = (await ipc('read_logs')).findLast((l) =>
    l.message.startsWith('configuration loaded from '),
  )
  const file = log.message.slice('configuration loaded from '.length)
  assert(existsSync(file))
  proc.kill()
  await app.exited
  await eventually(() => !existsSync(file), 4000, '异常结束自动移除临时配置')
  verify('强制关闭后会移除本次临时配置')
  assert.deepEqual(app.errors, [])
} catch (e) {
  await shot('failure-extended').catch(() => {})
  console.error(e)
  console.error((await ipc('read_logs').catch(() => [])).slice(-15))
  throw e
} finally {
  await app.close()
  writeFileSync(join(report, 'extended.json'), JSON.stringify(facts, null, 2))
}
