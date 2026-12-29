import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, readFile, copyFile, readdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

const read = (path) => readFile(path, 'utf8')
const json = async (path) => JSON.parse(await read(path))
const { version } = await json('package.json')
const cfg = await json('src-tauri/tauri.conf.json')
const updater = cfg.plugins.updater
const repo = 'whoarei/streaming-tools'
const prefix = 'StreamDesk-' + version
const portable = prefix + '-win-x64.zip'
const installer = prefix + '-win-x64-setup.exe'
const source = prefix + '-source.zip'
const manual = prefix + '-Manual.zh-CN.html'
const summary = (await read('CHANGELOG.md'))
  .split('## ' + version + '\n')[1]
  ?.split('\n## ')[0]
  ?.trim()
const stage = resolve('artifacts/publish')
const file = (name) => join(stage, name)
const mode = process.argv[2]

assert.match(version, /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/)
assert.equal(cfg.version, version)
const lock = await json('package-lock.json')
assert.equal(lock.version, version)
assert.equal(lock.packages[''].version, version)
for (const path of ['src-tauri/Cargo.toml', 'src-tauri/Cargo.lock']) {
  assert.equal(
    (await read(path)).match(/name = "streamdesk"\r?\nversion = "([^"]+)"/)?.[1],
    version,
    path,
  )
}
assert.equal(updater.requireSignedVersion, true)
assert.equal(updater.allowDowngrades, false)
assert.deepEqual(updater.endpoints, [
  'https://github.com/' + repo + '/releases/latest/download/latest.json',
])
assert(Buffer.from(updater.pubkey, 'base64').toString().includes('minisign public key'))
assert(summary, 'Missing changelog section')
if (process.env.GITHUB_REF_TYPE === 'tag') {
  assert.equal(process.env.GITHUB_REF_NAME, 'v' + version)
  assert.equal(process.env.GITHUB_REPOSITORY, repo)
}
async function hash(path) {
  const h = createHash('sha256')
  for await (const chunk of createReadStream(path)) h.update(chunk)
  return h.digest('hex')
}
async function sums() {
  const result = []
  for (const name of (await readdir(stage)).filter((n) => n !== 'SHA256SUMS.txt').sort()) {
    assert.match(name, /^[A-Za-z0-9._-]+$/)
    result.push((await hash(file(name))) + '  ' + name)
  }
  return result.join('\n') + '\n'
}

async function stageDownloads() {
  await mkdir(stage, { recursive: true })
  for (const name of [portable, installer, source, manual]) {
    await copyFile(join('release', name === manual ? '使用手册.html' : name), file(name))
  }
  assert.deepEqual((await readdir(stage)).sort(), [portable, installer, source, manual].sort())
  await writeFile(file('SHA256SUMS.txt'), await sums())
}
async function sign() {
  assert.equal(await read(file('SHA256SUMS.txt')), await sums(), 'staging checksums')
  const originals = [portable, installer, source, manual, 'SHA256SUMS.txt'].sort()
  assert.deepEqual((await readdir(stage)).sort(), originals)
  const env = { ...process.env }
  for (const k of ['TAURI_SIGNING_PRIVATE_KEY', 'TAURI_SIGNING_PRIVATE_KEY_PASSWORD']) {
    assert(env[k]?.trim(), 'missing ' + k)
    env[k] = env[k].trim()
  }
  const signed = {}
  for (const name of [installer, portable]) {
    execFileSync(
      process.execPath,
      ['node_modules/@tauri-apps/cli/tauri.js', 'signer', 'sign', '--app-version', version, file(name)],
      { env, windowsHide: true, stdio: ['ignore', 'ignore', 'inherit'] },
    )
    const signature = (await read(file(name + '.sig'))).trim()
    assert(signature.length > 100)
    signed[name] = { url: `https://github.com/${repo}/releases/download/v${version}/${name}`, signature }
  }
  const latest = {
    version,
    notes: summary,
    pub_date: new Date().toISOString(),
    platforms: {
      'windows-x86_64': signed[installer],
      'windows-x86_64-portable': signed[portable],
    },
  }
  await writeFile(file('latest.json'), JSON.stringify(latest, null, 2) + '\n')
  await writeFile(file('SHA256SUMS.txt'), await sums())
}

async function verify() {
  const names = [
    portable,
    installer,
    source,
    manual,
    'SHA256SUMS.txt',
    'latest.json',
    portable + '.sig',
    installer + '.sig',
  ]
  assert.deepEqual((await readdir(stage)).sort(), names.sort())
  assert.equal(await read(file('SHA256SUMS.txt')), await sums())
  execFileSync(
    'cargo',
    [
      'run',
      '--quiet',
      '--locked',
      '--manifest-path',
      'scripts/verify-update/Cargo.toml',
      '--target-dir',
      'artifacts/verify-cli',
      '--',
      stage,
    ],
    { windowsHide: true, stdio: 'inherit' },
  )
  const link = (name, title) =>
    '[' + title + '](https://github.com/' + repo + '/releases/download/v' + version + '/' + name + ')'
  const text = [
    '### Windows x64',
    link(installer, '下载安装包') +
      '　·　' +
      link(portable, '下载免安装版') +
      '　·　' +
      link(manual, '中文手册') +
      '　·　' +
      link(source, '完整项目源码与上游归档'),
    '免安装版请完整解压后打开 `StreamDesk.exe`。默认仅本机，若要给其他设备使用，请在主界面开启「允许外部访问」。外部读取没有密码，请仅用于可信网络。',
    '### 本次更新',
    summary,
    '### 校验与更新',
    '应用内更新通过 Tauri 签名验证。Windows EXE 未使用 Authenticode 代码签名。手动下载可对照 ' +
      link('SHA256SUMS.txt', 'SHA-256 校验清单') +
      '。两个 .sig 文件和 latest.json 供更新器使用。',
  ].join('\n\n')
  await writeFile('artifacts/release-notes.md', text + '\n')
}

switch (mode) {
  case 'check':
    break
  case 'stage':
    await stageDownloads()
    break
  case 'sign':
    await sign()
    break
  case 'verify':
    await verify()
    break
  default:
    throw Error('Expected check, stage, sign, or verify')
}
console.log('Release', version, mode, 'OK')
