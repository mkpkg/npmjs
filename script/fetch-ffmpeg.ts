/**
 * 拉取预编译 ffmpeg 二进制，按平台分发到 packages/<pkg>/bin。
 *
 * 用法：
 *   bun script/fetch-ffmpeg.ts                 # 处理全部平台
 *   bun script/fetch-ffmpeg.ts win32-x64       # 只处理指定平台
 *
 * 数据源：
 *   - win32/linux：FFmpeg-Builds GitHub release（GPL/static），版本号从资产名解析
 *   - darwin：Martin Riedl release 构建，版本号从下载路径解析
 * 版本：每次运行都解析最新稳定版本号（如 9.1），不使用固定常量或 latest 占位。
 * 校验：每个下载文件都用源站提供的 SHA256 校验。
 */
import { chmod, copyFile, mkdir, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';

type ArchiveType = 'zip' | 'tar.xz';
type Platform = 'win32' | 'linux' | 'darwin';
type Arch = 'x64' | 'arm64';
type Source = 'ffmpeg-builds' | 'martin-riedl';
type PlatformToken = 'win64' | 'winarm64' | 'linux64' | 'linuxarm64' | 'amd64' | 'arm64';

interface Target {
  id: string;
  platform: Platform;
  arch: Arch;
  packageName: string;
  source: Source;
  platformToken: PlatformToken;
  archiveType: ArchiveType;
  binaries: string[];
}

interface ResolvedItem {
  name: string;
  url: string;
  sha256: string;
  archiveName: string;
  archiveType: ArchiveType;
}

interface ResolvedTarget {
  target: Target;
  version: string;
  channel: string;
  items: ResolvedItem[];
}

const RELEASE = 'latest';
const REPO = 'FFmpeg-Builds/FFmpeg-Builds';
const ASSETS_PAGE_URL = `https://github.com/${REPO}/releases/expanded_assets/${RELEASE}`;
const BUILDS_BASE_URL = `https://github.com/${REPO}/releases/download/${RELEASE}`;
const MARTIN_BASE = 'https://ffmpeg.martin-riedl.de';
const MARTIN_PAGE = `${MARTIN_BASE}/`;
const PROJECT_ROOT = path.resolve(import.meta.dir, '..');
const PACKAGES_DIR = path.join(PROJECT_ROOT, 'packages');
const CACHE_DIR = path.join(PROJECT_ROOT, '.cache', 'ffmpeg');

const TARGETS: Target[] = [
  {
    id: 'win32-x64', platform: 'win32', arch: 'x64',
    packageName: '@mkpkg/ffmpeg-win32-x64', source: 'ffmpeg-builds',
    platformToken: 'win64', archiveType: 'zip',
    binaries: ['ffmpeg.exe', 'ffprobe.exe'],
  },
  {
    id: 'win32-arm64', platform: 'win32', arch: 'arm64',
    packageName: '@mkpkg/ffmpeg-win32-arm64', source: 'ffmpeg-builds',
    platformToken: 'winarm64', archiveType: 'zip',
    binaries: ['ffmpeg.exe', 'ffprobe.exe'],
  },
  {
    id: 'linux-x64', platform: 'linux', arch: 'x64',
    packageName: '@mkpkg/ffmpeg-linux-x64', source: 'ffmpeg-builds',
    platformToken: 'linux64', archiveType: 'tar.xz',
    binaries: ['ffmpeg', 'ffprobe'],
  },
  {
    id: 'linux-arm64', platform: 'linux', arch: 'arm64',
    packageName: '@mkpkg/ffmpeg-linux-arm64', source: 'ffmpeg-builds',
    platformToken: 'linuxarm64', archiveType: 'tar.xz',
    binaries: ['ffmpeg', 'ffprobe'],
  },
  {
    id: 'darwin-x64', platform: 'darwin', arch: 'x64',
    packageName: '@mkpkg/ffmpeg-darwin-x64', source: 'martin-riedl',
    platformToken: 'amd64', archiveType: 'zip',
    binaries: ['ffmpeg', 'ffprobe'],
  },
  {
    id: 'darwin-arm64', platform: 'darwin', arch: 'arm64',
    packageName: '@mkpkg/ffmpeg-darwin-arm64', source: 'martin-riedl',
    platformToken: 'arm64', archiveType: 'zip',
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

async function fetchText(url: string): Promise<string> {
  const res = await fetch(url);
  if (!res.ok) fail(`拉取失败 (${res.status}): ${url}`);
  return res.text();
}

// ---- FFmpeg-Builds（win32 / linux）----

async function fetchStableAssets(): Promise<string[]> {
  const html = await fetchText(ASSETS_PAGE_URL);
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

function buildsAssetName(target: Target, version: string): string {
  const ext = target.archiveType === 'zip' ? 'zip' : 'tar.xz';
  return `ffmpeg-n${version}-latest-${target.platformToken}-gpl-${version}.${ext}`;
}

async function loadBuildsChecksums(): Promise<Map<string, string>> {
  const text = await fetchText(`${BUILDS_BASE_URL}/checksums.sha256`);
  const map = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^([0-9a-fA-F]{64})\s+\*?(.+?)\s*$/);
    if (match) map.set(match[2], match[1].toLowerCase());
  }
  return map;
}

async function resolveBuilds(targets: Target[]): Promise<ResolvedTarget[]> {
  const assets = await fetchStableAssets();
  const version = latestVersion(assets);
  const available = new Set(assets);
  const checksums = await loadBuildsChecksums();
  console.log(`FFmpeg-Builds: 版本 ${version}, checksums ${checksums.size} 条`);

  return targets.map((target) => {
    const asset = buildsAssetName(target, version);
    if (!available.has(asset)) fail(`${target.id} 缺少 ${version} 对应的资产 ${asset}`);
    const expected = checksums.get(asset);
    if (!expected) fail(`checksums.sha256 中缺少 ${asset}`);
    const url = `${BUILDS_BASE_URL}/${asset}`;
    return {
      target,
      version,
      channel: 'FFmpeg-Builds GPL static',
      items: target.binaries.map((name) => ({
        name, url, sha256: expected, archiveName: asset, archiveType: target.archiveType,
      })),
    };
  });
}

// ---- Martin Riedl（darwin）----

interface MartinEntry {
  arch: 'amd64' | 'arm64';
  version: string;
  binary: string;
  kind: 'zip' | 'sha';
  path: string;
}

async function fetchMartinEntries(): Promise<MartinEntry[]> {
  const html = await fetchText(MARTIN_PAGE);
  const pattern =
    /href="(\/download\/macos\/(amd64|arm64)\/(\d+)_([0-9]+\.[0-9.]+)\/((?:ffmpeg|ffprobe)\.zip(?:\.sha256)?))"/g;
  const entries: MartinEntry[] = [];
  for (const match of html.matchAll(pattern)) {
    const binary = match[5].startsWith('ffmpeg') ? 'ffmpeg' : 'ffprobe';
    entries.push({
      arch: match[2] as 'amd64' | 'arm64',
      version: match[4],
      binary,
      kind: match[5].endsWith('.sha256') ? 'sha' : 'zip',
      path: match[1],
    });
  }
  if (entries.length === 0) fail(`未从 ${MARTIN_PAGE} 解析到 macOS release 构建`);
  return entries;
}

function parseSha256(text: string, source: string): string {
  const match = text.match(/^([0-9a-fA-F]{64})\s/);
  if (!match) fail(`无法从校验文件解析 SHA256: ${source}`);
  return match[1].toLowerCase();
}

async function resolveMartin(targets: Target[]): Promise<ResolvedTarget[]> {
  const entries = await fetchMartinEntries();
  const results: ResolvedTarget[] = [];

  for (const target of targets) {
    const arch = target.platformToken as 'amd64' | 'arm64';
    const archEntries = entries.filter((e) => e.arch === arch);
    let version = '';
    for (const entry of archEntries) {
      if (compareVersions(entry.version, version) > 0) version = entry.version;
    }
    if (!version) fail(`${target.id} 未找到 ${arch} 的 release 构建`);

    const group = archEntries.filter((e) => e.version === version);
    const items: ResolvedItem[] = [];
    for (const binary of target.binaries) {
      const zip = group.find((e) => e.binary === binary && e.kind === 'zip');
      const sha = group.find((e) => e.binary === binary && e.kind === 'sha');
      if (!zip || !sha) fail(`${target.id} 缺少 ${binary} ${version} 的 zip 或 sha256`);
      const expected = parseSha256(await fetchText(`${MARTIN_BASE}${sha.path}`), sha.path);
      items.push({
        name: binary,
        url: `${MARTIN_BASE}${zip.path}`,
        sha256: expected,
        archiveName: path.basename(zip.path),
        archiveType: 'zip',
      });
    }
    results.push({ target, version, channel: 'Martin Riedl release', items });
    console.log(`Martin Riedl ${arch}: 版本 ${version}`);
  }
  return results;
}

// ---- 通用下载 / 校验 / 分发 ----

async function run(cmd: string[], cwd?: string): Promise<void> {
  const proc = Bun.spawn(cmd, { cwd, stdout: 'inherit', stderr: 'inherit' });
  const code = await proc.exited;
  if (code !== 0) fail(`命令退出码 ${code}: ${cmd.join(' ')}`);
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
  const direct = path.join(root, name);
  if (await Bun.file(direct).exists()) return direct;
  const glob = new Bun.Glob(`**/${name}`);
  for await (const match of glob.scan(root)) return path.join(root, match);
  return fail(`在 ${root} 中找不到 ${name}`);
}

async function processResolved(resolved: ResolvedTarget): Promise<void> {
  const { target, version, channel, items } = resolved;
  console.log(`\n[${target.id}] ${target.packageName}`);

  const work = path.join(CACHE_DIR, target.id);
  await rm(work, { recursive: true, force: true });
  await mkdir(work, { recursive: true });

  const extractDirs = new Map<string, string>();
  for (const item of items) {
    if (extractDirs.has(item.archiveName)) continue;
    const archive = path.join(work, item.archiveName);
    await download(item.url, archive);
    const actual = await sha256(archive);
    if (actual !== item.sha256) {
      fail(`${item.archiveName} SHA256 不匹配: 期望 ${item.sha256}, 实际 ${actual}`);
    }
    console.log(`  SHA256 校验通过: ${item.archiveName}`);
    const extractDir = path.join(work, `${item.archiveName}.d`);
    await extract(archive, item.archiveType, extractDir);
    extractDirs.set(item.archiveName, extractDir);
  }

  const pkgDirName = target.packageName.split('/')[1];
  const pkgDir = path.join(PACKAGES_DIR, pkgDirName);
  const binDir = path.join(pkgDir, 'bin');
  await mkdir(binDir, { recursive: true });
  for (const item of items) {
    const src = await findBinary(extractDirs.get(item.archiveName)!, item.name);
    const dest = path.join(binDir, item.name);
    await copyFile(src, dest);
    if (target.platform !== 'win32') await chmod(dest, 0o755);
    console.log(`  -> ${path.relative(PROJECT_ROOT, dest)}`);
  }

  await writeFile(
    path.join(pkgDir, 'sources.json'),
    JSON.stringify(
      {
        ffmpegVersion: version,
        channel,
        downloads: items.map((i) => ({ name: i.name, url: i.url, sha256: i.sha256 })),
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

  const buildTargets = selected.filter((t) => t.source === 'ffmpeg-builds');
  const martinTargets = selected.filter((t) => t.source === 'martin-riedl');
  const resolved: ResolvedTarget[] = [];
  if (buildTargets.length) resolved.push(...await resolveBuilds(buildTargets));
  if (martinTargets.length) resolved.push(...await resolveMartin(martinTargets));

  console.log(`\n共 ${resolved.length} 个平台待处理`);
  for (const item of resolved) await processResolved(item);
  console.log('\n完成。');
}

await main();
