# 照片桥 Photo Bridge

iPad 拍完照，几秒后出现在电脑屏幕的大画板上 —— 全程局域网直连，**照片只经过内存，不在电脑上落盘**。

```
iPad（照片桥 App）  ──HTTP/局域网──▶  电脑上的接收服务（Node，纯内存）  ──SSE+blob──▶  浏览器看板
                                     ✗ 不写磁盘  ✗ 不上互联网            ✗ 不落缓存文件
```

- **iPad 端**：原生 SwiftUI App。读相册 → 只挑新照片 → 压成 JPEG → 直接 POST 给电脑。
- **电脑端**：网页看板。Node 服务把收到的字节留在内存里，浏览器用 blob URL 显示，`no-store` 禁止落盘；关掉服务，内存里的照片随之消失。

![电脑看板](docs/board.png)

---

## 1. 电脑端

需要 Node.js 18+（本机 22 已可用）。

```bat
cd ipad-photo-bridge
npm install          :: 只有 qrcode 一个依赖
start.cmd            :: 或 node server.js
```

启动后终端会打印地址和二维码：

```
电脑看板   http://localhost:8787/
iPad App   http://192.168.2.200:8787
```

- 看板空着时会显示这个二维码，iPad App 扫一次就记住了。
- 端口、内存上限都可调：`node server.js --port 9000 --max-items 600 --max-bytes 800000000`。
- 第一次在 Windows 上跑，要在防火墙放行 8787（右键 `allow-firewall.cmd` → 以管理员身份运行）。

看板快捷键：`←/→` 翻页，`空格` 幻灯片，`G` 网格，`F` 全屏，滚轮缩放，双击复位。

## 2. iPad 端（App）

源码在 `app/`，XcodeGen 工程描述，不需要手改 pbxproj。

### 2.1 拿到 IPA（Windows 也能做）

GitHub 上有现成的 macOS 编译流水线（`.github/workflows/build-ipa.yml`），推上去就出**未签名 IPA**：

1. 在 GitHub 建一个仓库，把本目录推上去。
2. Actions 里等 `Build unsigned IPA` 跑完（约 3–6 分钟）。
3. 在这次运行的 **Artifacts** 里下载 `PhotoBridge-ipa` → 解压得到 `PhotoBridge.ipa`。

> 为什么不在 Windows 上直接编译：iOS 的 `.app` 必须是 arm64 + iOS SDK 的产物，只有 macOS 的 Xcode 能做。所以这里把编译丢给 Actions 的 macOS 机器，签名交给你机器上的 iLoader。
>
> 仓库已经建好并且编译过一次：<https://github.com/Aojiuchuan/photo-bridge> ，产物就在本目录的 `PhotoBridge.ipa`（未签名，约 200 KB，arm64）。

### 2.2 装到 iPad

1. iPad 插电脑，打开 **iLoader** → 登录 Apple ID → **导入 IPA** → 选 `PhotoBridge.ipa`。
2. iPad 上「设置 → 通用 → VPN 与设备管理」信任你的开发者证书。
3. 打开「照片桥」：允许**照片**、允许**本地网络**（这个不点就永远连不上电脑）、点「扫描二维码」扫电脑屏幕上那个码。
4. 免费 Apple ID 签的 App **7 天过期**，到期在 iLoader 里重新签一次即可，照片和设置都不会丢。

### 2.3 后台同步的真实边界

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
| GET | `/api/status` | 局域网地址、内存统计、在线看板数 |
| POST | `/api/upload` | 收照片：`multipart`（`file` + 可选 `thumb`）或裸 body；`?name=&w=&h=&source=` |
| GET | `/api/photos` | 元数据列表（最新在前，不含字节） |
| GET | `/api/photos/:id/raw` `/thumb` | 图片字节，`Cache-Control: no-store`、`inline` |
| DELETE | `/api/photos/:id` · `/api/photos` | 删一张 / 清空 |
| GET | `/api/events` | SSE：`snapshot` / `add` / `evict` / `remove` / `clear` |
| GET | `/api/qr.png?text=&size=` | 二维码 |

## 4. 验证

```bat
npm test
```

15 项集成测试：上传/去重/缩略图/SSE/删除/目录穿越/内存淘汰，以及**整个过程中没有往磁盘写过任何文件**（前后目录快照比对）。

`node tools/shot.mjs <url> <out.png> [w] [h]` 是无头 Edge 截图工具，会顺便把页面里的 JS 异常打出来。

## 5. 常见问题

- **App 显示「连不上电脑」**：防火墙没放行 8787；或电脑 IP 变了（看板上的二维码会跟着变，App 里重新扫一次）；或 iPad 第一次问「本地网络」时点了拒绝（设置 → 隐私 → 本地网络 → 照片桥）。
- **看板打开是黑的/没反应**：服务没启动，或浏览器缓存了旧页面（强制刷新）。
- **照片很慢**：iPad 原图 4–8MB，App 会压到 3072px / JPEG 0.9；大图多时按顺序推。
- **内存占用**：默认 400 张 / 400MB，超了自动丢最旧的（看板里也会跟着消失）。

## 6. 安全边界

服务没有鉴权，**只适合家里的可信局域网**。别在公共 Wi-Fi 上开；如果宿舍/办公室网络不放心，用 `--host 127.0.0.1` 只给本机用，或加一层路由器隔离。
