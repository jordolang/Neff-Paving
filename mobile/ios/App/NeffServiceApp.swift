import SwiftUI
import GoogleSignIn

@main
struct NeffServiceApp: App {
    @UIApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate
    @StateObject private var session = Session()
    @StateObject private var tracker = LocationTracker.shared
    @StateObject private var uploader = MediaUploader.shared
    @StateObject private var push = PushNotifications.shared

    var body: some Scene {
        WindowGroup {
            AppRootView()
                .environmentObject(session)
                .environmentObject(tracker)
                .environmentObject(uploader)
                .environmentObject(push)
                .tint(Theme.current.primary)
                .onOpenURL { url in _ = GIDSignIn.sharedInstance.handle(url) }
        }
    }
}

final class AppDelegate: NSObject, UIApplicationDelegate {
    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        if let clientID = AppConfig.current.googleClientID {
            GIDSignIn.sharedInstance.configuration = GIDConfiguration(clientID: clientID)
        }
        // Relaunched in the background by a location event while clocked in: resume tracking
        // immediately; Session.bootstrap will confirm with the server.
        if launchOptions?[.location] != nil || LocationTracker.shared.wasTrackingBeforeLaunch {
            Task { @MainActor in LocationTracker.shared.start(pingIntervalSeconds: nil) }
        }
        return true
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        Task { @MainActor in PushNotifications.shared.didRegister(tokenData: deviceToken) }
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
        print("APNs registration failed: \(error.localizedDescription)")
    }
}

struct AppRootView: View {
    @EnvironmentObject private var session: Session
    /// Keeps the splash up for a moment on a fast cold launch so it reads as a screen, not a flicker.
    @State private var splashHeld = true

    var body: some View {
        Group {
            if splashHeld || session.phase == .launching {
                SplashView()
            } else if session.phase == .signedOut {
                AuthView()
            } else {
                MainTabView()
            }
        }
        .task { await session.bootstrap() }
        .task {
            try? await Task.sleep(for: .seconds(SplashView.minimumDuration))
            splashHeld = false
        }
        .animation(.easeInOut(duration: 0.35), value: session.phase)
        .animation(.easeInOut(duration: 0.35), value: splashHeld)
    }
}
