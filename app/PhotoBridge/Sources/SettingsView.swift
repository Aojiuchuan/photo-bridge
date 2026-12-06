import Photos
import SwiftUI
import VisionKit

struct SettingsView: View {
    @EnvironmentObject private var engine: SyncEngine
    @Environment(\.dismiss) private var dismiss

    @State private var scanning = false
    @State private var confirmReset = false

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("192.168.2.200:8787", text: $engine.serverText)
                        .keyboardType(.URL)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled(true)
                        .font(.system(.body, design: .monospaced))
                } header: {
                    Text("电脑地址")
                } footer: {
                    Text("电脑上打开看板，扫它显示的二维码就会自动填好。")
                }

                Section {
                    Button {
                        scanning = true
                    } label: {
                        Label("扫描二维码", systemImage: "qrcode.viewfinder")
                    }

                    Button {
                        Task { await engine.testConnection() }
                    } label: {
                        Label("测试连接", systemImage: "bolt.horizontal.circle")
                    }
                } footer: {
                    if let hint = engine.hint {
                        Text(hint)
                            .foregroundStyle(engine.connection == .bad ? Theme.bad : Theme.ok)
                    }
                }

                Section("状态") {
                    LabeledContent("相册权限", value: permissionText)
                    LabeledContent("电脑服务", value: serverStateText)
                    LabeledContent("自动同步", value: engine.autoSync ? "开" : "关")
                }

                Section("说明") {
                    note("电脑和 iPad 必须在同一个 Wi-Fi，电脑防火墙要放行 8787 端口。")
                    note("第一次连接时 iPad 会问「本地网络」，必须点允许，否则永远连不上。")
                    note("照片只走局域网：电脑端在缓存目录里只留最近 80 张，关掉看板页面就自动清空。")
                    note("iOS 不允许 App 常驻后台：同步发生在打开 App、回到前台，以及系统给的后台刷新时机（大约每 15 分钟一次，具体由系统决定）。")
                }

                Section {
                    Button("重置同步记录", role: .destructive) {
                        confirmReset = true
                    }
                } footer: {
                    Text("记录的是「哪些照片已经推过」，不会删除你的照片。")
                }
            }
            .scrollContentBackground(.hidden)
            .background(Theme.bg)
            .navigationTitle("设置")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("完成") { dismiss() }
                }
            }
            .sheet(isPresented: $scanning) { scannerSheet }
            .confirmationDialog(
                "会清空已推送的记录，下次把现有照片重新推一遍",
                isPresented: $confirmReset,
                titleVisibility: .visible
            ) {
                Button("重置", role: .destructive) { engine.resetHistory() }
                Button("取消", role: .cancel) {}
            }
        }
    }

    private var permissionText: String {
        switch engine.authStatus {
        case .authorized: return "全部照片"
        case .limited: return "部分照片"
        case .denied, .restricted: return "被拒绝"
        case .notDetermined: return "还没问"
        @unknown default: return "未知"
        }
    }

    private var serverStateText: String {
        switch engine.connection {
        case .ok: return "已连接"
        case .bad: return "连不上"
        case .unknown: return "未测试"
        }
    }

    private func note(_ text: String) -> some View {
        HStack(alignment: .top, spacing: 8) {
            Image(systemName: "circle.fill")
                .font(.system(size: 4))
                .foregroundStyle(Theme.dim)
                .padding(.top, 7)
            Text(text)
                .font(.system(size: 12))
                .foregroundStyle(Theme.dim)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    @ViewBuilder
    private var scannerSheet: some View {
        if #available(iOS 16.0, *), DataScannerViewController.isSupported {
            ZStack(alignment: .bottom) {
                QRScannerView { code in
                    engine.serverText = normalize(code)
                    scanning = false
                    Task { await engine.testConnection() }
                }
                .ignoresSafeArea()

                Text("对准电脑屏幕上的二维码")
                    .font(.system(size: 13, weight: .medium))
                    .foregroundStyle(Theme.text)
                    .padding(.horizontal, 16)
                    .padding(.vertical, 10)
                    .background(.ultraThinMaterial, in: Capsule())
                    .padding(.bottom, 40)
            }
        } else {
            VStack(spacing: 14) {
                Text("这台设备不支持扫码，请手动输入地址")
                    .foregroundStyle(Theme.text)
                Button("关闭") { scanning = false }
            }
            .padding(28)
            .background(Theme.bg)
        }
    }

    private func normalize(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.contains("://") { return trimmed }
        return "http://" + trimmed
    }
}
