# 照片桥 Photo Bridge

iPad 拍完照，几秒后出现在电脑屏幕的大画板上 —— 局域网直连，电脑端只留**最近 80 张**，**关掉看板就自动清干净**。

**手机 ⇄ 电脑 互传**：手机浏览器打开 `http://<电脑IP>:8788/t`，两个方向都能传照片、视频、PDF、压缩包，不用装 App（Android 也行）。

```
iPad（照片桥 App）  ──HTTP/局域网──▶  电脑接收服务（Node）  ──SSE + 图片流──▶  浏览器看板
  首次只搬最近 80 张                ✓ 落 C 盘缓存目录              ✓ no-store，不建浏览器缓存
  之后只搬新增的                    ✓ 最多 80 张，旧的连文件删      ✓ 页面全关 8 秒后整目录清空

手机浏览器 /t  ──拖拽或选择──▶  互传目录（电脑 ⇄ 手机，双向）
                                  ✓ 独立目录，7 天过期，看板关掉不影响
                                  ✓ 单文件最大 2 GB，流式落盘不进内存
```

- **iPad 端**：原生 SwiftUI App。首次只取最近 80 张，之后只取新增的，压成 JPEG 直接 POST 给电脑；不会把整个相册倒过来。
- **电脑端**：网页看板。照片写进 `%LOCALAPPDATA%\PhotoBridge\cache`，浏览器以 `no-store` 读取；最后一个看板页面关掉 8 秒后整个目录删除，进程退出也删，下次启动会先把上次残留清掉。

![电脑看板](docs/board.png)

---

## 1. 电脑端

需要 Node.js 18+（本机 22 已可用）。

```bat
cd ipad-photo-bridge
npm install          :: 只有 qrcode 一个依赖
start.cmd            :: 或 node server.js
```

启动后终端会打印地址、缓存目录和二维码：

```
电脑看板   http://localhost:8787/
iPad App   http://192.168.2.200:8787
手机互传   http://192.168.2.200:8787/t   （手机浏览器打开，双向传照片/文件）
缓存目录   C:\Users\你\AppData\Local\PhotoBridge\cache
最多保留   80 张（再新的进来，最旧的连同文件一起删掉）
看板全关   8 秒后自动清空整个缓存目录
互传目录   C:\Users\你\AppData\Local\PhotoBridge\transfer
互传保留   7 天 / 最多 500 个
```

- 看板空着时会显示这个二维码，iPad App 扫一次就记住了。
- 可调参数：`node server.js --port 9000 --max-items 120 --clear-delay 15000 --cache-dir D:\pb-cache`。
- 不想要任何残留：`--cache-dir` 指到一个你随手能删的目录，或直接用默认的 AppData 缓存目录。
- 第一次在 Windows 上跑，要在防火墙放行 8787（右键 `allow-firewall.cmd` → 以管理员身份运行）。

看板快捷键：`←/→` 翻页，`空格` 幻灯片，`G` 网格，`F` 全屏，滚轮缩放，双击复位。

这是同一份工程的升级：老版本只做「相册 → 电脑」，v1.1.0 加上了「电脑 → 手机」和自动收取。

## 2. iPad 端（App）

源码在 `app/`，XcodeGen 工程描述，不需要手改 pbxproj。

### 2.1 拿到 IPA（Windows 也能做）

GitHub 上有现成的 macOS 编译流水线（`.github/workflows/build-ipa.yml`），推上去就出**未签名 IPA**：

1. 在 GitHub 建一个仓库，把本目录推上去。
2. Actions 里等 `Build unsigned IPA` 跑完（约 3–6 分钟）。
3. 在这次运行的 **Artifacts** 里下载 `PhotoBridge-ipa` → 解压得到 `PhotoBridge.ipa`。

> 为什么不在 Windows 上直接编译：iOS 的 `.app` 必须是 arm64 + iOS SDK 的产物，只有 macOS 的 Xcode 能做。所以这里把编译丢给 Actions 的 macOS 机器（`macos-latest`），签名交给你机器上的 iLoader。
>
> 仓库已经建好并且编译过：<https://github.com/Aojiuchuan/photo-bridge> ，产物就在本目录的 `PhotoBridge.ipa`（未签名，v1.1.0，约 260 KB，arm64）。旧版本留了一份 `PhotoBridge-1.0.0.ipa` 方便回滚。

### 2.2 装到 iPad

1. iPad 插电脑，打开 **iLoader** → 登录 Apple ID → **导入 IPA** → 选 `PhotoBridge.ipa`。
2. iPad 上「设置 → 通用 → VPN 与设备管理」信任你的开发者证书。
3. 打开「照片桥」：允许**照片**、允许**本地网络**（这个不点就永远连不上电脑）、点「扫描二维码」扫电脑屏幕上那个码。
4. 免费 Apple ID 签的 App **7 天过期**，到期在 iLoader 里重新签一次即可，设置都不会丢。

### 2.3 接收文件与自动同步（App 内，v1.1.0）

App 里有两个页签：**发送照片**（原来的相册→电脑）和 **接收文件**（电脑→手机）。

- **打开 App / 切回前台就自动收**：`InboxStore` 会调 `/api/files?from=pc`，把没下过的文件下到 App 的「文件 → 照片桥 → 收到的文件」，图片顺手存进相册（开关可关）。
- **发文件到电脑**：接收页点「选择文件发送」，走系统文件选择器（PDF / 文档 / 压缩包都行），流式上传到电脑的互传目录。
- 收到的文件可以点分享按钮存到「文件」/相册，也可以删除（只删手机这份）。
- 自动收取、图片存相册、清空列表都在页面上有开关和按钮；地址沿用「发送照片」那边填的电脑地址。

> 这和网页版 `/t` 是同一套接口：**有 App 就用 App（打开即同步）**，Android 或临时借用别人的手机仍然可以开浏览器用 `/t`。

### 2.4 只搬最近的照片

- 第一次连接：只取相册里**最新的 80 张**（`PhotoLibrary.latestImages`）。
- 之后每次：只取「上次推完之后新拍的」（`newImages(after:)`），单次上限也是 80。
- 电脑端再兜一层：超过 80 张就把最旧的连文件一起删。三层限制叠加，历史照片不会被整批搬到硬盘上。

### 2.5 后台同步的真实边界

iOS 不允许第三方 App 常驻后台，所以同步发生在这些时机：

| 时机 | 说明 |
| --- | --- |
| 打开 / 切回 App | 立刻检查并推送新照片（最快） |
| 相册有变化（App 在跑） | `PHPhotoLibraryChangeObserver` 立刻触发，1.5 秒防抖 |
| 系统后台刷新 | `BGAppRefreshTask`，约 15 分钟一次，具体由系统决定 |
| App 进后台的 20 秒 | 继续把手上没传完的传完 |

想让「完全不用碰」更接近现实，可以再叠一条快捷指令自动化（连上家里 Wi-Fi 时 POST 到同一接口），见看板「连接 iPad」弹窗里的备用说明。接口是同一个，重复推送会被按内容哈希去重。

## 3. 手机 ⇄ 电脑 互传

**两种用法，同一套接口：**

| 场景 | 用哪个 |
| --- | --- |
| iPad / iPhone 装了「照片桥」App | App 的 **接收文件** 页：打开就自动收，也能选文件发过去（v1.1.0 起） |
| Android、别人的手机、电脑临时浏览器 | 网页版 `/t`，不装东西也能双向传 |

网页版入口：看板右上角点 **「互传」**（或直接开 `http://localhost:8788/#transfer`），里面有二维码和地址：

```
手机浏览器打开   http://192.168.2.200:8788/t
```

![看板互传面板](docs/transfer-panel.png)

![手机端互传页面](docs/transfer-phone.png)

手机那个页面就两个区块：

| 方向 | 怎么用 |
| --- | --- |
| **手机 → 电脑** | 点「照片 / 视频」或「任意文件」→ 选好即开始传，进度条走动；电脑看板「互传 → 手机发来的」里立刻出现，可下载 / 删除 / 打开文件夹 |
| **电脑 → 手机** | 看板「互传」里把文件拖进虚线框（或点「选择文件」）→ 手机页面「电脑发来的」里出现缩略图 / 文件条目 → 点「保存」（图片走系统分享，可存到相册）/「下载」 |

细节：

- 落盘在 `%LOCALAPPDATA%\PhotoBridge\transfer`，文件名是 `<id>__<原名>`，打开文件夹就能直接认；
- **和照片缓存是两套生命周期**：照片缓存看板一关就清空，互传文件不看这个，重启服务也还在；
- 保留 **7 天**、最多 **500 个 / 4 GB**，到点自动删；单文件上限 **2 GB**；
- 手机页面和看板面板都靠 SSE 实时刷新，电脑发过去手机不用手动刷新；
- iOS 上「保存到相册」走系统分享菜单（Safari 会弹「存储图像」）；点「下载」则落到「文件」App 的下载项里。

可调参数：`--transfer-dir D:\xfer --max-file 500000000 --transfer-ttl 24 --transfer-max-items 200 --transfer-max-bytes 1000000000`。

## 4. 接口

| 方法 | 路径 | 作用 |
| --- | --- | --- |
| GET | `/api/ping` | `{ok, app:"photo-bridge"}`，App 用它测连接 |
| GET | `/api/status` | 局域网地址、缓存统计（张数/上限/目录）、在线看板数、互传统计与 `/t` 地址 |
| POST | `/api/upload` | 收照片：`multipart`（`file` + 可选 `thumb`）或裸 body；`?name=&w=&h=&source=` |
| GET | `/api/photos` | 元数据列表（最新在前，不含字节） |
| GET | `/api/photos/:id/raw` `/thumb` | 从缓存目录流式读图，`Cache-Control: no-store`、`inline` |
| DELETE | `/api/photos/:id` · `/api/photos` | 删一张 / 清空 |
| GET | `/api/events` | SSE：`snapshot` / `add` / `evict` / `remove` / `clear` |
| GET | `/api/qr.png?text=&size=` | 二维码 |
| POST | `/api/send?name=&type=&from=pc\|phone` | 互传上传：裸 body 流式落盘，返回 `{ok, item, duplicate}` |
| GET | `/api/files?from=` | 互传列表（最新在前） |
| GET | `/api/files/:id` · `/dl` | 预览（图片/视频/PDF inline）/ 下载（attachment） |
| DELETE | `/api/files/:id` · `/api/files?from=` | 删一个 / 按方向清空 |
| GET | `/api/file-events` | 互传 SSE：`snapshot` / `file-add` / `file-remove`（不算「看板在线」，不影响照片清理） |
| POST | `/api/open-folder` | 在资源管理器打开互传目录（Windows） |
| GET | `/t` | 手机端互传页面 |

## 5. 验证

```bat
npm test              :: 照片链路 17 项
npm run test:transfer :: 互传链路 21 项
```

照片链路 17 项集成测试：上传落盘、按内容去重、缩略图、SSE 推送、删除连文件一起删、**80 张上限与淘汰**、**看板全关后自动清空缓存目录**、重启清残留、进程退出清目录、目录穿越、以及**缓存目录之外没有多出任何文件**（前后目录快照比对）。

互传 21 项：两向上传落盘与内容一致、中文名 + 附件头、重复去重、3 MB 流式字节一致、超限 413 且不留垃圾、文件名清洗、SSE `file-add`、**照片清理不影响互传**、重启后仍在、打开文件夹、按方向清空、以及 lib 层的 **TTL 过期**与 **maxItems 淘汰**。

`node tools/shot.mjs <url> <out.png> [w] [h]` 是无头 Edge 截图工具，会顺便把页面里的 JS 异常打出来。

## 6. 常见问题

- **App 显示「连不上电脑」**：防火墙没放行端口；或电脑 IP 变了（看板上的二维码会跟着变，App 里重新扫一次）；或 iPad 第一次问「本地网络」时点了拒绝（设置 → 隐私 → 本地网络 → 照片桥）。
- **App 报「电脑返回了 HTTP 401」**：401 不是照片桥发的（它只会回 400/404/415/500）。说明这个端口上蹲着**别的程序**——最常见是 `deepseek-pwsh-bridge` 这类要令牌的服务。看终端第一行：照片桥发现端口被占会自动换到 8788 并提示「这次改用 8788」，在 App 里把地址改成 `192.168.2.200:8788` 或重新扫看板二维码即可。想继续用 8787，就先停掉那个占用端口的程序。
- **怎么确认端口上是谁**：`Get-NetTCPConnection -LocalPort 8787 -State Listen` 看 pid，再 `Get-CimInstance Win32_Process -Filter "ProcessId=<pid>"` 看命令行。
- **关掉网页后照片还在吗**：不在。最后一个看板页面断开 8 秒后整目录删除；如果你想立刻清，点看板右上角「清空」。
- **看板没开时拍的照**：会先躺在缓存里（最多 80 张），等你打开看板再关掉、或退出服务时才清；不会无限累积。
- **磁盘占用**：最多 80 张（默认上限），iPhone/iPad 压过之后一张 1–3 MB，峰值大约两三百 MB，关页就归零。
- **为什么只有 80 张**：这是刻意的，避免把相册整批复制到硬盘。想多留就 `--max-items 200`，App 那边首次仍然只搬 80 张。
- **照片很慢**：iPad 原图 4–8MB，App 会压到 3072px / JPEG 0.9；大图多时按顺序推。
- **手机页面打不开**：手机和电脑得在同一个 Wi-Fi（同一网段）；电脑防火墙要放行这个端口（`allow-firewall.cmd` 用管理员跑一次）；地址里的 IP 用看板「互传」里显示的那个。
- **互传的文件会自己消失吗**：会，7 天后（或超过 500 个 / 4 GB 时淘汰最旧的）。想马上清就点「全部清空」；文件也在 `%LOCALAPPDATA%\PhotoBridge\transfer` 里，随手可以带走。
- **手机点了「保存」没进相册**：iOS 上要点系统分享菜单里的「存储图像」；如果是「下载」，文件在「文件」App → 下载项里，不在相册。
- **大文件传不动**：单文件上限 2 GB（`--max-file` 可调）；Wi-Fi 差时先看手机页面上的进度条是不是在动。

## 7. 安全边界

服务没有鉴权，**只适合家里的可信局域网**。别在公共 Wi-Fi 上开；如果宿舍/办公室网络不放心，用 `--host 127.0.0.1` 只给本机用，或加一层路由器隔离。

互传会把**任意文件写到磁盘上**（默认 7 天后自清），所以更别在不可信的网络里开这个端口。
