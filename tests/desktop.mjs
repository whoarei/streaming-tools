import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import { createSocket } from 'node:dgram'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { launch, report, binary } from './window.mjs'
import { fixtures, decode, simultaneous, eventually, nativeFile, closeWindow } from './streams.mjs'

const facts = { binary: basename(binary), checks: [] }
function record(title, result = true) {
  facts.checks.push({ title, result })
  console.log('PASS', title)
}
async function released(tcp, udp = []) {
  for (const port of [...tcp, ...udp]) {
    await eventually(
      async () => {
        const socket = tcp.includes(port) ? createServer() : createSocket('udp4')
        try {
          const listening = once(socket, 'listening')
          if (tcp.includes(port)) socket.listen(port, '127.0.0.1')
          else socket.bind(port, '127.0.0.1')
          await listening
          return true
        } catch {
          return false
        } finally {
          try {
            socket.close()
          } catch {}
        }
      },
      5000,
      '等待释放端口 ' + port,
    )
  }
}
const fix = await fixtures()
const app = await launch()
const { page, button, sw, ipc, shot, proc } = app
const input = (label) => page.getByLabel(label, { exact: true })
const stopped = async () => {
  await button('停止推流').click()
  await button('开始推流').waitFor()
  assert.equal((await ipc('status')).active, null)
}
const started = async () => {
  await button('开始推流').click()
  await button('停止推流').waitFor({ timeout: 20000 })
  const s = await ipc('status')
  assert(s.active && s.progress.frames > 0)
  return s
}
const apply = async () => {
  await button('应用并重启').click()
  await button('应用并重启').waitFor({ state: 'hidden', timeout: 21000 })
  return ipc('status')
}
async function choose(file, expected = true) {
  await button('选择视频').click()
  await nativeFile(proc.pid, file)
  if (expected) await page.getByText(basename(file), { exact: true }).waitFor()
  else await page.getByRole('alert').waitFor()
}
const toggle = async (label, on) => {
  const el = sw(label)
  if ((await el.getAttribute('aria-checked')) !== String(on)) await el.click()
  assert.equal(await el.getAttribute('aria-checked'), String(on))
}
const demo = async () => {
  await button('使用示例').click()
  await page.getByText('暮色湖畔 · 示例视频.mp4', { exact: true }).waitFor()
}
const allTcp = [554, 1935, 8888, 8889],
  allUdp = [8189, 8890]
try {
  const metrics = []
  for (const [width, height] of [
    [870, 600],
    [920, 675],
    [1024, 700],
    [1200, 810],
    [1366, 920],
    [1180, 812],
  ]) {
    await page.setViewportSize({ width, height })
    await delay(150)
    const m = await page.evaluate(() => {
      const widgets = [...document.querySelectorAll('button,input,h1,h2')]
      return {
        width: innerWidth,
        height: innerHeight,
        scrollWidth: document.body.scrollWidth,
        scrollHeight: document.body.scrollHeight,
        clipped: widgets
          .filter((e) => e.scrollWidth > e.clientWidth + 2 && e.getBoundingClientRect().width > 0)
          .map((e) => e.getAttribute('aria-label') || e.innerText),
        overflow: widgets.some((e) => e.getBoundingClientRect().right > innerWidth + 2),
      }
    })
    await shot('size-' + width)
    assert(!m.overflow)
    assert.equal(m.scrollWidth <= m.width, true)
    metrics.push(m)
  }
  record('六种窗口尺寸', metrics)
  await shot('initial')
  const original = (await ipc('bootstrap')).defaults
  const expected = [
    'rtsp://127.0.0.1:554/live',
    'rtmp://127.0.0.1:1935/live',
    'http://127.0.0.1:8888/live/index.m3u8',
    'http://127.0.0.1:8889/live/',
    'http://127.0.0.1:8889/live/whep',
    'srt://127.0.0.1:8890?streamid=read:live',
  ]
  // Capture writes at the Clipboard API boundary without replacing the user's clipboard.
  await page.evaluate(() => {
    if (typeof navigator.clipboard?.writeText !== 'function') throw Error('Clipboard API unavailable')
    window.copies = []
    navigator.clipboard.writeText = async (text) => {
      window.copies.push(text)
    }
  })
  for (const label of ['RTSP', 'RTMP', 'HLS', 'WebRTC', 'WHEP', 'SRT']) {
    if (label === 'WHEP') await button('WHEP').click()
    await button('复制' + label + '地址').click()
  }
  await button('复制全部地址').click()
  const copied = await page.evaluate(() => window.copies)
  assert.deepEqual(copied, [...expected, expected.join('\r\n')])
  await button('网页').click()
  record('逐条复制、WebRTC 网页与 WHEP、复制全部', copied)
  await input('流名称').fill('bad?input')
  assert(await button('开始推流').isDisabled())
  await input('流名称').fill('live')
  await button('仅 RTSP').click()
  await toggle('RTSP', false)
  assert(await button('开始推流').isDisabled())
  await button('全部开启').click()
  const blocker = createServer()
  blocker.listen(0, '127.0.0.1')
  await once(blocker, 'listening')
  try {
    await button('端口设置').click()
    const field = input('RTSP 端口')
    await field.fill('1935')
    await page.getByText(/端口重复/).waitFor()
    assert(await button('保存设置').isDisabled())
    await field.fill(String(blocker.address().port))
    await page.getByText(/已被占用/).waitFor()
    await shot('port-conflict')
    await page.getByRole('button', { name: /改用 \d+/ }).click()
    await page.getByText('已启用的端口检查通过').waitFor()
    assert.notEqual(await field.inputValue(), String(blocker.address().port))
    await button('恢复默认端口').click()
    await page.getByText('已启用的端口检查通过').waitFor()
    await shot('ports')
    await button('保存设置').click()
  } finally {
    blocker.close()
  }
  record('非法流名、空协议、同端口与外部占用提示')
  const main = await started()
  assert.deepEqual(main.active, original)
  await page.getByRole('img', { name: '推流回读画面' }).waitFor()
  const result = await simultaneous(main, { width: 1280, height: 720, audio: false })
  record('示例视频同时解码五个协议及两个网页', result)
  await shot('live')
  await button('暂停预览').click()
  const frames = (await ipc('status')).progress.frames
  await eventually(
    async () => (await ipc('status')).progress.frames > Math.max(320, frames + 40),
    18000,
    '跨循环边界',
  )
  await button('恢复预览').click()
  assert.equal((await ipc('status')).id, main.id)
  record('暂停预览仍继续推流且跨越 12 秒循环边界')
  await button('480p').click()
  await delay(300)
  await shot('pending')
  assert.equal((await ipc('status')).id, main.id)
  await button('撤销').click()
  await button('仅 RTSP').click()
  await button('480p').click()
  await input('流名称').fill('lab/cam_01')
  assert.equal(await input('RTSP 地址').inputValue(), expected[0])
  await button('端口设置').click()
  await toggle('允许 RTSP 使用 UDP', true)
  await input('RTSP 端口').fill('8554')
  await button('保存设置').click()
  const rtsp = await apply()
  assert.notEqual(rtsp.id, main.id)
  assert.equal(rtsp.endpoints[0].url, 'rtsp://127.0.0.1:8554/lab/cam_01')
  await released(allTcp, allUdp)
  const decoded = await Promise.all(
    ['tcp', 'udp'].map((transport) => decode(rtsp.endpoints[0].url, transport)),
  )
  assert(decoded.every((r) => r.width === 854 && r.height === 480))
  record('在线切换至 480p、嵌套流名和 RTSP 8554，TCP 与 UDP 均连续解码', decoded)
  await button('自定义').click()
  await input('画面短边').fill('361')
  assert(await button('使用此画质').isDisabled())
  await input('画面短边').fill('360')
  await input('目标码率').fill('700')
  await input('帧率上限').fill('15')
  await shot('custom')
  await button('使用此画质').click()
  await toggle('HLS', true)
  await toggle('RTSP', false)
  const hls = await apply()
  assert.deepEqual(hls.active.enabled, ['hls'])
  await released([8554, 554, 1935, 8889], [8000, 8001, 8189, 8890])
  const custom = await decode(hls.endpoints[2].url)
  assert.deepEqual([custom.width, custom.height, hls.plan.fps], [640, 360, 15])
  record('仅 HLS，自定义 360p / 700 kbps / 15 fps，原 RTSP 端口关闭', custom)
  await stopped()
  await button('端口设置').click()
  await button('恢复默认端口').click()
  await button('保存设置').click()
  await input('流名称').fill('live')
  await button('原画').click()
  await button('全部开启').click()
  await choose(fix.audioOnly, false)
  await page.getByText('暮色湖畔 · 示例视频.mp4', { exact: true }).waitFor()
  await button('关闭提示').click()
  await choose(fix.audioVideo)
  const sound = await started()
  assert(sound.plan.opus && sound.plan.aac && !sound.plan.copy)
  const checks = await simultaneous(sound, { width: 960, height: 540, audio: true })
  assert(checks[5].decodedAudio > 0, 'HLS 未解码音频')
  await shot('sound')
  record('中文路径 HEVC + AAC 转 H.264，五协议并发，浏览器收到音频', checks)
  await toggle('推送音频', false)
  await button('仅 RTSP').click()
  const silent = await apply()
  assert.equal(silent.plan.codec, 'H.265')
  assert.equal(silent.plan.copy, true)
  const hevc = await decode(silent.endpoints[0].url)
  assert.equal(hevc.audio.length, 0)
  record('仅 RTSP 时 H.265 直推和关闭音频', hevc)
  await stopped()
  await choose(fix.vertical)
  let stat = await started()
  assert(!stat.plan.copy && stat.plan.width === 480 && stat.plan.height === 720)
  const portrait = await decode(stat.endpoints[0].url)
  assert.equal(portrait.height, 720)
  record('旋转视频方向和实际尺寸', portrait)
  await stopped()
  await choose(fix.avi)
  await toggle('循环播放', false)
  stat = await started()
  assert(!stat.plan.copy && stat.plan.codec === 'H.264')
  await page.getByText('已播完', { exact: true }).waitFor({ timeout: 11000 })
  await released([554])
  record('AVI 自动转码与单次播完释放端口')
  await demo()
  await toggle('循环播放', true)
  await button('全部开启').click()
  await started()
  await button('运行日志').click()
  const logs = await ipc('read_logs')
  assert(!logs.some((l) => /rtsp:\/\/publisher:[0-9a-f]{32}@/.test(l.message)))
  await page.getByText('暂停刷新').waitFor()
  await shot('logs')
  await button('关闭').click()
  assert.deepEqual(app.errors, [])
  await closeWindow(proc.pid)
  await app.exited
  await released(allTcp, allUdp)
  record('正常关闭主窗口释放所有监听')
} catch (e) {
  await shot('failure').catch(() => {})
  console.error('FAILED', e, app.errors)
  console.error((await ipc('read_logs').catch(() => [])).slice(-12))
  throw e
} finally {
  await app.close()
  await writeFile(join(report, 'checks.json'), JSON.stringify(facts, null, 2))
}

const second = await launch(app.profile)
try {
  await second.button('开始推流').click()
  await second.button('停止推流').waitFor()
  await second.page.getByRole('img', { name: '推流回读画面' }).waitFor()
  assert.equal((await second.ipc('status')).active.bind, '127.0.0.1')
  second.proc.kill()
  await second.exited
  await released(allTcp, allUdp)
  record('重开恢复本机范围，异常退出时子进程随宿主关闭')
} finally {
  await second.close()
}
await writeFile(join(report, 'checks.json'), JSON.stringify(facts, null, 2))
console.log('All', facts.checks.length, 'desktop checks passed.')
