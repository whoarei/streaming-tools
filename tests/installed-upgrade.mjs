// The installer test changes the current user's installation. Only run on a
// disposable GitHub-hosted Windows runner for this repository.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { launch, binary } from './window.mjs'

assert.equal(process.env.GITHUB_ACTIONS, 'true')
assert.equal(process.env.STREAMDESK_HOST_KIND, 'github-hosted')
assert.equal(process.env.GITHUB_REPOSITORY, 'whoarei/streaming-tools')
const previous = process.env.STREAMDESK_FROM_VERSION
assert.match(previous, /^\d+\.\d+\.\d+$/)
const channel = process.argv[2]
assert(['installer', 'portable'].includes(channel))
const portable = channel === 'portable'
const expected = portable
  ? resolve(process.env.RUNNER_TEMP, 'portable', 'StreamDesk-' + previous + '-win-x64', 'StreamDesk.exe')
  : resolve(process.env.LOCALAPPDATA, 'StreamDesk/streamdesk.exe')
assert.equal(binary.toLowerCase(), expected.toLowerCase())
const action = portable ? '解压并打开新版' : '安装并重启'
const target = JSON.parse(await readFile('package.json', 'utf8')).version
const app = await launch()
const { page, ipc, shot, button } = app
try {
  const start = await ipc('bootstrap')
  assert.equal(start.version, process.env.STREAMDESK_FROM_VERSION)
  assert.equal(start.portable, portable)
  const open = () => page.getByRole('button', { name: /^(检查更新|发现新版本 )/ }).click()
  await open()
  await page.getByText('发现新版本 v' + target, { exact: true }).waitFor({ timeout: 45000 })
  await shot('check')
  await button('下载更新').click()
  await page.getByText('签名与版本验证通过', { exact: true }).waitFor({ timeout: 360000 })
  await shot('verified')
  await button('稍后').click()
  await button('开始推流').click()
  await button('停止推流').waitFor({ timeout: 30000 })
  await open()
  assert(await button(action).isDisabled())
  await shot('stream-protected')
  await button('稍后').click()
  await button('停止推流').click()
  await button('开始推流').waitFor({ timeout: 30000 })
  await open()
  assert(await button(action).isEnabled())
  await button(action)
    .click()
    .catch((err) => {
      // The WebView can close before Playwright receives the click response.
      if (!page.isClosed()) throw err
    })
  const [code] = await Promise.race([
    app.exited,
    new Promise((_, reject) => {
      setTimeout(() => reject(Error('Updater did not exit')), 60000).unref()
    }),
  ])
  assert.equal(code, 0)
  console.log('Tauri verified and launched the update to', target)
} catch (e) {
  await shot('upgrade-failure').catch(() => {})
  console.error(
    e.message,
    await page
      .locator('dialog')
      .innerText({ timeout: 1500 })
      .catch(() => ''),
  )
  throw e
} finally {
  await app.close()
}
