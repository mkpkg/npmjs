# @mkpkg/ffmpeg

FFmpeg 9.1 的 npm 分发包。安装主包时会自动安装与当前平台匹配的二进制包，全局安装后直接提供 `ffmpeg` 和 `ffprobe` 命令。

## 安装

全局安装：

```bash
npm i -g @mkpkg/ffmpeg
```

作为项目依赖安装：

```bash
npm i @mkpkg/ffmpeg
```

安装主包时，npm 会通过 `optionalDependencies` 自动拉取匹配当前 `os`/`cpu` 的平台包，其余平台包会被跳过。

## 使用

```bash
ffmpeg -version
ffprobe -version

# 转码示例
ffmpeg -i input.mp4 -c:v libx264 output.mkv
```

命令参数与官方 FFmpeg 完全一致，主包只负责将参数转发给当前平台的原生二进制。

## 支持的平台

| 平台 | 架构 | 包名 |
|---|---|---|
| Windows | x64 | `@mkpkg/ffmpeg-win32-x64` |
| Windows | arm64 | `@mkpkg/ffmpeg-win32-arm64` |
| Linux | x64 | `@mkpkg/ffmpeg-linux-x64` |
| Linux | arm64 | `@mkpkg/ffmpeg-linux-arm64` |
| macOS | x64 (Intel) | `@mkpkg/ffmpeg-darwin-x64` |
| macOS | arm64 (Apple Silicon) | `@mkpkg/ffmpeg-darwin-arm64` |

如果只需要某一个平台的二进制，也可以直接安装对应平台包：

```bash
npm i -g @mkpkg/ffmpeg-win32-x64
```

## 工作原理

- 每个平台包内含 `ffmpeg` / `ffprobe` 原生二进制，并通过 `os` / `cpu` 字段约束安装平台。
- 主包 `@mkpkg/ffmpeg` 不携带二进制，仅在 `bin` 中提供一层 shim。
- 运行时 shim 根据 `process.platform` + `process.arch` 找到对应平台包，spawn 其中的原生二进制，并转发参数、标准输入输出、退出码与信号。

## 版本

包版本与 FFmpeg 上游版本对齐，例如 `9.1.0` 对应 FFmpeg `9.1`。

二进制来源：

- Windows / Linux：[FFmpeg-Builds](https://github.com/FFmpeg-Builds/FFmpeg-Builds) GPL/static 构建
- macOS：[Martin Riedl's FFmpeg Build Server](https://ffmpeg.martin-riedl.de/) release 构建

每个二进制在生成时都经过源站 SHA256 校验。

## 许可

本包采用 GPL-3.0-or-later。内置的 FFmpeg 二进制为 GPL 构建，使用时请遵守 FFmpeg 与相关编解码库的许可证要求。
