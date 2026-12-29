import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises'
import { resolve, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import assert from 'node:assert/strict'
import { chromium } from 'playwright'

const { version } = JSON.parse(await readFile('package.json', 'utf8'))
const release = resolve('release')
const portable = 'StreamDesk-' + version + '-win-x64'
const src = 'StreamDesk-' + version + '-source'
const sevenZip = process.env.SEVENZIP || join(process.env.ProgramFiles, '7-Zip', '7z.exe')
const run = (bin, args, more = {}) =>
  execFileSync(bin, args, { windowsHide: true, stdio: 'inherit', ...more })
async function hash(file) {
  const h = createHash('sha256')
  for await (const part of createReadStream(file)) h.update(part)
  return h.digest('hex')
}
async function verify(dir) {
  const lines = (await readFile(join(dir, 'SHA256SUMS.txt'), 'utf8')).trim().split(/\r?\n/)
  for (const line of lines) {
    const [sha, file] = line.split('  ')
    assert.equal(await hash(join(dir, file)), sha, file)
  }
  return lines.length
}

await mkdir('artifacts/release-test', { recursive: true })
const work = await mkdtemp(resolve('artifacts/release-test/中文路径 测试-'))
const result = { files: await verify(release) }
for (const folder of [portable, src]) {
  run(sevenZip, ['x', '-y', '-bso0', '-bsp0', join(release, folder + '.zip'), '-o' + work])
}
const folder = join(work, portable)
const source = join(work, src)
result.portable = await verify(folder)
result.source = await verify(join(source, 'upstream'))
for (const file of [
  'package-lock.json',
  'src-tauri/Cargo.lock',
  'README.md',
  'src-tauri/src/lib.rs',
  'src/main.tsx',
  'docs/使用手册.html',
  'media/sample.mp4',
]) {
  assert.equal(await hash(join(source, file)), await hash(file))
}
assert(!existsSync(join(source, 'src-tauri/resources/bin')))
assert(!existsSync(join(source, 'node_modules')))
const setup = join(release, portable + '-setup.exe')
const unpacked = join(work, 'installer')
run(sevenZip, ['x', '-y', '-bso0', '-bsp0', setup, '-o' + unpacked])
for (const file of await readdir(join(folder, 'resources'), { recursive: true, withFileTypes: true })) {
  if (!file.isFile()) continue
  const name = join(file.parentPath, file.name).slice(folder.length + 1)
  assert.equal(await hash(join(unpacked, name)), await hash(join(folder, name)), name)
}
result.installerContents = true
result.exes = [await hash(join(folder, 'StreamDesk.exe')), await hash(join(unpacked, 'streamdesk.exe'))]
const browser = await chromium.launch({ channel: 'msedge', headless: true })
try {
  const page = await browser.newPage()
  await page.goto(pathToFileURL(join(unpacked, 'resources/manual.html')).href)
  assert.equal(await page.locator('.section').count(), 11)
  assert.equal(await page.locator('#updates').count(), 1)
  assert(
    await page.evaluate(() =>
      Array.from(document.images).every((i) => i.complete && i.naturalWidth > 0),
    ),
  )
  assert.equal(
    await hash(join(unpacked, 'resources/manual.html')),
    await hash(join(release, '使用手册.html')),
  )
  result.manual = true
} finally {
  await browser.close()
}
for (const [key, exe] of [
  ['portable', 'StreamDesk.exe'],
  ['installer', 'streamdesk.exe'],
]) {
  console.log('测试', key)
  run(process.execPath, ['tests/smoke.mjs'], {
    env: {
      ...process.env,
      STREAMDESK_EXE: join(key === 'portable' ? folder : unpacked, exe),
      STREAMDESK_REPORT: join(work, 'test-' + key),
      STREAMDESK_ISOLATED: '1',
    },
  })
  result[key + 'Smoke'] = true
}
await writeFile('artifacts/release-test/report.json', JSON.stringify(result, null, 2))
console.log('发行包验证通过', result)
