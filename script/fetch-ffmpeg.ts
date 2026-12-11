/**
 * 从 FFmpeg-Builds 拉取预编译 GPL/static 二进制，按平台分发到 packages/<pkg>/bin。
 *
 * 用法：
 *   bun script/fetch-ffmpeg.ts                 # 处理全部平台
 *   bun script/fetch-ffmpeg.ts win32-x64       # 只处理指定平台
 *
 * 版本：每次运行都从 GitHub release 资产列表中解析出最新的稳定版本号（如 9.1），
 *       资产名由该版本号拼出，不使用 master-latest 或固定常量。
 * 校验：运行时下载同一 release 的 checksums.sha256 并逐个比对。
 */
import { chmod, copyFile, mkdir, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';

type ArchiveType = 'zip' | 'tar.xz';
type Platform = 'win32' | 'linux';
type Arch = 'x64' | 'arm64';
type PlatformToken = 'win64' | 'winarm64' | 'linux64' | 'linuxarm64';

interface Target {
  id: string;
  platform: Platform;
  arch: Arch;
  packageName: string;
  platformToken: PlatformToken;
  archiveType: ArchiveType;
  binaries: string[];
}

const RELEASE = 'latest';
const REPO = 'FFmpeg-Builds/FFmpeg-Builds';
const ASSETS_PAGE_URL = `https://github.com/${REPO}/releases/expanded_assets/${RELEASE}`;
const BASE_URL = `https://github.com/${REPO}/releases/download/${RELEASE}`;
const PROJECT_ROOT = path.resolve(import.meta.dir, '..');
const PACKAGES_DIR = path.join(PROJECT_ROOT, 'packages');
const CACHE_DIR = path.join(PROJECT_ROOT, '.cache', 'ffmpeg');

// FFmpeg-Builds 不提供 macOS 构建；darwin-x64 / darwin-arm64 需在确认可靠源与其校验方式后再加入。
const TARGETS: Target[] = [
  {
    id: 'win32-x64',
    platform: 'win32',
    arch: 'x64',
    packageName: '@mkpkg/ffmpeg-win32-x64',
    platformToken: 'win64',
    archiveType: 'zip',
    binaries: ['ffmpeg.exe', 'ffprobe.exe'],
  },
  {
    id: 'win32-arm64',
    platform: 'win32',
    arch: 'arm64',
    packageName: '@mkpkg/ffmpeg-win32-arm64',
    platformToken: 'winarm64',
    archiveType: 'zip',
    binaries: ['ffmpeg.exe', 'ffprobe.exe'],
  },
  {
    id: 'linux-x64',
    platform: 'linux',
    arch: 'x64',
    packageName: '@mkpkg/ffmpeg-linux-x64',
    platformToken: 'linux64',
    archiveType: 'tar.xz',
    binaries: ['ffmpeg', 'ffprobe'],
  },
  {
    id: 'linux-arm64',
    platform: 'linux',
    arch: 'arm64',
    packageName: '@mkpkg/ffmpeg-linux-arm64',
    platformToken: 'linuxarm64',
    archiveType: 'tar.xz',
    binaries: ['ffmpeg', 'ffprobe'],
  },
];

function fail(message: string): never {
  throw new Error(message);
}

function compareVersions(a: string, b: string): number {
  const left = a.split('.').map(Number);
  const right = b.split('.').map(Number);
  const length = Math.max(left.length, right.length);
  for (let i = 0; i < length; i++) {
    const diff = (left[i] ?? 0) - (right[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

async function fetchStableAssets(): Promise<string[]> {
  const res = await fetch(ASSETS_PAGE_URL);
  if (!res.ok) fail(`拉取 release 资产列表失败 (${res.status}): ${ASSETS_PAGE_URL}`);
  const html = await res.text();
  const pattern =
    /ffmpeg-n(\d+(?:\.\d+)*)-latest-(?:win64|winarm64|linux64|linuxarm64)-gpl-\1\.(?:zip|tar\.xz)/g;
  const assets = new Set<string>();
  for (const match of html.matchAll(pattern)) assets.add(match[0]);
  if (assets.size === 0) fail(`未从 ${ASSETS_PAGE_URL} 解析到稳定版 GPL/static 资产`);
  return [...assets];
}

function latestVersion(assets: string[]): string {
  let best = '';
  for (const asset of assets) {
    const match = asset.match(/^ffmpeg-n(\d+(?:\.\d+)*)-latest-/);
    if (!match) continue;
    if (!best || compareVersions(match[1], best) > 0) best = match[1];
  }
  if (!best) fail('未能从资产名中提取版本号');
  return best;
}

function assetName(target: Target, version: string): string {
  const ext = target.archiveType === 'zip' ? 'zip' : 'tar.xz';
  return `ffmpeg-n${version}-latest-${target.platformToken}-gpl-${version}.${ext}`;
}

async function run(cmd: string[], cwd?: string): Promise<void> {
  const proc = Bun.spawn(cmd, { cwd, stdout: 'inherit', stderr: 'inherit' });
  const code = await proc.exited;
  if (code !== 0) fail(`命令退出码 ${code}: ${cmd.join(' ')}`);
}

async function loadChecksums(): Promise<Map<string, string>> {
  const url = `${BASE_URL}/checksums.sha256`;
  const res = await fetch(url);
  if (!res.ok) fail(`拉取校验文件失败 (${res.status}): ${url}`);
  const text = await res.text();
  const map = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^([0-9a-fA-F]{64})\s+\*?(.+?)\s*$/);
    if (match) map.set(match[2], match[1].toLowerCase());
  }
  return map;
}

async function sha256(file: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of Bun.file(file).stream()) hash.update(chunk);
  return hash.digest('hex');
}

async function download(url: string, dest: string): Promise<void> {
  console.log(`  下载 ${url}`);
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok) fail(`下载失败 (${res.status}): ${url}`);
  await Bun.write(dest, await res.arrayBuffer());
}

async function extract(archive: string, type: ArchiveType, dest: string): Promise<void> {
  await mkdir(dest, { recursive: true });
  if (type === 'zip') {
    if (process.platform === 'win32') {
      await run([
        'powershell', '-NoProfile', '-Command',
        `Expand-Archive -LiteralPath "${archive}" -DestinationPath "${dest}" -Force`,
      ]);
    } else {
      await run(['unzip', '-q', '-o', archive, '-d', dest]);
    }
  } else {
    await run(['tar', '-xJf', archive, '-C', dest]);
  }
}

async function findBinary(root: string, name: string): Promise<string> {
  const glob = new Bun.Glob(`**/${name}`);
  for await (const match of glob.scan(root)) return path.join(root, match);
  return fail(`在 ${root} 中找不到 ${name}`);
}

async function processTarget(
  target: Target,
  version: string,
  available: Set<string>,
  checksums: Map<string, string>,
): Promise<void> {
  console.log(`\n[${target.id}] ${target.packageName}`);
  const asset = assetName(target, version);
  if (!available.has(asset)) fail(`${target.id} 缺少 ${version} 对应的稳定版资产 ${asset}`);

  const expected = checksums.get(asset);
  if (!expected) fail(`checksums.sha256 中缺少 ${asset}`);

  const work = path.join(CACHE_DIR, target.id);
  await rm(work, { recursive: true, force: true });
  await mkdir(work, { recursive: true });

  const archive = path.join(work, asset);
  const extractDir = path.join(work, 'extracted');
  const url = `${BASE_URL}/${asset}`;

  await download(url, archive);
  const actual = await sha256(archive);
  if (actual !== expected) fail(`SHA256 不匹配: 期望 ${expected}, 实际 ${actual}`);
  console.log('  SHA256 校验通过');

  await extract(archive, target.archiveType, extractDir);

  const pkgDirName = target.packageName.split('/')[1];
  const pkgDir = path.join(PACKAGES_DIR, pkgDirName);
  const binDir = path.join(pkgDir, 'bin');
  await mkdir(binDir, { recursive: true });
  for (const name of target.binaries) {
    const src = await findBinary(extractDir, name);
    const dest = path.join(binDir, name);
    await copyFile(src, dest);
    if (target.platform !== 'win32') await chmod(dest, 0o755);
    console.log(`  -> ${path.relative(PROJECT_ROOT, dest)}`);
  }

  await writeFile(
    path.join(pkgDir, 'sources.json'),
    JSON.stringify(
      {
        ffmpegVersion: version,
        channel: 'FFmpeg-Builds GPL static',
        release: RELEASE,
        source: url,
        sha256: expected,
        fetchedAt: new Date().toISOString(),
      },
      null,
      2,
    ) + '\n',
  );

  await rm(work, { recursive: true, force: true });
}

async function main(): Promise<void> {
  const requested = process.argv.slice(2);
  const unknown = requested.filter((id) => !TARGETS.some((t) => t.id === id));
  if (unknown.length) fail(`未知 target: ${unknown.join(', ')}`);

  const selected = requested.length
    ? TARGETS.filter((t) => requested.includes(t.id))
    : TARGETS;
  if (!selected.length) fail('没有可处理的 target');

  const assets = await fetchStableAssets();
  const version = latestVersion(assets);
  const available = new Set(assets);
  console.log(`FFmpeg ${version} | FFmpeg-Builds ${RELEASE} | ${selected.length} 个平台`);

  const checksums = await loadChecksums();
  console.log(`checksums.sha256 已加载: ${checksums.size} 条`);
  for (const target of selected) await processTarget(target, version, available, checksums);
  console.log('\n完成。');
}

await main();
