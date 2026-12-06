import BackgroundTasks
import Foundation
import Photos
import SwiftUI
import UIKit

@MainActor
final class SyncEngine: ObservableObject {

    static let refreshTaskID = "com.aojiuchuan.photobridge.refresh"

    /// 一次最多搬 80 张：首次连接只拿最近的，之后只拿新的，绝不清空相册往电脑上倒。
    static let maxPerSync = 80

    enum Phase: Equatable {
        case idle
        case syncing
        case done
        case failed(String)
    }

    enum Connection: Equatable {
        case unknown
        case ok
        case bad
    }

    enum Reason {
        case manual
        case launch
        case foreground
        case background
        case libraryChange
    }

    struct RecentPhoto: Identifiable {
        let id: String
        let image: UIImage
        let date: Date
    }

    // MARK: - Published state

    @Published var serverText: String {
        didSet { defaults.set(serverText, forKey: Keys.server) }
    }

    @Published var autoSync: Bool {
        didSet {
            defaults.set(autoSync, forKey: Keys.autoSync)
            if autoSync { scheduleBackgroundRefresh() }
        }
    }

    @Published private(set) var phase: Phase = .idle
    @Published private(set) var totalSent: Int
    @Published private(set) var pendingCount: Int = 0
    @Published private(set) var lastSync: Date?
    @Published private(set) var recent: [RecentPhoto] = []
    @Published private(set) var authStatus: PHAuthorizationStatus
    @Published private(set) var connection: Connection = .unknown
    @Published var hint: String?

    // MARK: - Private

    private enum Keys {
        static let server = "pb.server"
        static let autoSync = "pb.autoSync"
        static let sent = "pb.sentOrder"
        static let lastSynced = "pb.lastSyncedAt"
        static let total = "pb.totalSent"
    }

    private let defaults = UserDefaults.standard
    private let uploader = Uploader()
    private var sentOrder: [String]
    private var sentSet: Set<String>
    private var lastSyncedAt: Date
    private var isSyncing = false
    private var observer: PhotoLibraryObserver?
    private var debounce: Task<Void, Never>?
    private var backgroundActivity: UIBackgroundTaskIdentifier = .invalid

    // MARK: - Lifecycle

    init() {
        let store = UserDefaults.standard
        serverText = store.string(forKey: Keys.server) ?? ""
        autoSync = store.object(forKey: Keys.autoSync) as? Bool ?? true
        sentOrder = store.stringArray(forKey: Keys.sent) ?? []
        sentSet = Set(sentOrder)
        lastSyncedAt = store.object(forKey: Keys.lastSynced) as? Date ?? Date(timeIntervalSince1970: 0)
        totalSent = store.integer(forKey: Keys.total)
        authStatus = PhotoLibrary.status
        lastSync = store.object(forKey: "pb.lastSync") as? Date

        registerBackgroundTask()
        startObservingIfAllowed()
    }

    private func registerBackgroundTask() {
        BGTaskScheduler.shared.register(forTaskWithIdentifier: Self.refreshTaskID, using: nil) { [weak self] task in
            guard let refresh = task as? BGAppRefreshTask else {
                task.setTaskCompleted(success: false)
                return
            }
            Task { @MainActor in
                guard let self else {
                    refresh.setTaskCompleted(success: false)
                    return
                }
                let ok = await self.sync(reason: .background)
                refresh.setTaskCompleted(success: ok)
                self.scheduleBackgroundRefresh()
            }
        }
    }

    private func startObservingIfAllowed() {
        guard observer == nil else { return }
        guard authStatus == .authorized || authStatus == .limited else { return }
        let observer = PhotoLibraryObserver { [weak self] in
            Task { @MainActor in
                self?.libraryDidChange()
            }
        }
        PHPhotoLibrary.shared().register(observer)
        self.observer = observer
    }

    func bootstrap() async {
        scheduleBackgroundRefresh()
        guard !serverText.isEmpty, autoSync else { return }
        _ = await sync(reason: .launch)
    }

    func handleScenePhase(_ phase: ScenePhase) {
        switch phase {
        case .active:
            scheduleBackgroundRefresh()
            if autoSync, !serverText.isEmpty {
                Task { _ = await self.sync(reason: .foreground) }
            }
        case .background:
            beginBackgroundGrace()
            scheduleBackgroundRefresh()
        default:
            break
        }
    }

    // MARK: - Derived

    var serverURL: URL? {
        var text = serverText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return nil }
        if !text.contains("://") { text = "http://" + text }
        guard var components = URLComponents(string: text), let host = components.host, !host.isEmpty else {
            return nil
        }
        components.path = ""
        components.query = nil
        components.fragment = nil
        return components.url
    }

    var serverHostText: String {
        guard let url = serverURL, let host = url.host else { return "还没连接电脑" }
        if let port = url.port, port != 80 { return "\(host):\(port)" }
        return "\(host):8787"
    }

    var isConfigured: Bool { serverURL != nil }

    var canReadPhotos: Bool {
        authStatus == .authorized || authStatus == .limited
    }

    var phaseText: String {
        switch phase {
        case .idle:
            if !canReadPhotos { return "先允许访问相册" }
            if !isConfigured { return "先填上电脑地址" }
            return "待命"
        case .syncing:
            return pendingCount > 0 ? "正在推送 \(pendingCount) 张…" : "正在检查…"
        case .done:
            return "已是最新"
        case .failed(let message):
            return message
        }
    }

    var lastSyncText: String {
        guard let lastSync else { return "还没同步过" }
        let formatter = DateFormatter()
        formatter.dateFormat = "HH:mm"
        return "上次同步 \(formatter.string(from: lastSync))"
    }

    // MARK: - Permissions

    func requestAccess() async {
        authStatus = await PhotoLibrary.requestAccess()
        if canReadPhotos {
            startObservingIfAllowed()
            scheduleBackgroundRefresh()
        }
    }

    // MARK: - Sync

    @discardableResult
    func sync(reason: Reason = .manual) async -> Bool {
        guard !isSyncing else { return false }
        guard let base = serverURL else {
            phase = .failed("先填上电脑地址")
            return false
        }
        isSyncing = true
        defer { isSyncing = false }

        if authStatus == .notDetermined {
            await requestAccess()
        }
        guard canReadPhotos else {
            phase = .failed("没有相册权限")
            hint = "去「设置 → 照片桥 → 照片」允许访问相册"
            return false
        }

        if reason == .manual { phase = .syncing }

        do {
            try await uploader.ping(base: base)
            connection = .ok
            hint = nil
        } catch {
            connection = .bad
            phase = .failed(friendly(error))
            return false
        }

        // 永远只看「最近 80 张」这个窗口，再从中挑没推过的。
        // 这样即使重装 App 保留了旧记录、lastSyncedAt 停在很久以前，也不会把整个相册倒上电脑。
        let window = PhotoLibrary.latestImages(limit: Self.maxPerSync)
        let fresh = window.filter { asset in
            guard !sentSet.contains(asset.localIdentifier) else { return false }
            guard let created = asset.creationDate else { return true }
            return created > lastSyncedAt
        }
        pendingCount = fresh.count

        guard !fresh.isEmpty else {
            pendingCount = 0
            phase = .done
            lastSync = Date()
            defaults.set(lastSync, forKey: "pb.lastSync")
            return true
        }

        var sentCount = 0
        var failure: String?

        for asset in fresh {
            let name = PhotoLibrary.originalName(for: asset)
            let full = await PhotoLibrary.jpeg(for: asset, maxPixel: 3072, quality: 0.9)
            let thumb = await PhotoLibrary.jpeg(for: asset, maxPixel: 480, quality: 0.68)

            guard let full, let thumb else { continue }

            let payload = UploadPayload(
                full: full,
                thumb: thumb,
                name: name,
                width: asset.pixelWidth,
                height: asset.pixelHeight
            )

            do {
                _ = try await uploader.upload(payload, base: base)
                markSynced(asset: asset, thumb: thumb)
                sentCount += 1
                connection = .ok
            } catch {
                failure = friendly(error)
                connection = .bad
                break
            }
        }

        pendingCount = 0
        lastSync = Date()
        defaults.set(lastSync, forKey: "pb.lastSync")

        if let failure {
            phase = .failed(failure)
            return false
        }

        phase = .done
        if sentCount > 0 { hint = nil }
        return true
    }

    func testConnection() async {
        guard let base = serverURL else {
            connection = .bad
            hint = "格式不对，例如 192.168.2.200:8787"
            return
        }
        do {
            try await uploader.ping(base: base)
            connection = .ok
            hint = "连接正常，可以开始同步"
        } catch {
            connection = .bad
            hint = friendly(error)
        }
    }

    // MARK: - Helpers

    private func markSynced(asset: PHAsset, thumb: Data) {
        sentSet.insert(asset.localIdentifier)
        sentOrder.append(asset.localIdentifier)
        if sentOrder.count > 1500 {
            let overflow = sentOrder.count - 1500
            for identifier in sentOrder.prefix(overflow) {
                sentSet.remove(identifier)
            }
            sentOrder.removeFirst(overflow)
        }

        if let created = asset.creationDate, created > lastSyncedAt {
            lastSyncedAt = created
        }

        totalSent += 1

        if let image = UIImage(data: thumb) {
            let item = RecentPhoto(
                id: asset.localIdentifier,
                image: image,
                date: asset.creationDate ?? Date()
            )
            recent.insert(item, at: 0)
            if recent.count > 12 { recent.removeLast(recent.count - 12) }
        }

        persist()
    }

    private func persist() {
        defaults.set(sentOrder, forKey: Keys.sent)
        defaults.set(lastSyncedAt, forKey: Keys.lastSynced)
        defaults.set(totalSent, forKey: Keys.total)
    }

    func resetHistory() {
        sentOrder = []
        sentSet = []
        lastSyncedAt = Date(timeIntervalSince1970: 0)
        totalSent = 0
        recent = []
        lastSync = nil
        persist()
        defaults.removeObject(forKey: "pb.lastSync")
        phase = .idle
        hint = "同步记录已清空，下次会把现有照片重新推一遍"
    }

    func libraryDidChange() {
        guard autoSync else { return }
        debounce?.cancel()
        debounce = Task { @MainActor in
            try? await Task.sleep(nanoseconds: 1_500_000_000)
            guard !Task.isCancelled else { return }
            _ = await sync(reason: .libraryChange)
        }
    }

    func scheduleBackgroundRefresh() {
        let request = BGAppRefreshTaskRequest(identifier: Self.refreshTaskID)
        request.earliestBeginDate = Date(timeIntervalSinceNow: 15 * 60)
        do {
            try BGTaskScheduler.shared.submit(request)
        } catch {
            // Simulator / restricted environments refuse this; not fatal.
        }
    }

    private func beginBackgroundGrace() {
        endBackgroundGrace()
        backgroundActivity = UIApplication.shared.beginBackgroundTask(withName: "PhotoBridgeUpload") { [weak self] in
            Task { @MainActor in self?.endBackgroundGrace() }
        }
        Task { @MainActor in
            try? await Task.sleep(nanoseconds: 20_000_000_000)
            self.endBackgroundGrace()
        }
    }

    private func endBackgroundGrace() {
        guard backgroundActivity != .invalid else { return }
        UIApplication.shared.endBackgroundTask(backgroundActivity)
        backgroundActivity = .invalid
    }

    private func friendly(_ error: Error) -> String {
        if let urlError = error as? URLError {
            switch urlError.code {
            case .cannotConnectToHost:
                return "连不上电脑：确认服务在跑、端口没填错"
            case .timedOut:
                return "连接超时：确认 iPad 和电脑在同一个 Wi-Fi"
            case .cannotFindHost:
                return "找不到这台电脑：地址可能变了"
            case .notConnectedToInternet, .networkConnectionLost:
                return "网络断了：切回同一个 Wi-Fi 再试"
            case .appTransportSecurityRequiresSecureConnection:
                return "系统拦了 HTTP 请求：检查 Info.plist 的本地网络例外"
            default:
                return urlError.localizedDescription
            }
        }
        return error.localizedDescription
    }
}
