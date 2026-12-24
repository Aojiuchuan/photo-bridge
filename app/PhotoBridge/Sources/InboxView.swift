import SwiftUI
import UIKit
import UniformTypeIdentifiers

/// 「接收」页：电脑发来的文件 + 把手机上的文件发给电脑。
struct InboxView: View {
    @EnvironmentObject private var inbox: InboxStore
    @EnvironmentObject private var engine: SyncEngine

    @State private var showImporter = false

    var body: some View {
        VStack(spacing: 16) {
            statusCard
            optionsCard
            sendCard
            if !inbox.items.isEmpty { filesCard }
            if let hint = inbox.hint { hintRow(hint) }
        }
        .fileImporter(
            isPresented: $showImporter,
            allowedContentTypes: [.data],
            allowsMultipleSelection: true
        ) { result in
            switch result {
            case .success(let urls):
                Task { await inbox.send(urls: urls, base: engine.serverURL) }
            case .failure:
                inbox.hint = "选文件失败了，再试一次"
            }
        }
    }

    // MARK: - 状态

    private var statusCard: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack(spacing: 8) {
                Circle()
                    .fill(engine.connection == .ok ? Theme.ok : Theme.warn)
                    .frame(width: 8, height: 8)
                Text(inbox.statusText)
                    .font(.system(size: 13, weight: .medium))
                    .foregroundStyle(Theme.dim)
                Spacer()
                if inbox.downloadedThisRun > 0 {
                    Text("+\(inbox.downloadedThisRun)")
                        .font(.system(size: 12, weight: .semibold, design: .rounded))
                        .foregroundStyle(Theme.ok)
                }
            }

            Text("电脑上右键文件「发送到手机」，或看板点「互传」发过来；App 开着时会自动收下来，切回前台也会再检查一遍。")
                .font(.system(size: 12))
                .foregroundStyle(Theme.dim)
                .fixedSize(horizontal: false, vertical: true)

            Button {
                Task { await inbox.check(base: engine.serverURL) }
            } label: {
                HStack(spacing: 8) {
                    if inbox.isChecking {
                        ProgressView().tint(Color(red: 0.05, green: 0.08, blue: 0.12))
                    } else {
                        Image(systemName: "arrow.down.circle.fill")
                    }
                    Text(inbox.isChecking ? "正在收取…" : "立即收取")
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
            .disabled(inbox.isChecking || !engine.isConfigured)
            .opacity(engine.isConfigured ? 1 : 0.4)
        }
        .padding(18)
        .card(strong: true)
    }

    private var optionsCard: some View {
        VStack(alignment: .leading, spacing: 14) {
            Toggle(isOn: $inbox.autoReceive) {
                VStack(alignment: .leading, spacing: 3) {
                    Text("App 开着就自动收取")
                        .font(.system(size: 15, weight: .semibold))
                        .foregroundStyle(Theme.text)
                    Text("App 在前台时每隔几秒检查一次，切回前台也会立刻拉一遍电脑上新发的文件")
                        .font(.system(size: 11.5))
                        .foregroundStyle(Theme.dim)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            .tint(Theme.accent)

            Divider().overlay(Theme.line)

            Toggle(isOn: $inbox.saveToPhotos) {
                VStack(alignment: .leading, spacing: 3) {
                    Text("图片自动存进相册")
                        .font(.system(size: 15, weight: .semibold))
                        .foregroundStyle(Theme.text)
                    Text("收到的 jpg / png / heic 会同时放一份到照片 App")
                        .font(.system(size: 11.5))
                        .foregroundStyle(Theme.dim)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            .tint(Theme.accent)
        }
        .padding(18)
        .card()
    }

    // MARK: - 发文件

    private var sendCard: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 10) {
                Image(systemName: "paperplane.fill")
                    .font(.system(size: 15))
                    .foregroundStyle(Theme.accent)
                Text("把文件发给电脑")
                    .font(.system(size: 15, weight: .semibold))
                    .foregroundStyle(Theme.text)
            }
            Text("照片会跟着相册自动推；这里用来发 PDF、文档、压缩包这类东西。")
                .font(.system(size: 12))
                .foregroundStyle(Theme.dim)
                .fixedSize(horizontal: false, vertical: true)

            Button {
                showImporter = true
            } label: {
                HStack(spacing: 8) {
                    if inbox.isSending {
                        ProgressView().tint(Theme.text)
                    } else {
                        Image(systemName: "doc.badge.plus")
                    }
                    Text(inbox.isSending ? "正在发送…" : "选择文件发送")
                        .font(.system(size: 14, weight: .semibold))
                }
                .foregroundStyle(Theme.text)
                .frame(maxWidth: .infinity)
                .padding(.vertical, 12)
                .background(
                    RoundedRectangle(cornerRadius: 14, style: .continuous)
                        .fill(Color.white.opacity(0.06))
                        .overlay(
                            RoundedRectangle(cornerRadius: 14, style: .continuous)
                                .strokeBorder(Theme.line, lineWidth: 1)
                        )
                )
            }
            .buttonStyle(.plain)
            .disabled(inbox.isSending || !engine.isConfigured)
            .opacity(engine.isConfigured ? 1 : 0.45)
        }
        .padding(18)
        .card()
    }

    // MARK: - 收到的文件

    private var filesCard: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text("收到的文件")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(Theme.dim)
                Spacer()
                Button {
                    inbox.clearLocal()
                } label: {
                    Text("清空列表")
                        .font(.system(size: 11))
                        .foregroundStyle(Theme.dim)
                }
                .buttonStyle(.plain)
            }

            VStack(spacing: 8) {
                ForEach(inbox.items) { item in
                    row(for: item)
                }
            }
        }
        .padding(18)
        .card()
    }

    private func row(for item: InboxItem) -> some View {
        HStack(spacing: 11) {
            thumbnail(for: item)

            VStack(alignment: .leading, spacing: 2) {
                Text(item.name)
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(Theme.text)
                    .lineLimit(1)
                Text("\(byteText(item.size)) · \(timeText(item.date))")
                    .font(.system(size: 11))
                    .foregroundStyle(Theme.dim)
            }

            Spacer(minLength: 6)

            ShareLink(item: item.localURL) {
                Image(systemName: "square.and.arrow.up")
                    .font(.system(size: 13, weight: .medium))
                    .foregroundStyle(Theme.accent)
                    .frame(width: 30, height: 30)
                    .background(Circle().fill(Color.white.opacity(0.06)))
            }

            Button {
                inbox.remove(item)
            } label: {
                Image(systemName: "trash")
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(Theme.dim)
                    .frame(width: 30, height: 30)
                    .background(Circle().fill(Color.white.opacity(0.04)))
            }
            .buttonStyle(.plain)
        }
        .padding(9)
        .background(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .fill(Color.white.opacity(0.03))
                .overlay(
                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                        .strokeBorder(Theme.line, lineWidth: 1)
                )
        )
    }

    @ViewBuilder
    private func thumbnail(for item: InboxItem) -> some View {
        let box = RoundedRectangle(cornerRadius: 9, style: .continuous)
        if item.hasThumbnail, let image = UIImage(contentsOfFile: item.localURL.path) {
            Image(uiImage: image)
                .resizable()
                .aspectRatio(contentMode: .fill)
                .frame(width: 40, height: 40)
                .clipShape(box)
        } else {
            ZStack {
                box.fill(Color.white.opacity(0.06))
                Image(systemName: iconName(for: item.kind))
                    .font(.system(size: 15))
                    .foregroundStyle(Theme.dim)
            }
            .frame(width: 40, height: 40)
        }
    }

    private func iconName(for kind: String) -> String {
        switch kind {
        case "video": return "play.rectangle.fill"
        case "audio": return "music.note"
        default: return "doc.fill"
        }
    }

    private func hintRow(_ text: String) -> some View {
        HStack(alignment: .top, spacing: 6) {
            Image(systemName: "info.circle.fill")
                .font(.system(size: 10))
                .foregroundStyle(Theme.dim)
            Text(text)
                .font(.system(size: 11.5))
                .foregroundStyle(Theme.dim)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 4)
    }

    // MARK: - 格式化

    private func byteText(_ bytes: Int) -> String {
        let formatter = ByteCountFormatter()
        formatter.countStyle = .file
        formatter.allowedUnits = [.useKB, .useMB, .useGB]
        return formatter.string(fromByteCount: Int64(bytes))
    }

    private func timeText(_ date: Date) -> String {
        let formatter = DateFormatter()
        let calendar = Calendar.current
        formatter.dateFormat = calendar.isDateInToday(date) ? "HH:mm" : "M/d HH:mm"
        return formatter.string(from: date)
    }
}
