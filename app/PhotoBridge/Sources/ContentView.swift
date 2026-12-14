import SwiftUI
import Photos

struct ContentView: View {
    @EnvironmentObject private var engine: SyncEngine
    @State private var showSettings = false
    @State private var askedForSettings = false
    @State private var tab = 0

    var body: some View {
        ZStack {
            background
            ScrollView {
                VStack(spacing: 16) {
                    header
                    tabBar
                    if tab == 0 {
                        if !engine.canReadPhotos { permissionCard }
                        statusCard
                        autoSyncCard
                        if !engine.recent.isEmpty { recentCard }
                    } else {
                        InboxView()
                    }
                    footnote
                }
                .padding(.horizontal, 22)
                .padding(.vertical, 20)
                .frame(maxWidth: 780)
                .frame(maxWidth: .infinity)
            }
            .scrollIndicators(.hidden)
        }
        .sheet(isPresented: $showSettings) {
            SettingsView()
                .environmentObject(engine)
        }
        .onAppear {
            guard !askedForSettings else { return }
            askedForSettings = true
            if engine.serverText.isEmpty { showSettings = true }
        }
    }

    // MARK: - Tabs

    private var tabBar: some View {
        HStack(spacing: 6) {
            tabButton(title: "发送照片", icon: "arrow.up.circle.fill", index: 0)
            tabButton(title: "接收文件", icon: "arrow.down.circle.fill", index: 1)
        }
        .padding(4)
        .background(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .fill(Color.white.opacity(0.05))
                .overlay(
                    RoundedRectangle(cornerRadius: 14, style: .continuous)
                        .strokeBorder(Theme.line, lineWidth: 1)
                )
        )
    }

    private func tabButton(title: String, icon: String, index: Int) -> some View {
        Button {
            withAnimation(.easeOut(duration: 0.16)) { tab = index }
        } label: {
            HStack(spacing: 6) {
                Image(systemName: icon)
                    .font(.system(size: 12, weight: .medium))
                Text(title)
                    .font(.system(size: 13, weight: .semibold))
            }
            .foregroundStyle(tab == index ? Theme.text : Theme.dim)
            .frame(maxWidth: .infinity)
            .padding(.vertical, 9)
            .background(
                RoundedRectangle(cornerRadius: 11, style: .continuous)
                    .fill(tab == index ? Color.white.opacity(0.1) : Color.clear)
            )
        }
        .buttonStyle(.plain)
    }

    // MARK: - Pieces

    private var background: some View {
        ZStack {
            Theme.bg
            RadialGradient(
                colors: [Color(red: 0.16, green: 0.28, blue: 0.55).opacity(0.42), .clear],
                center: .top,
                startRadius: 10,
                endRadius: 520
            )
        }
        .ignoresSafeArea()
    }

    private var header: some View {
        HStack(spacing: 12) {
            logo
            VStack(alignment: .leading, spacing: 3) {
                Text("照片桥")
                    .font(.system(size: 22, weight: .semibold))
                    .foregroundStyle(Theme.text)
                HStack(spacing: 6) {
                    Circle()
                        .fill(connectionColor)
                        .frame(width: 7, height: 7)
                    Text(engine.serverHostText)
                        .font(.system(size: 12, design: .monospaced))
                        .foregroundStyle(Theme.dim)
                }
            }
            Spacer()
            Button {
                showSettings = true
            } label: {
                Image(systemName: "gearshape.fill")
                    .font(.system(size: 16, weight: .medium))
                    .foregroundStyle(Theme.dim)
                    .frame(width: 38, height: 38)
                    .background(Circle().fill(Theme.card))
                    .overlay(Circle().strokeBorder(Theme.line, lineWidth: 1))
            }
            .buttonStyle(.plain)
        }
        .padding(.top, 6)
    }

    private var logo: some View {
        ZStack {
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .fill(
                    LinearGradient(
                        colors: [Color(red: 0.23, green: 0.51, blue: 0.96), Color(red: 0.55, green: 0.36, blue: 0.96)],
                        startPoint: .topLeading,
                        endPoint: .bottomTrailing
                    )
                )
                .frame(width: 44, height: 44)
                .shadow(color: Color(red: 0.35, green: 0.5, blue: 1).opacity(0.35), radius: 12, y: 6)
            Image(systemName: "photo.on.rectangle.angled")
                .font(.system(size: 19, weight: .semibold))
                .foregroundStyle(.white)
        }
    }

    private var connectionColor: Color {
        switch engine.connection {
        case .ok: return Theme.ok
        case .bad: return Theme.bad
        case .unknown: return Theme.warn
        }
    }

    private var permissionCard: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 10) {
                Image(systemName: "photo.badge.plus")
                    .font(.system(size: 18))
                    .foregroundStyle(Theme.accent)
                Text("需要读取相册")
                    .font(.system(size: 16, weight: .semibold))
                    .foregroundStyle(Theme.text)
            }
            Text("只读取你选择的照片，通过局域网直接推给电脑。不会上传到任何服务器。")
                .font(.system(size: 13))
                .foregroundStyle(Theme.dim)
                .fixedSize(horizontal: false, vertical: true)

            Button {
                Task { await engine.requestAccess() }
            } label: {
                Text("允许访问相册")
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(Color(red: 0.05, green: 0.08, blue: 0.12))
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 12)
                    .background(Capsule().fill(Theme.accent))
            }
            .buttonStyle(.plain)
        }
        .padding(18)
        .card()
    }

    private var statusCard: some View {
        VStack(alignment: .leading, spacing: 16) {
            HStack(spacing: 8) {
                Circle()
                    .fill(phaseColor)
                    .frame(width: 8, height: 8)
                Text(engine.phaseText)
                    .font(.system(size: 13, weight: .medium))
                    .foregroundStyle(phaseColor)
                    .lineLimit(2)
                Spacer()
                Text(engine.lastSyncText)
                    .font(.system(size: 11))
                    .foregroundStyle(Theme.dim)
            }

            HStack(spacing: 0) {
                metric(value: "\(engine.totalSent)", title: "已推送到电脑")
                Divider().frame(height: 34).overlay(Theme.line)
                metric(value: engine.pendingCount > 0 ? "\(engine.pendingCount)" : "0", title: "本次待推送")
            }

            Button {
                Task { await engine.sync(reason: .manual) }
            } label: {
                HStack(spacing: 8) {
                    if engine.phase == .syncing {
                        ProgressView()
                            .tint(Color(red: 0.05, green: 0.08, blue: 0.12))
                    } else {
                        Image(systemName: "arrow.up.circle.fill")
                    }
                    Text(engine.phase == .syncing ? "正在同步…" : "立即同步")
                        .font(.system(size: 15, weight: .semibold))
                }
                .foregroundStyle(Color(red: 0.05, green: 0.08, blue: 0.12))
                .frame(maxWidth: .infinity)
                .padding(.vertical, 14)
                .background(
                    Capsule().fill(
                        LinearGradient(
                            colors: [Color(red: 0.73, green: 0.86, blue: 1.0), Theme.accent],
                            startPoint: .top,
                            endPoint: .bottom
                        )
                    )
                )
            }
            .buttonStyle(.plain)
            .disabled(engine.phase == .syncing || !engine.canReadPhotos)
            .opacity(engine.canReadPhotos ? 1 : 0.4)
        }
        .padding(18)
        .card(strong: true)
    }

    private func metric(value: String, title: String) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(value)
                .font(.system(size: 30, weight: .semibold, design: .rounded))
                .foregroundStyle(Theme.text)
                .contentTransition(.numericText())
            Text(title)
                .font(.system(size: 11))
                .foregroundStyle(Theme.dim)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.leading, 2)
    }

    private var phaseColor: Color {
        switch engine.phase {
        case .failed: return Theme.bad
        case .syncing: return Theme.accent
        case .done: return Theme.ok
        case .idle: return Theme.dim
        }
    }

    private var autoSyncCard: some View {
        VStack(alignment: .leading, spacing: 10) {
            Toggle(isOn: $engine.autoSync) {
                VStack(alignment: .leading, spacing: 3) {
                    Text("自动同步")
                        .font(.system(size: 15, weight: .semibold))
                        .foregroundStyle(Theme.text)
                    Text("回到这个 App、连上同一个 Wi-Fi 时，自动把新照片推过去")
                        .font(.system(size: 11.5))
                        .foregroundStyle(Theme.dim)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            .tint(Theme.accent)

            if let hint = engine.hint {
                HStack(alignment: .top, spacing: 6) {
                    Image(systemName: engine.connection == .bad ? "exclamationmark.triangle.fill" : "checkmark.circle.fill")
                        .font(.system(size: 10))
                        .foregroundStyle(engine.connection == .bad ? Theme.warn : Theme.ok)
                    Text(hint)
                        .font(.system(size: 11.5))
                        .foregroundStyle(Theme.dim)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
        }
        .padding(18)
        .card()
    }

    private var recentCard: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("最近推送")
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(Theme.dim)

            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 10) {
                    ForEach(engine.recent.prefix(12)) { item in
                        VStack(alignment: .leading, spacing: 5) {
                            Image(uiImage: item.image)
                                .resizable()
                                .aspectRatio(contentMode: .fill)
                                .frame(width: 74, height: 74)
                                .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                                .overlay(
                                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                                        .strokeBorder(Color.white.opacity(0.08), lineWidth: 1)
                                )
                            Text(item.date, style: .time)
                                .font(.system(size: 10, design: .monospaced))
                                .foregroundStyle(Theme.dim)
                        }
                    }
                }
                .padding(.vertical, 2)
            }
        }
        .padding(18)
        .card()
    }

    private var footnote: some View {
        HStack(spacing: 6) {
            Image(systemName: "lock.shield.fill")
                .font(.system(size: 10))
                .foregroundStyle(Theme.ok)
            Text("只走局域网 · 照片最多留最近 80 张，关掉看板即清空 · 文件互传 7 天自动清理")
                .font(.system(size: 11))
                .foregroundStyle(Theme.dim)
        }
        .padding(.top, 4)
        .padding(.bottom, 12)
    }
}
