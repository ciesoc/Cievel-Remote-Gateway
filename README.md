<div align="center">

<img src="build/icon.png" width="112" height="112" alt="Cievel Remote Gateway Logo" />

# Cievel Remote Gateway

**基于 Electron + Material Design 3（OKLCH Dynamic Color）的多供应商内网穿透与网关管理器**

![Version](https://img.shields.io/badge/version-2.1.0-0061A4?style=flat-square)
![License](https://img.shields.io/badge/license-MIT-146C2E?style=flat-square)
![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20Linux-535F70?style=flat-square)
![UI](https://img.shields.io/badge/UI-Material%20Design%203-6750A4?style=flat-square)

</div>

---

## ✨ 核心特性

- **Material Design 3 动态主题**：内置零依赖 OKLCH 色彩生成引擎，支持 **浅色 / 深色 / 跟随系统** 三态切换、8 组精选种子色与任意自定义色值，离线可用，无 CDN 依赖。
- **自定义无边框桌面窗口**：覆写 Windows / Linux 原生标题栏（支持拖拽、双击最大化、最小化/还原/关闭），配色随主题实时联动。
- **完整的桌面系统集成**：系统托盘、关闭窗口最小化到托盘、开机自动启动（Windows 启动项 / Linux XDG `.desktop`）、开机静默最小化、单实例锁、异常退出系统通知、启动自动恢复隧道组。
- **隧道组（Tunnel Groups）编排**：支持创建/编辑/着色/折叠/删除隧道组，按组一键启动或停止整组隧道，并可标记随应用启动自动拉起。
- **双模式创建隧道**：
  - **供应商模式**：仅展示已添加的供应商，动态过滤为该供应商自身支持的选项。
  - **配置文件模式**：直接选择配置类型（`FRP (frpc)` / `ngrok` / `Cloudflare (cloudflared)` / `自定义命令`），填写服务器地址、端口、Token、本地服务等信息后**实时生成可编辑的配置预览**，也支持直接导入本地配置文件。
- **多实例供应商中心**：
  - **UPnP（内置默认）**：应用内直接打开完整 UPnP 控制面板（多网卡 SSDP 发现、WAN IPv4 / CGNAT / 双层 NAT 诊断、手动描述 URL、路由器映射表查看/纳管/删除），全部 UPnP 转发策略（网卡、租期、续租、ASCII 描述等）统一收归在 UPnP 编辑弹窗内。
  - **SakuraFRP / Cloudflare Tunnel**：默认不创建空卡片，按需通过「+ 添加供应商」填写名称、备注与类型，支持添加多个独立实例；自动检测本机 `frpc` / `cloudflared` 并支持手动替换文件或目录；点击卡片「控制面板」直接打开对应网页后台。
- **交互式动画网络拓扑图**：实时展示 **公网入口 → 供应商/引擎 → 隧道组 → 隧道与本地目标** 四层链路，带数据包流动动画、按组筛选、缩放重置、悬停链路高亮与点击节点快捷操作面板。
- **实用诊断与备份**：本地 TCP 端口监听探测、一键复制 Windows 防火墙放行命令（`netsh` / PowerShell）、实时 SSE 运行日志、全量配置 JSON 导入导出（**默认脱敏去除 Token**，可按需勾选包含密钥）。

## 🧭 供应商与协议支持

| 方式 | 默认状态 | 支持模式 / 协议 | 控制面板 |
| :--- | :--- | :--- | :--- |
| **UPnP (IGD v1/v2)** | 内置默认（不可删，可编辑策略） | `TCP` / `UDP` / `TCP+UDP` | 软件内原生控制面板 |
| **SakuraFRP** | 按需添加，支持多实例 | `TCP` / `UDP` / `HTTP` / `HTTPS`（`frpc` + API v4） | 浏览器打开网页后台 |
| **Cloudflare Tunnel** | 按需添加，支持多实例 | Quick Tunnel（`*.trycloudflare.com`）/ Zero Trust Token | 浏览器打开网页后台 |
| **配置文件模式** | 内置 | `FRP (frpc)` / `ngrok` / `Cloudflare (cloudflared)` / `自定义命令` | 实时预览与进程输出日志 |

## 📦 下载与安装

前往 GitHub **Releases** 页面下载对应平台安装包：

- **Windows (x64)**：`Cievel-Remote-Gateway-Setup-<version>-x64.exe`（NSIS 中文安装向导，支持自定义路径与快捷方式）
- **Linux (x64)**：`Cievel-Remote-Gateway-<version>-x64.deb` / `.AppImage`

> 打包版的数据目录默认位于系统 `userData` 下，与程序安装目录分离，升级或卸载时不会误删配置。

## 🛠️ 本地开发与构建

环境要求：**Node.js >= 20**

```bash
# 1. 安装依赖
npm install

# 2. 启动桌面应用（开发模式，数据保存在 ./data）
npm start

# 3. 仅启动本地 Web 服务（http://127.0.0.1:18760）
npm run start:web

# 4. 启动内置模拟 UPnP IGD 路由器（无物理路由器调试用）
npm run mock

# 5. 运行自动化集成测试
npm test

# 6. 打包 Windows NSIS 安装器
npm run dist:win

# 7. 打包 Linux deb 与 AppImage（在 Linux 环境运行）
npm run dist:linux
```

如果本地构建时拉取 Electron 较慢，可临时设置镜像环境变量：

```powershell
$env:ELECTRON_MIRROR='https://npmmirror.com/mirrors/electron/'
$env:ELECTRON_BUILDER_BINARIES_MIRROR='https://npmmirror.com/mirrors/electron-builder-binaries/'
```

## 🤖 GitHub Actions 自动构建

推送到 `main` / `master` 或创建 `v*` 标签（如 `v2.1.0`）时，[.github/workflows/build.yml](.github/workflows/build.yml) 会自动执行：

1. 在 `ubuntu-latest` 运行语法检查与 `npm test`；
2. 在 `windows-latest` 构建 Windows NSIS 安装器；
3. 在 `ubuntu-latest` 构建 `.deb` 与 `.AppImage`；
4. 命中 `v*` 标签时自动创建 GitHub Release 并上传全部安装包。

## 🗂️ 目录结构

```text
Cievel-Remote-Gateway/
├── .github/workflows/build.yml  # 跨平台测试、打包与 Release 工作流
├── build/                       # 应用图标（icon.png / tray.png / icon.ico）
├── electron/                    # Electron 主进程、无边框窗口、托盘与 preload 桥接
├── lib/                         # 核心引擎（UPnP、供应商、子进程托管、探测、存储与 API）
├── public/                      # Material Design 3 前端（OKLCH 主题、拓扑图与离线图标）
├── test/                        # 模拟 UPnP 网关与集成测试
├── server.js                    # 本地 HTTP / REST / SSE 服务入口
├── package.json                 # 依赖与 electron-builder 打包配置
├── LICENSE                      # MIT License
└── README.md
```

## ❓ 常见问题

1. **UPnP 扫描不到路由器怎么办？**
   - 确认路由器后台已开启 UPnP / IGD；
   - 若本机有多个虚拟网卡（VPN / WSL / 虚拟机），请在「供应商 → UPnP → 编辑」中指定物理网卡后重新扫描；
   - 也可在「UPnP 控制面板」手动输入路由器描述文件 URL。
2. **显示「CGNAT」或「双层 NAT」？**
   - `100.64.0.0/10` 表示运营商大内网（CGNAT）；`192.168.x.x` / `10.x.x.x` / `172.16.x.x` 表示双层 NAT。此类环境推荐改用 SakuraFRP、Cloudflare Tunnel 或 IPv6。
3. **填 `127.0.0.1` 报错 `718`？**
   - UPnP 的「内网目标 IP」必须是你的**局域网 IP**（如 `192.168.x.x`），不能填 `127.0.0.1`（部分路由器固件会将其视为自身并误报 `718`）。
4. **UPnP 已运行但提示「未监听」？**
   - 检查目标服务是否只监听了 `127.0.0.1`，改为监听 `0.0.0.0` 并按规则详情页提示放行防火墙入站端口。
5. **会支持 Android 吗？**
   - 本仓库基于 Electron，仅面向桌面端（Windows / Linux）。如需移动端建议单独构建轻量伴侣端。

## 🔒 安全与隐私

- 本地 HTTP API 默认仅绑定 `127.0.0.1`，并校验 `Host` / `Origin` 防止跨站访问。
- 导出配置 JSON 时默认**剥离所有敏感 Token / 密钥**。
- [.gitignore](.gitignore) 已默认排除 `data/*.json`、`data/configs/*`、`node_modules/` 与 `dist/`，避免误提交本地配置或凭证。

## 📄 开源协议

基于 [MIT License](LICENSE) 开源。
