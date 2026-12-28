<div align="center">

<img src="build/icon.png" width="112" height="112" alt="Cievel Remote Gateway Logo" />

# Cievel Remote Gateway

**基于 Electron + Material Design 3（OKLCH Dynamic Color）的多供应商内网穿透与网关管理器**

![Version](https://img.shields.io/badge/version-2.3.0-0061A4?style=flat-square)
![License](https://img.shields.io/badge/license-MIT-146C2E?style=flat-square)
![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20Linux-535F70?style=flat-square)
![UI](https://img.shields.io/badge/UI-Material%20Design%203-6750A4?style=flat-square)

</div>

---

## ✨ 核心特性

- **Material Design 3 动态主题**：内置零依赖 OKLCH 色彩生成引擎，支持 **浅色 / 深色 / 跟随系统** 三态切换、8 组精选种子色与任意自定义色值，离线可用，无 CDN 依赖。
- **多语言国际化（i18n）**：支持 **跟随系统 / 简体中文 / 繁體中文 / English / 日本語 / 한국어** 实时切换，覆盖前端界面、桌面托盘、系统通知以及后端日志与报错提示。
- **自定义无边框桌面窗口**：覆写 Windows / Linux 原生标题栏（支持拖拽、双击最大化、最小化/还原/关闭），配色随主题实时联动。
- **完整的桌面系统集成**：系统托盘、关闭窗口最小化到托盘、开机自动启动（Windows 启动项 / Linux XDG `.desktop`）、开机静默最小化、单实例锁、异常退出系统通知、启动自动恢复隧道组。
- **隧道组（Tunnel Groups）编排**：支持创建/编辑/着色/折叠/删除隧道组，按组一键启动或停止整组隧道，并可标记随应用启动自动拉起。
- **双模式创建隧道**：
  - **供应商模式**：仅展示已添加的供应商，动态过滤为该供应商自身支持的选项。
  - **配置文件模式**：直接选择配置类型（`FRP (frpc)` / `ngrok` / `Cloudflare (cloudflared)` / `自定义命令`），填写服务器地址、端口、Token、本地服务等信息后**实时生成可编辑的配置预览**，也支持直接导入本地配置文件。
- **多实例供应商中心**：
  - **UPnP（内置默认）**：应用内直接打开完整 UPnP 控制面板（多网卡 SSDP 发现、WAN IPv4 / CGNAT / 双层 NAT 诊断、手动描述 URL、路由器映射表查看/纳管/删除），全部 UPnP 转发策略（网卡、租期、续租、ASCII 描述等）统一收归在 UPnP 编辑弹窗内。
  - **[Cievel 公网中转](#relay)** 支持 NAT1–NAT4、运营商内网和多层路由。网关主动连到自建服务器，访客直接使用公网地址和端口，无需安装客户端。
  - **SakuraFRP / Cloudflare Tunnel**：默认不创建空卡片，按需通过「+ 添加供应商」填写名称、备注与类型，支持添加多个独立实例；自动检测本机 `frpc` / `cloudflared` 并支持手动替换文件或目录；点击卡片「控制面板」直接打开对应网页后台。
- **交互式动画网络拓扑图**：实时展示 **公网入口 → 供应商/引擎 → 隧道组 → 隧道与本地目标** 四层链路，带数据包流动动画、按组筛选、缩放重置、悬停链路高亮与点击节点快捷操作面板。
- **实用诊断与备份**：本地 TCP 端口监听探测、一键复制 Windows 防火墙放行命令（`netsh` / PowerShell）、实时 SSE 运行日志、全量配置 JSON 导入导出（**默认脱敏去除 Token**，可按需勾选包含密钥）。

## 🧭 供应商与协议支持

| 方式 | 默认状态 | 支持模式 / 协议 | 控制面板 |
| :--- | :--- | :--- | :--- |
| **UPnP (IGD v1/v2)** | 内置默认（不可删，可编辑策略） | `TCP` / `UDP` / `TCP+UDP` | 软件内原生控制面板 |
| **Cievel 公网中转** | 按需添加，需自建公网服务器 | `TCP` / `UDP` / `TCP+UDP` | 软件内配置与检测 |
| **SakuraFRP** | 按需添加，支持多实例 | `TCP` / `UDP` / `HTTP` / `HTTPS`（`frpc` + API v4） | 浏览器打开网页后台 |
| **Cloudflare Tunnel** | 按需添加，支持多实例 | Quick Tunnel（`*.trycloudflare.com`）/ Zero Trust Token | 浏览器打开网页后台 |
| **配置文件模式** | 内置 | `FRP (frpc)` / `ngrok` / `Cloudflare (cloudflared)` / `自定义命令` | 实时预览与进程输出日志 |

<a id="relay"></a>

## NAT1–NAT4 下开放公网端口

如果路由器已有公网 IPv4，先试 UPnP。如果没有网关、WAN 地址是私网或 CGNAT 地址，或者路由器已写入映射但外网仍连不上，可以用公网中转。移动、电信等运营商的不同线路情况有差异，仅凭运营商名称或 WAN 地址无法判断是否为 NAT4。

中转模式对 NAT1–NAT4 使用同一条路径。家里的网关只需要能主动连接服务器的 TLS 控制端口。所有流量都经过这台服务器，不需要访客配合打洞。已有 UPnP 映射不会自动切换或发布。

```text
访客 → relay.example.com:25565 (TCP / UDP) → 公网中转服务器
                                                  ↕ HTTP/2 over TLS
                                          Cievel 网关 → 127.0.0.1:25565
```

### 1. 在有公网 IPv4 的服务器上启动中转

安装 Node.js 20 或更高版本，使用本仓库源码中的 `package.json`、`relay.js` 和 `lib/relay-protocol.js`，保持目录结构。服务端只用 Node 内置模块，无需安装 Electron。以下是 Linux 示例，假设域名已直接解析到这台服务器，证书覆盖该域名。

```bash
# 首次部署生成一次，妥善保存，重启时复用同一密钥
openssl rand -hex 32

# 在 Bash 中粘贴刚才生成的密钥，输入不会回显
read -rsp 'Relay token: ' CIEVEL_RELAY_TOKEN
export CIEVEL_RELAY_TOKEN
export CIEVEL_RELAY_KEY=/etc/cievel/privkey.pem
export CIEVEL_RELAY_CERT=/etc/cievel/fullchain.pem
export CIEVEL_RELAY_PORT=8443
export CIEVEL_RELAY_PORTS=25565,19132
node relay.js
```

- 在云安全组和服务器防火墙放行控制端口（示例为 TCP 8443），并按需要放行服务端口（如 TCP 和 UDP 25565）。不要把控制端口加入服务端口列表。网关与服务器之间需要直通 HTTP/2 的长连接。
- `CIEVEL_RELAY_PORTS` 是允许申请的端口号列表。持有密钥的网关可以申请列表内任一端口的 TCP 和 UDP，请只列出需要的端口。中转进程应以普通用户运行。私钥只保存在服务器上。
- 没有域名时，可以使用带 IP 地址的自签名证书。以下命令中的示例 IP 需换成服务器的真实公网 IPv4。将上面的证书和私钥路径改为生成的文件路径，启动中转。

```bash
openssl req -x509 -newkey rsa:2048 -nodes -days 365 \
  -subj "/CN=203.0.113.10" -addext "subjectAltName=IP:203.0.113.10" \
  -keyout privkey.pem -out cert.pem
```

### 2. 在家里的网关创建隧道

1. 进入「供应商 → 添加供应商」，选择「Cievel 公网中转（NAT1–4）」。填写服务器域名或 IPv4、控制端口和中转密钥。公共 CA 签发的证书可留空，自签名时通过可信渠道复制完整的 `cert.pem` 内容。保存后点「检测」，确认 TLS 和密钥验证通过。
2. 在供应商卡片点「新建隧道」。例如选择 TCP+UDP，公网端口填 `25565`，目标填 `127.0.0.1` 和 `25565`。如果服务在另一台局域网设备上，填那台设备的 IPv4 和服务端口。
3. 启动后把 `relay.example.com:25565` 发给访客。用另一条网络上的实际客户端验证。TCP 服务可以先在外网 Windows 电脑运行 `Test-NetConnection relay.example.com -Port 25565`，然后用应用验证数据收发。UDP 必须用对应应用验证请求和响应。

「运行中」表示中转服务器已绑定请求的端口。防火墙、目标服务和运营商链路仍可能影响访问。TCP+UDP 需要两种协议都绑定成功，失败会释放已绑定的端口。断线后网关会自动重连，原有 TCP 连接需要重新建立。密钥错误或端口未获允许时，请修正配置后重新启动隧道。

**注意**　中转密钥只用于网关连接服务器。服务端口对外开放，目标应用需自行设置访问控制和加密。TLS 保护网关到中转服务器这一段。目标服务看到的是网关的源地址。UDP 数据通过 TCP 传输，丢包时可能增加延迟。每条隧道最多同时转发 256 条 TCP 连接和 256 个 UDP 来源，空闲 UDP 来源约 90 秒后回收。不要发布管理后台或无认证的服务。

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

# 5. 运行自动化集成测试（中转测试使用 OpenSSL 生成临时证书，Windows 可使用 Git 自带的 OpenSSL）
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

推送到 `main` / `master` 或创建 `v*` 标签（如 `v2.3.0`）时，[.github/workflows/build.yml](.github/workflows/build.yml) 会自动执行：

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
├── relay.js                     # 在公网服务器上单独运行的 TCP / UDP 中转服务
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
   - `100.64.0.0/10` 是运营商共享地址段，`192.168.0.0/16`、`10.0.0.0/8` 和 `172.16.0.0/12` 是私网地址段。需要对外开放 TCP 或 UDP 时可使用 [Cievel 公网中转](#relay) 或 SakuraFRP。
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
