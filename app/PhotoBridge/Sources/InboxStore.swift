import Foundation
import Photos
import SwiftUI
import UIKit

/// 手机这边收到的文件（电脑 → 手机）。
struct InboxItem: Identifiable, Codable, Hashable {
    let id: String
    let name: String
    let size: Int
    let date: Date
    let kind: String
    let localURL: URL

    var hasThumbnail: Bool { kind == "image" }
}

/// 互传的手机端状态机：打开 App / 回到前台时自动把电脑发来的文件收下来，
/// 也可以把手机上的任意文件发给电脑。
@MainActor
final class InboxStore: ObservableObject {

    // MARK: - Published

    @Published private(set) var items: [InboxItem] = []
    @Published private(set) var isChecking = false
    @Published private(set) var isSending = false
    @Published private(set) var lastCheck: Date?
    @Published private(set) var downloadedThisRun = 0
    @Published var hint: String?

    /// 打开 App / 回到前台就自动收（默认开）。
    @Published var autoReceive: Bool {
        didSet { defaults.set(autoReceive, forKey: Keys.autoReceive) }
    }

    /// 收到的图片顺手存进相册（默认开）。
    @Published var saveToPhotos: Bool {
        didSet { defaults.set(saveToPhotos, forKey: Keys.saveToPhotos) }
    }

    // MARK: - Private

    private enum Keys {
        static let autoReceive = "pb.autoReceive"
        static let saveToPhotos = "pb.saveToPhotos"
        static let received = "pb.receivedIDs"
        static let manifest = "pb.inboxManifest"
        static let lastCheck = "pb.inboxLastCheck"
    }

    private let client = TransferClient()
    private let defaults = UserDefaults.standard
    private var receivedIDs: Set<String>
    private var busy = false

    init() {
        let store = UserDefaults.standard
        autoReceive = store.object(forKey: Keys.autoReceive) as? Bool ?? true
        saveToPhotos = store.object(forKey: Keys.saveToPhotos) as? Bool ?? true
        receivedIDs = Set(store.stringArray(forKey: Keys.received) ?? [])
        lastCheck = store.object(forKey: Keys.lastCheck) as? Date
        loadManifest()
    }

    // MARK: - Derived

    var folder: URL {
        let documents = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
        return documents.appendingPathComponent("收到的文件", isDirectory: true)
    }

    var statusText: String {
        if isChecking { return "正在收取…" }
        if isSending { return "正在发送…" }
        guard let lastCheck else { return "还没检查过" }
        let formatter = DateFormatter()
        formatter.dateFormat = "HH:mm"
        return "上次检查 \(formatter.string(from: lastCheck))"
    }

    // MARK: - 收（电脑 → 手机）

    /// - Parameter quiet: 后台定时轮询时为 true，不刷新「没有新文件」之类的提示，避免每几秒闪一下。
    func check(base: URL?, quiet: Bool = false) async {
        guard !busy else { return }
        guard let base else {
            if !quiet { hint = "先填上电脑地址（右上角齿轮）" }
            return
        }

        busy = true
        if !quiet { isChecking = true }
        defer {
            busy = false
            if !quiet { isChecking = false }
        }
        if !quiet { downloadedThisRun = 0 }

        do {
            let remote = try await client.list(base: base)
            let fresh = remote.filter { !receivedIDs.contains($0.id) }
            guard !fresh.isEmpty else {
                lastCheck = Date()
                if !quiet {
                    defaults.set(lastCheck, forKey: Keys.lastCheck)
                    hint = remote.isEmpty ? "电脑那边暂时没有新文件" : "没有新的，已经全收下了"
                }
                return
            }

            downloadedThisRun = 0
            for file in fresh {
                do {
                    let url = try await client.download(file, base: base, folder: folder)
                    let item = InboxItem(
                        id: file.id,
                        name: file.name,
                        size: file.size,
                        date: file.date,
                        kind: file.kind,
                        localURL: url
                    )
                    items.insert(item, at: 0)
                    receivedIDs.insert(file.id)
                    downloadedThisRun += 1
                    if saveToPhotos, file.kind == "image" {
                        await saveImageToAlbum(url: url)
                    }
                } catch {
                    hint = "没收全：\(friendly(error))"
                    break
                }
            }

            lastCheck = Date()
            defaults.set(lastCheck, forKey: Keys.lastCheck)
            defaults.set(Array(receivedIDs), forKey: Keys.received)
            saveManifest()

            if downloadedThisRun > 0 {
                hint = "收到 \(downloadedThisRun) 个文件"
            }
        } catch {
            hint = friendly(error)
        }
    }

    // MARK: - 发（手机 → 电脑）

    func send(urls: [URL], base: URL?) async {
        guard let base else {
            hint = "先填上电脑地址（右上角齿轮）"
            return
        }
        guard !urls.isEmpty else { return }

        isSending = true
        defer { isSending = false }

        var ok = 0
        var failure: String?
        for url in urls {
            let scoped = url.startAccessingSecurityScopedResource()
            defer { if scoped { url.stopAccessingSecurityScopedResource() } }
            do {
                try await client.send(fileURL: url, base: base)
                ok += 1
            } catch {
                failure = friendly(error)
                break
            }
        }

        if let failure {
            hint = ok > 0 ? "发了 \(ok) 个，后面失败了：\(failure)" : "没发出去：\(failure)"
        } else {
            hint = "已经发到电脑：\(ok) 个文件"
        }
    }

    // MARK: - 本地

    func remove(_ item: InboxItem) {
        items.removeAll { $0.id == item.id }
        try? FileManager.default.removeItem(at: item.localURL)
        saveManifest()
    }

    func clearLocal() {
        for item in items {
            try? FileManager.default.removeItem(at: item.localURL)
        }
        items.removeAll()
        saveManifest()
        hint = "本地列表已清空（电脑上的还在）"
    }

    private func loadManifest() {
        guard
            let data = defaults.data(forKey: Keys.manifest),
            let decoded = try? JSONDecoder().decode([InboxItem].self, from: data)
        else {
            return
        }
        items = decoded.filter { FileManager.default.fileExists(atPath: $0.localURL.path) }
    }

    private func saveManifest() {
        guard let data = try? JSONEncoder().encode(items) else { return }
        defaults.set(data, forKey: Keys.manifest)
    }

    // MARK: - 相册

    private func saveImageToAlbum(url: URL) async {
        guard let image = UIImage(contentsOfFile: url.path) else { return }
        let status = await PHPhotoLibrary.requestAuthorization(for: .addOnly)
        guard status == .authorized || status == .limited else { return }
        let library = PHPhotoLibrary.shared()
        do {
            try await library.performChanges {
                PHAssetChangeRequest.creationRequestForAsset(from: image)
            }
        } catch {
            // 存相册失败不该影响文件已经收下来这件事
        }
    }

    // MARK: - Errors

    private func friendly(_ error: Error) -> String {
        if let urlError = error as? URLError {
            switch urlError.code {
            case .cannotConnectToHost:
                return "连不上电脑：确认服务在跑、端口没填错"
            case .timedOut:
                return "连接超时：确认手机和电脑在同一个 Wi-Fi"
            case .cannotFindHost:
                return "找不到这台电脑：地址可能变了"
            case .notConnectedToInternet, .networkConnectionLost:
                return "网络断了：切回同一个 Wi-Fi 再试"
            default:
                return urlError.localizedDescription
            }
        }
        return error.localizedDescription
    }
}
