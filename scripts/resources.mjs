import { archive, digest } from './archives.mjs'
import { buildServer, serverAssets, serverVersion, goVersion } from './media-server/build.mjs'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, copyFile, rename, rm, writeFile, cp, readdir } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createNotices } from './third-party.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const cache = join(root, 'artifacts/cache')
const target = join(root, 'src-tauri/resources')
const ff = {
  id: 'ffmpeg',
  file: 'ffmpeg-n8.1.3-1018-g945159fc5b-win64-gpl-shared-8.1.zip',
  url: 'https://github.com/FFmpeg-Builds/FFmpeg-Builds/releases/download/autobuild-2026-11-30-12-45/ffmpeg-n8.1.3-1018-g945159fc5b-win64-gpl-shared-8.1.zip',
  sha256: 'c857d67074b27ebbe31f22aaffea840dbf471d199c141b7fa89f1f18c28c4022',
}
const runtime = [{ ...serverAssets[0], serverVersion, goVersion }, ...serverAssets.slice(1), ff]
const tool = (program, args) =>
  execFileSync(program, args, { cwd: root, windowsHide: true, stdio: 'inherit' })
async function prepare() {
  if (process.platform !== 'win32' || process.arch !== 'x64') throw Error('发行构建要求 Windows x64')
  await mkdir(cache, { recursive: true })
  const work = await mkdtemp(join(cache, 'runtime-'))
  try {
    const expected = JSON.parse(await readFile(join(root, 'scripts/runtime-hashes.json'), 'utf8'))
    for (const [file, sha] of Object.entries(expected)) {
      if (!/^[a-f0-9]{64}$/.test(sha)) throw Error('无效的 SHA-256 ' + file)
    }
    const valid = await Promise.all(
      Object.entries(expected).map(async ([file, sha]) => {
        const path = join(target, file)
        return existsSync(path) && (await digest(path)) === sha
      }),
    )
    if (!valid.every(Boolean)) {
      const bin = join(work, 'bin'),
        lic = join(work, 'licenses')
      await mkdir(bin)
      await mkdir(lic)
      await buildServer({ root, work, bin, lic, archive, digest })
      const top = ff.file.slice(0, -4)
      tool('tar.exe', [
        '-xf',
        await archive(ff),
        '-C',
        work,
        '--strip-components',
        '1',
        top + '/bin',
        top + '/LICENSE.txt',
      ])
      await rename(join(work, 'LICENSE.txt'), join(lic, 'FFmpeg-GPL-3.0.txt'))
      for (const [file, sha] of Object.entries(expected)) {
        const source = join(work, file)
        const actual = await digest(source)
        if (actual !== sha) throw new Error('运行组件校验失败 ' + file + ' SHA256 ' + actual)
      }
      for (const file of Object.keys(expected)) {
        const source = join(work, file)
        const dest = join(target, file)
        await mkdir(dirname(dest), { recursive: true })
        await copyFile(source, dest)
      }
    }
    for (const f of await readdir(join(target, 'bin'))) {
      if (!expected['bin/' + f]) throw Error('发现未声明的运行文件，请检查 ' + f)
    }
    await cp(join(root, 'licenses'), join(target, 'licenses'), { recursive: true })
    await copyFile(join(root, 'media/sample.mp4'), join(target, 'sample.mp4'))
    await copyFile(join(root, 'docs/使用手册.html'), join(target, 'manual.html'))
    await createNotices(root, join(target, 'licenses'))
    const ffmpeg = join(target, 'bin/ffmpeg.exe')
    const info = ['-version', '-buildconf', '-L'].map((arg) =>
      execFileSync(ffmpeg, ['-hide_banner', arg], { windowsHide: true, encoding: 'utf8' }),
    )
    await writeFile(join(target, 'licenses/FFmpeg-build.txt'), info.join('\n'))
    await writeFile(join(target, 'licenses/runtime.json'), JSON.stringify(runtime, null, 2) + '\n')
    console.log('媒体组件校验完成。已准备示例、使用手册和第三方声明。')
  } finally {
    // Only remove the unique scratch directory allocated above.
    await rm(work, { recursive: true, force: true })
  }
}
await prepare()
