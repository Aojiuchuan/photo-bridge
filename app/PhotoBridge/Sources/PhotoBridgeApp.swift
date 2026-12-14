import SwiftUI
import UIKit

@main
struct PhotoBridgeApp: App {
    @StateObject private var engine = SyncEngine()
    @StateObject private var inbox = InboxStore()
    @Environment(\.scenePhase) private var scenePhase

    var body: some Scene {
        WindowGroup {
            ContentView()
                .environmentObject(engine)
                .environmentObject(inbox)
                .preferredColorScheme(.dark)
                .tint(Theme.accent)
                .task {
                    await startUp()
                }
                .onChange(of: scenePhase) { phase in
                    engine.handleScenePhase(phase)
                    if phase == .active {
                        Task { await receiveIfNeeded() }
                    }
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
    private func receiveIfNeeded() async {
        guard inbox.autoReceive else { return }
        await inbox.check(base: engine.serverURL)
    }
}
