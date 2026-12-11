'use strict';

const { spawn } = require('node:child_process');
const path = require('node:path');

const PLATFORM_PACKAGES = {
  'win32-x64': '@mkpkg/ffmpeg-win32-x64',
  'win32-arm64': '@mkpkg/ffmpeg-win32-arm64',
  'linux-x64': '@mkpkg/ffmpeg-linux-x64',
  'linux-arm64': '@mkpkg/ffmpeg-linux-arm64',
  'darwin-x64': '@mkpkg/ffmpeg-darwin-x64',
  'darwin-arm64': '@mkpkg/ffmpeg-darwin-arm64',
};

function run(tool) {
  const key = `${process.platform}-${process.arch}`;
  const pkg = PLATFORM_PACKAGES[key];
  if (!pkg) {
    console.error(`[@mkpkg/ffmpeg] unsupported platform: ${key}`);
    process.exit(1);
  }

  let binary;
  try {
    const pkgJson = require.resolve(`${pkg}/package.json`);
    const ext = process.platform === 'win32' ? '.exe' : '';
    binary = path.join(path.dirname(pkgJson), 'bin', `${tool}${ext}`);
  } catch (error) {
    console.error(`[@mkpkg/ffmpeg] platform package ${pkg} is missing; reinstall with optional dependencies enabled.`);
    process.exit(1);
  }

  const child = spawn(binary, process.argv.slice(2), { stdio: 'inherit' });
  child.on('error', (error) => {
    console.error(`[@mkpkg/ffmpeg] failed to start ${tool}: ${error.message}`);
    process.exit(1);
  });
  child.on('exit', (code, signal) => {
    if (signal) process.kill(process.pid, signal);
    else process.exit(code ?? 0);
  });
}

module.exports = { run };
