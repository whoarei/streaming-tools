import { launch, freePort } from './window.mjs'
import { decode } from './streams.mjs'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
const app = await launch()
const { button, sw, ipc, page, shot } = app
try {
  const { defaults, networks } = await ipc('bootstrap')
  const host = networks[1]
  if (!host) throw Error('需要一张非回环 IPv4 网卡')
  const port = await freePort()
  await button('仅 RTSP').click()
  await button('端口设置').click()
  await page.getByLabel('RTSP 端口', { exact: true }).fill(String(port))
  await button('保存设置').click()
  await sw('允许外部访问').click()
  await page.waitForFunction(
    (ip) => document.querySelector('[aria-label="RTSP 地址"]')?.value.includes(ip),
    host.ip,
  )
  await button('开始推流').click()
  await button('停止推流').waitFor()
  const s = await ipc('status')
  assert.equal(s.active.allInterfaces, true)
  assert.equal(s.active.bind, host.ip)
  assert(s.endpoints[0].url.startsWith('rtsp://' + host.ip + ':' + port + '/'))
  const results = await Promise.all(
    [host, networks[0]].map((n) => decode('rtsp://' + n.ip + ':' + port + '/' + defaults.stream)),
  )
  assert(results.every((item) => item.width === 1280 && item.height === 720 && item.different > 1))
  console.log(
    'PASS external + loopback',
    host.name,
    results.map((x) => [x.width, x.height, x.different]),
  )
  await button('停止推流').click()
  await button('开始推流').waitFor()
  await delay(400)
  await shot('ext')
  await button('端口设置').click()
  await delay(400)
  await shot('ext-settings')
  await button('取消').click()
  assert.equal(
    await page.evaluate(() => JSON.parse(localStorage.getItem('streamdesk-settings-v1')).allInterfaces),
    false,
  )
  assert.deepEqual(app.errors, [])
} catch (e) {
  console.error(e)
  console.log((await ipc('read_logs')).slice(-4))
  await shot('ext-fail')
  throw e
} finally {
  await app.close()
}
