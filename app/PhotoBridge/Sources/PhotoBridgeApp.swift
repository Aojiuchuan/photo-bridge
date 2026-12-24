import SwiftUI
import UIKit

@main
struct PhotoBridgeApp: App {
    @StateObject private var engine = SyncEngine()
    @StateObject private var inbox = InboxStore()
    @Environment(\.scenePhase) private var scenePhase
    @State private var receiveLoop: Task<Void, Never>?

    var body: some Scene {
        WindowGroup {
            ContentView()
                .environmentObject(engine)
                .environmentObject(inbox)
                .preferredColorScheme(.dark)
                .tint(Theme.accent)
                .task {
                    await startUp()
                    startReceiveLoop()
                }
                .onChange(of: scenePhase) { phase in
                    engine.handleScenePhase(phase)
                    if phase == .active {
                        Task { await receiveIfNeeded() }
                        startReceiveLoop()
                    } else {
                        stopReceiveLoop()
                    }
                }
                .onChange(of: inbox.autoReceive) { enabled in
                    if enabled, scenePhase == .active {
                        Task { await receiveIfNeeded() }
                        startReceiveLoop()
                    } else if !enabled {
                        stopReceiveLoop()
                    }
                }
                .onDisappear {
                    stopReceiveLoop()
                }
        }
    }

    /// 打开 App：先把新照片推上去，再把电脑发来的文件收下来。
    @MainActor
    private func startUp() async {
        await engine.bootstrap()
        if inbox.autoReceive {
            await inbox.check(base: engine.serverURL)
        }
    }

    /// 切回前台：同样顺手收一遍（开关在「接收文件」页里）。
    @MainActor
    private func receiveIfNeeded(quiet: Bool = false) async {
        guard inbox.autoReceive else { return }
        await inbox.check(base: engine.serverURL, quiet: quiet)
    }

    /// App 停留在前台时也要能收到电脑发来的文件：每 3 秒检查一次，
    /// 退到后台、页面消失或关掉自动收取就取消，省电也不做无用请求。
    @MainActor
    private func startReceiveLoop() {
        receiveLoop?.cancel()
        receiveLoop = nil
        guard scenePhase == .active, inbox.autoReceive else { return }
        receiveLoop = Task { @MainActor in
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 3_000_000_000)
                if Task.isCancelled { break }
                await receiveIfNeeded(quiet: true)
            }
        }
    }

    @MainActor
    private func stopReceiveLoop() {
        receiveLoop?.cancel()
        receiveLoop = nil
    }
}
