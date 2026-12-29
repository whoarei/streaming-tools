import { launch } from './window.mjs'
import { simultaneous, closeWindow } from './streams.mjs'
import assert from 'node:assert/strict'

const app = await launch()
try {
  await app.button('开始推流').click()
  await app.button('停止推流').waitFor({ timeout: 20000 })
  await app.page.getByRole('img', { name: '推流回读画面' }).waitFor()
  const state = await app.ipc('status')
  assert.equal(state.active.enabled.length, 5)
  const results = await simultaneous(state, { width: 1280, height: 720, audio: false })
  console.log(
    '成功读取',
    results.map((r) => r.url),
  )
  await app.shot('release')
  await app.button('停止推流').click()
  await app.button('开始推流').waitFor()
  assert.deepEqual(app.errors, [])
  await closeWindow(app.proc.pid)
  await app.exited
} finally {
  await app.close()
}
