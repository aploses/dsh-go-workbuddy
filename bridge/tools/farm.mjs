// 建一个 node_modules 符号链接农场，让 dsh-connect-workbuddy 的 peer 依赖能以
// 裸包名解析到（ESM 从包的“真实路径”往上找，所以必须配合 --preserve-symlinks）。
import { readdir, mkdir, rm, symlink, stat } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join, dirname, basename } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'

const here = dirname(fileURLToPath(import.meta.url))
const root = dirname(here)
const nm = join(root, 'node_modules')

const DSH_HOME = process.env.DSH_HOME || join(homedir(), '.dsh')
const HOST_NM = process.env.DSH_HOST_MODULES || '/opt/dsh/node_modules'
const PROFILES = join(DSH_HOME, 'profiles')

async function linkAll(fromDir, intoDir) {
  let names = []
  try {
    names = await readdir(fromDir)
  } catch {
    return
  }
  for (const name of names) {
    const target = join(fromDir, name)
    const dest = join(intoDir, name)
    try {
      const st = await stat(target)
      if (!st.isDirectory()) continue
    } catch {
      continue
    }
    if (name.startsWith('@')) {
      await mkdir(dest, { recursive: true })
      await linkAll(target, dest)
      continue
    }
    if (existsSync(dest)) continue
    await symlink(target, dest, 'dir')
  }
}

await rm(nm, { recursive: true, force: true })
await mkdir(nm, { recursive: true })

// 0) vendor 自带的核心代码：优先用它，彻底不依赖 profile 里装的 dsh-connect-workbuddy
const vendor = join(root, 'vendor', 'dsh-connect-workbuddy')
if (existsSync(vendor)) await symlink(vendor, join(nm, 'dsh-connect-workbuddy'), 'dir')

// 1) 宿主自带依赖（@earendil-works/pi-ai、@deepseek-ai/* 等）
await linkAll(HOST_NM, nm)

// 2) 各 profile 装的插件与 dsh-* 包
let profiles = []
try {
  profiles = await readdir(PROFILES)
} catch {}
for (const p of profiles) await linkAll(join(PROFILES, p, 'node_modules'), nm)

const found = existsSync(join(nm, 'dsh-connect-workbuddy'))
console.log(existsSync(vendor) ? 'farm ok（自带 vendor）: ' + nm : (found ? 'farm ok（profile 副本）: ' + nm : 'farm 缺 dsh-connect-workbuddy'))
process.exitCode = found ? 0 : 1