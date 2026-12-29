import { chromium } from 'playwright'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { mkdir, mkdtemp } from 'node:fs/promises'
import { resolve, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

export const binary = resolve(process.env.STREAMDESK_EXE || 'src-tauri/target/release/streamdesk.exe')
export const report = resolve(process.env.STREAMDESK_REPORT || 'artifacts/desktop')

export async function freePort() {
  const handle = createServer()
  handle.listen(0, '127.0.0.1')
  await once(handle, 'listening')
  const port = handle.address().port
  await new Promise((r) => handle.close(r))
  return port
}

// Only opt the child under test into CDP. The distributed app has no test
// commands, automation server or hard-coded debugging endpoint.
export async function launch(profile) {
  await mkdir(report, { recursive: true })
  profile ??= await mkdtemp(join(report, 'webview-'))
  const port = await freePort()
  const errors = []
  const env = { ...process.env }
  if (env.STREAMDESK_ISOLATED) {
    // Confirm that app-side commands don't use a globally installed FFmpeg.
    for (const name of Object.keys(env)) if (name.toLowerCase() === 'path') delete env[name]
    env.Path = join(process.env.SystemRoot, 'System32') + ';' + process.env.SystemRoot
  }
  const proc = spawn(binary, [], {
    cwd: report,
    windowsHide: true,
    stdio: 'ignore',
    env: {
      ...env,
      WEBVIEW2_USER_DATA_FOLDER: profile,
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port} --remote-debugging-address=127.0.0.1 --disable-features=msEdgeFirstRunExperience`,
    },
  })
  const exited = once(proc, 'exit')
  let browser, page
  async function close() {
    await browser?.close().catch(() => {})
    if (proc.exitCode === null && !proc.signalCode) proc.kill()
    await exited
  }
  try {
    const since = Date.now()
    const startupTimeout = process.env.GITHUB_ACTIONS === 'true' ? 45000 : 25000
    while (Date.now() - since < startupTimeout) {
      if (proc.exitCode !== null) throw new Error('软件在启动期间退出 ' + proc.exitCode)
      try {
        browser ??= await chromium.connectOverCDP('http://127.0.0.1:' + port, { timeout: 1500 })
        page = browser
          .contexts()
          .flatMap((ctx) => ctx.pages())
          .find((p) => p.url().includes('tauri.localhost'))
        if (page) break
      } catch {
        /* Wait until WebView2 has created its first page. */
      }
      await delay(125)
    }
    if (!page) throw new Error('WebView2 窗口未就绪')
    page.on('pageerror', (e) => errors.push(e.message))
    page.on('console', (e) => {
      if (e.type() === 'error') errors.push(e.text())
    })
    // A cold hosted WebView can expose CDP before the app and media
    // probe are ready. Allow startup time only for this initial screen.
    page.setDefaultTimeout(startupTimeout)
    const shot = async (name) => {
      const options = { path: join(report, name + '.png'), animations: 'disabled', scale: 'css' }
      try {
        return await page.screenshot(options)
      } catch (e) {
        if (!e.message.includes('Unable to capture screenshot')) throw e
        await delay(250)
        return await page.screenshot(options)
      }
    }
    try {
      await page.getByRole('heading', { name: '流光推流台' }).waitFor()
      await page.getByText('暮色湖畔 · 示例视频.mp4', { exact: true }).waitFor()
      await page.locator('[aria-label="RTSP 地址"]').waitFor()
      await page.waitForFunction(() => document.querySelector('[aria-label="RTSP 地址"]').value !== '')
      page.setDefaultTimeout(9000)
    } catch (e) {
      await shot('failed-start')
      throw new Error(
        [e.message, await page.locator('body').innerText(), ...errors].join('\n').slice(0, 2200),
      )
    }
    const ipc = (cmd, args = {}) =>
      page.evaluate(({ cmd, args }) => window.__TAURI_INTERNALS__.invoke(cmd, args), { cmd, args })
    const button = (name) => page.getByRole('button', { name, exact: true })
    const sw = (name) => page.getByRole('switch', { name, exact: true })
    return { page, shot, errors, proc, browser, profile, exited, close, button, sw, ipc }
  } catch (e) {
    await close()
    throw e
  }
}
