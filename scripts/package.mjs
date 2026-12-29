import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, copyFile, rename, rm, writeFile, cp, readdir } from 'node:fs/promises'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const release = join(root, 'release')
const cache = join(root, 'artifacts/cache')
const output = join(root, 'src-tauri/target/release')
const sevenZip = process.env.SEVENZIP || join(process.env.ProgramFiles, '7-Zip', '7z.exe')
const { version } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
const base = 'StreamDesk-' + version
const portable = base + '-win-x64'
const files = [portable + '-setup.exe', portable + '.zip', base + '-source.zip', '使用手册.html']
const sourceOnly = process.argv.includes('--source-only')
const sourceFiles = [
  '.github',
  'CHANGELOG.md',
  '.gitignore',
  '.gitattributes',
  '.prettierrc.json',
  'index.html',
  'package.json',
  'package-lock.json',
  'tsconfig.json',
  'vite.config.ts',
  'README.md',
  'docs',
  'licenses',
  'media',
  'scripts',
  'tests',
  'src',
  'src-tauri/build.rs',
  'src-tauri/Cargo.toml',
  'src-tauri/Cargo.lock',
  'src-tauri/tauri.conf.json',
  'src-tauri/capabilities',
  'src-tauri/icons',
  'src-tauri/src',
]
const sources = [
  [
    'ffmpeg-945159fc5b',
    'FFmpeg/FFmpeg',
    '945159fc5ba05803b630b64bfe62ace6d50b85ad',
    '5c7e577c1b820fb0f7f22354878e540cd08a025125b893e55bfc8d4dc200647a',
  ],
  [
    'ffmpeg-builds-20261130',
    'FFmpeg-Builds/FFmpeg-Builds',
    'refs/tags/autobuild-2026-11-30-12-45',
    'f2bf130cc0238b78bf3ac4860169a3b9d6274ae300d119ededed3cbb897c2f6d',
  ],
  [
    'mediamtx-v1.23.0',
    'bluenviron/mediamtx',
    'refs/tags/v1.23.0',
    'acaf06c3cbf67f4b388c047f4a77233de4f09cb65891e386a6b430a03688efa1',
  ],
]
const tool = (program, args) =>
  execFileSync(program, args, { cwd: root, windowsHide: true, stdio: 'inherit' })
async function digest(path) {
  const hash = createHash('sha256')
  for await (const part of createReadStream(path)) hash.update(part)
  return hash.digest('hex')
}
async function sums(dir, names) {
  const values = []
  for (const name of names) values.push((await digest(join(dir, name))) + '  ' + name)
  await writeFile(join(dir, 'SHA256SUMS.txt'), values.join('\n') + '\n')
}

async function zip(dir, entry, file) {
  console.log('Packaging', entry)
  // Server 2022's bundled tar can crash while writing a ZIP. Explicit UTF-8
  // names preserve the Chinese manual on both Explorer and the Rust updater.
  execFileSync(
    sevenZip,
    ['a', '-tzip', '-mm=Deflate', '-mx=3', '-mcu=on', '-mmt=2', '-bsp0', file, entry],
    {
      cwd: dir,
      windowsHide: true,
      stdio: 'inherit',
      timeout: 180000,
    },
  )
  tool(sevenZip, ['t', '-bsp0', file])
}

await mkdir(release, { recursive: true })
await mkdir(cache, { recursive: true })
const stage = await mkdtemp(join(cache, 'pack-'))
try {
  const resources = join(root, 'src-tauri/resources')
  if (!sourceOnly) {
    const setupDir = join(output, 'bundle/nsis')
    const installer = (await readdir(setupDir)).find(
      (s) => s.toLowerCase() === 'streamdesk_' + version + '_x64-setup.exe',
    )
    if (!installer) throw Error('缺少匹配版本的 NSIS 安装程序')
    await copyFile(join(setupDir, installer), join(stage, files[0]))
    const dest = join(stage, portable)
    await mkdir(dest)
    await copyFile(join(output, 'streamdesk.exe'), join(dest, 'StreamDesk.exe'))
    await copyFile(join(root, 'docs/快速开始.txt'), join(dest, '快速开始.txt'))
    await copyFile(join(root, 'docs/使用手册.html'), join(stage, files[3]))
    const bundleFiles = (await readdir(resources, { recursive: true, withFileTypes: true })).filter(
      (e) => e.isFile(),
    )
    for (const file of bundleFiles) {
      const name = join(file.parentPath, file.name).slice(resources.length + 1)
      if ((await digest(join(output, 'resources', name))) !== (await digest(join(resources, name)))) {
        throw Error('打包资源与构建结果不一致，需重新构建 ' + name)
      }
    }
    await cp(resources, join(dest, 'resources'), { recursive: true })
    await sums(dest, [
      'StreamDesk.exe',
      '快速开始.txt',
      ...bundleFiles
        .map(
          (f) =>
            'resources/' +
            join(f.parentPath, f.name)
              .slice(resources.length + 1)
              .replaceAll('\\', '/'),
        )
        .sort(),
    ])
    await zip(stage, portable, join(stage, files[1]))
    await cp(dest, join(release, portable), { recursive: true })
  }
  const source = join(stage, base + '-source')
  for (const path of sourceFiles) {
    await mkdir(dirname(join(source, path)), { recursive: true })
    await cp(join(root, path), join(source, path), { recursive: true })
  }
  const upstream = join(source, 'upstream')
  await mkdir(upstream)
  for (const [name, repo, ref, expected] of sources) {
    console.log('Verifying upstream archive', name)
    const file = name + '.tar.gz'
    const archive = join(cache, file)
    if (!existsSync(archive)) {
      const bundled = join(root, 'upstream', file)
      if (existsSync(bundled)) await copyFile(bundled, archive)
      else {
        tool('curl.exe', [
          '--fail',
          '--location',
          '--show-error',
          '--silent',
          '--retry',
          '3',
          '--max-time',
          '300',
          '--proto',
          '=https',
          '--output',
          archive + '.download',
          'https://codeload.github.com/' + repo + '/tar.gz/' + ref,
        ])
        if ((await digest(archive + '.download')) !== expected) throw Error('源码下载校验失败 ' + file)
        await rename(archive + '.download', archive)
      }
    }
    if ((await digest(archive)) !== expected) throw Error('第三方源码归档校验失败 ' + file)
    await copyFile(archive, join(upstream, file))
  }
  await cp(join(resources, 'licenses'), join(upstream, 'licenses'), { recursive: true })
  await sums(
    upstream,
    sources.map(([name]) => name + '.tar.gz'),
  )
  await zip(stage, base + '-source', join(stage, files[2]))
  for (const file of sourceOnly ? [files[2]] : files)
    await copyFile(join(stage, file), join(release, file))
  await sums(release, files)
  console.log('发行文件已生成', release)
} finally {
  await rm(stage, { recursive: true, force: true })
}
