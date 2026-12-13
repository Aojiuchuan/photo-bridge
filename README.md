# 照片桥 Photo Bridge

iPad 拍完照，几秒后出现在电脑屏幕的大画板上 —— 局域网直连，电脑端只留**最近 80 张**，**关掉看板就自动清干净**。

```
iPad（照片桥 App）  ──HTTP/局域网──▶  电脑接收服务（Node）  ──SSE + 图片流──▶  浏览器看板
  首次只搬最近 80 张                ✓ 落 C 盘缓存目录              ✓ no-store，不建浏览器缓存
  之后只搬新增的                    ✓ 最多 80 张，旧的连文件删      ✓ 页面全关 8 秒后整目录清空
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
缓存目录   C:\Users\你\AppData\Local\PhotoBridge\cache
最多保留   80 张（再新的进来，最旧的连同文件一起删掉）
看板全关   8 秒后自动清空整个缓存目录
```

- 看板空着时会显示这个二维码，iPad App 扫一次就记住了。
- 可调参数：`node server.js --port 9000 --max-items 120 --clear-delay 15000 --cache-dir D:\pb-cache`。
- 不想要任何残留：`--cache-dir` 指到一个你随手能删的目录，或直接用默认的 AppData 缓存目录。
- 第一次在 Windows 上跑，要在防火墙放行 8787（右键 `allow-firewall.cmd` → 以管理员身份运行）。

看板快捷键：`←/→` 翻页，`空格` 幻灯片，`G` 网格，`F` 全屏，滚轮缩放，双击复位。

## 2. iPad 端（App）

源码在 `app/`，XcodeGen 工程描述，不需要手改 pbxproj。

### 2.1 拿到 IPA（Windows 也能做）

GitHub 上有现成的 macOS 编译流水线（`.github/workflows/build-ipa.yml`），推上去就出**未签名 IPA**：

1. 在 GitHub 建一个仓库，把本目录推上去。
2. Actions 里等 `Build unsigned IPA` 跑完（约 3–6 分钟）。
3. 在这次运行的 **Artifacts** 里下载 `PhotoBridge-ipa` → 解压得到 `PhotoBridge.ipa`。

> 为什么不在 Windows 上直接编译：iOS 的 `.app` 必须是 arm64 + iOS SDK 的产物，只有 macOS 的 Xcode 能做。所以这里把编译丢给 Actions 的 macOS 机器（`macos-latest`），签名交给你机器上的 iLoader。
>
> 仓库已经建好并且编译过一次：<https://github.com/Aojiuchuan/photo-bridge> ，产物就在本目录的 `PhotoBridge.ipa`（未签名，约 200 KB，arm64）。

### 2.2 装到 iPad

1. iPad 插电脑，打开 **iLoader** → 登录 Apple ID → **导入 IPA** → 选 `PhotoBridge.ipa`。
2. iPad 上「设置 → 通用 → VPN 与设备管理」信任你的开发者证书。
3. 打开「照片桥」：允许**照片**、允许**本地网络**（这个不点就永远连不上电脑）、点「扫描二维码」扫电脑屏幕上那个码。
4. 免费 Apple ID 签的 App **7 天过期**，到期在 iLoader 里重新签一次即可，设置都不会丢。

### 2.3 只搬最近的照片

- 第一次连接：只取相册里**最新的 80 张**（`PhotoLibrary.latestImages`）。
- 之后每次：只取「上次推完之后新拍的」（`newImages(after:)`），单次上限也是 80。
- 电脑端再兜一层：超过 80 张就把最旧的连文件一起删。三层限制叠加，历史照片不会被整批搬到硬盘上。

### 2.4 后台同步的真实边界

iOS 不允许第三方 App 常驻后台，所以同步发生在这些时机：

| 时机 | 说明 |
| --- | --- |
| 打开 / 切回 App | 立刻检查并推送新照片（最快） |
| 相册有变化（App 在跑） | `PHPhotoLibraryChangeObserver` 立刻触发，1.5 秒防抖 |
| 系统后台刷新 | `BGAppRefreshTask`，约 15 分钟一次，具体由系统决定 |
| App 进后台的 20 秒 | 继续把手上没传完的传完 |

想让「完全不用碰」更接近现实，可以再叠一条快捷指令自动化（连上家里 Wi-Fi 时 POST 到同一接口），见看板「连接 iPad」弹窗里的备用说明。接口是同一个，重复推送会被按内容哈希去重。

## 3. 接口

| 方法 | 路径 | 作用 |
| --- | --- | --- |
| GET | `/api/ping` | `{ok, app:"photo-bridge"}`，App 用它测连接 |
| GET | `/api/status` | 局域网地址、缓存统计（张数/上限/目录）、在线看板数 |
| POST | `/api/upload` | 收照片：`multipart`（`file` + 可选 `thumb`）或裸 body；`?name=&w=&h=&source=` |
| GET | `/api/photos` | 元数据列表（最新在前，不含字节） |
| GET | `/api/photos/:id/raw` `/thumb` | 从缓存目录流式读图，`Cache-Control: no-store`、`inline` |
| DELETE | `/api/photos/:id` · `/api/photos` | 删一张 / 清空 |
| GET | `/api/events` | SSE：`snapshot` / `add` / `evict` / `remove` / `clear` |
| GET | `/api/qr.png?text=&size=` | 二维码 |

## 4. 验证

```bat
npm test
```

17 项集成测试：上传落盘、按内容去重、缩略图、SSE 推送、删除连文件一起删、**80 张上限与淘汰**、**看板全关后自动清空缓存目录**、重启清残留、进程退出清目录、目录穿越、以及**缓存目录之外没有多出任何文件**（前后目录快照比对）。

`node tools/shot.mjs <url> <out.png> [w] [h]` 是无头 Edge 截图工具，会顺便把页面里的 JS 异常打出来。

## 5. 常见问题

- **App 显示「连不上电脑」**：防火墙没放行端口；或电脑 IP 变了（看板上的二维码会跟着变，App 里重新扫一次）；或 iPad 第一次问「本地网络」时点了拒绝（设置 → 隐私 → 本地网络 → 照片桥）。
- **App 报「电脑返回了 HTTP 401」**：401 不是照片桥发的（它只会回 400/404/415/500）。说明这个端口上蹲着**别的程序**——最常见是 `deepseek-pwsh-bridge` 这类要令牌的服务。看终端第一行：照片桥发现端口被占会自动换到 8788 并提示「这次改用 8788」，在 App 里把地址改成 `192.168.2.200:8788` 或重新扫看板二维码即可。想继续用 8787，就先停掉那个占用端口的程序。
- **怎么确认端口上是谁**：`Get-NetTCPConnection -LocalPort 8787 -State Listen` 看 pid，再 `Get-CimInstance Win32_Process -Filter "ProcessId=<pid>"` 看命令行。
- **关掉网页后照片还在吗**：不在。最后一个看板页面断开 8 秒后整目录删除；如果你想立刻清，点看板右上角「清空」。
- **看板没开时拍的照**：会先躺在缓存里（最多 80 张），等你打开看板再关掉、或退出服务时才清；不会无限累积。
- **磁盘占用**：最多 80 张（默认上限），iPhone/iPad 压过之后一张 1–3 MB，峰值大约两三百 MB，关页就归零。
- **为什么只有 80 张**：这是刻意的，避免把相册整批复制到硬盘。想多留就 `--max-items 200`，App 那边首次仍然只搬 80 张。
- **照片很慢**：iPad 原图 4–8MB，App 会压到 3072px / JPEG 0.9；大图多时按顺序推。

## 6. 安全边界

服务没有鉴权，**只适合家里的可信局域网**。别在公共 Wi-Fi 上开；如果宿舍/办公室网络不放心，用 `--host 127.0.0.1` 只给本机用，或加一层路由器隔离。
