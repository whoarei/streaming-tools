import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createConnection, createServer } from 'node:net'
import { createSocket } from 'node:dgram'
import { join } from 'node:path'
import { writeFile } from 'node:fs/promises'
import { launch, report } from './window.mjs'
import { decode, closeWindow } from './streams.mjs'

const localhost = '127.0.0.1'
const tcp = ['rtsp', 'rtmp', 'hls', 'webrtc']
const udp = ['ice', 'srt']
const protocols = [...tcp, 'srt']
const labels = { rtsp: 'RTSP', rtmp: 'RTMP', hls: 'HLS', webrtc: 'WebRTC', srt: 'SRT' }
async function allocate() {
  const ports = {}
  const sockets = []
  try {
    for (const k of [...tcp, ...udp]) {
      const s = tcp.includes(k) ? createServer() : createSocket('udp4')
      const ready = once(s, 'listening')
      if (tcp.includes(k)) s.listen(0, localhost)
      else s.bind(0, localhost)
      await ready
      sockets.push(s)
      ports[k] = s.address().port
    }
  } finally {
    await Promise.all(sockets.map((s) => new Promise((r) => s.close(r))))
  }
  return ports
}
function listening(port) {
  return new Promise((res, rej) => {
    const s = createConnection({ host: localhost, port, timeout: 3500 })
    s.on('connect', () => {
      s.destroy()
      res(true)
    })
    s.on('error', (e) => {
      s.destroy()
      if (e.code === 'ECONNREFUSED') res(false)
      else rej(e)
    })
    s.on('timeout', () => {
      s.destroy()
      rej(Error('监听状态检查超时'))
    })
  })
}
async function udpTaken(port) {
  const s = createSocket('udp4')
  try {
    const ready = once(s, 'listening')
    s.bind(port, localhost)
    await ready
    return false
  } catch (e) {
    if (e.code === 'EADDRINUSE' || e.code === 'EACCES') return true
    throw e
  } finally {
    try {
      s.close()
    } catch {}
  }
}
async function verifyPorts(ports, enabled) {
  const values = await Promise.all([
    ...tcp.map((k) => listening(ports[k])),
    ...udp.map((k) => udpTaken(ports[k])),
  ])
  assert.deepEqual(
    values,
    [...tcp, 'webrtc', 'srt'].map((k) => enabled.includes(k)),
    '监听与选中协议不符',
  )
}

const ports = await allocate()
const app = await launch()
const { page, button, sw, ipc, proc } = app
const rows = []
try {
  const { defaults } = await ipc('bootstrap')
  defaults.ports = { ...defaults.ports, ...ports }
  await page.evaluate((s) => localStorage.setItem('streamdesk-settings-v1', JSON.stringify(s)), defaults)
  await page.reload()
  await page.waitForFunction(
    (port) => document.querySelector('[aria-label="RTSP 地址"]')?.value.includes(':' + port + '/'),
    ports.rtsp,
  )
  await button('开始推流').click()
  await button('停止推流').waitFor()
  let previous = await ipc('status')
  await verifyPorts(ports, protocols)
  const sequence = [
    ['rtsp'],
    ['rtmp'],
    ['hls'],
    ['webrtc'],
    ['srt'],
    ['rtsp', 'hls', 'srt'],
    ['rtmp', 'webrtc'],
    protocols,
  ]
  for (let i = 0; i < 16; i++) {
    const next = sequence[i % sequence.length]
    for (const k of protocols) {
      const control = sw(labels[k])
      if ((await control.getAttribute('aria-checked')) !== String(next.includes(k)))
        await control.click()
    }
    assert.equal((await ipc('status')).id, previous.id)
    const before = Date.now()
    await button('应用并重启').click()
    await button('应用并重启').waitFor({ state: 'hidden', timeout: 20000 })
    const s = await ipc('status')
    assert(s.active)
    assert.notEqual(s.id, previous.id)
    assert.deepEqual(s.active.enabled, next)
    await verifyPorts(ports, next)
    for (const e of s.endpoints) {
      if (!next.includes(e.protocol)) continue
      assert.equal(
        await page.getByLabel(labels[e.protocol] + ' 地址', { exact: true }).inputValue(),
        e.url,
      )
      assert.equal(+new URL(e.url).port, ports[e.protocol])
    }
    const mark = { enabled: next, durationMs: Date.now() - before }
    rows.push(mark)
    console.log(i + 1, mark)
    previous = s
  }
  await button('自定义').click()
  await page.getByLabel('画面短边', { exact: true }).fill('360')
  await page.getByLabel('目标码率', { exact: true }).fill('700')
  await page.getByLabel('帧率上限', { exact: true }).fill('15')
  await button('使用此画质').click()
  await button('应用并重启').click()
  await button('应用并重启').waitFor({ state: 'hidden', timeout: 20000 })
  const active = await ipc('status')
  const output = await decode(active.endpoints[0].url)
  assert.deepEqual([output.width, output.height, output.fps], [640, 360, 15])
  await button('停止推流').click()
  await button('开始推流').waitFor()
  await verifyPorts(ports, [])
  assert.deepEqual(app.errors, [])
  await writeFile(join(report, 'switching.json'), JSON.stringify({ rows, output }, null, 2))
  console.log('PASS 16 次切换，接收端分辨率和帧率', output)
  await closeWindow(proc.pid)
  await app.exited
} catch (e) {
  await app.shot('switching-failure').catch(() => {})
  console.error((await ipc('read_logs').catch(() => [])).slice(-10))
  throw e
} finally {
  await app.close()
}
