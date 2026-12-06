import SwiftUI
import UIKit

@main
struct PhotoBridgeApp: App {
    @StateObject private var engine = SyncEngine()
    @Environment(\.scenePhase) private var scenePhase

    var body: some Scene {
        WindowGroup {
            ContentView()
                .environmentObject(engine)
                .preferredColorScheme(.dark)
                .tint(Theme.accent)
                .task {
                    await engine.bootstrap()
                }
                .onChange(of: scenePhase) { phase in
                    engine.handleScenePhase(phase)
                }
        }
    }
}
