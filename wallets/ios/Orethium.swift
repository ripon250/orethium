import UIKit
import WebKit
import Security
import LocalAuthentication

@main
final class AppDelegate: UIResponder, UIApplicationDelegate {
    var window: UIWindow?
    private let controller = WalletController()

    func application(_ application: UIApplication,
                     didFinishLaunchingWithOptions options: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        let main = UIWindow(frame: UIScreen.main.bounds)
        main.rootViewController = controller
        main.makeKeyAndVisible()
        window = main
        return true
    }

    func applicationWillResignActive(_ application: UIApplication) {
        controller.hideWallet()
    }

    func applicationDidBecomeActive(_ application: UIApplication) {
        controller.revealWallet()
    }

    func applicationDidEnterBackground(_ application: UIApplication) {
        controller.resetAuthentication()
    }
}

final class WalletController: UIViewController, WKNavigationDelegate {
    private var web: WKWebView!
    private let privacy = UIView()
    private let unlock = UIButton(type: .system)
    private var challenge: LAContext?
    private var hasAccess = false
    private let bridge = WalletBridge()
    private var index: URL?

    override var preferredStatusBarStyle: UIStatusBarStyle { .lightContent }
    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = UIColor(red: 0.047, green: 0.047, blue: 0.098, alpha: 1)
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.preferences.javaScriptCanOpenWindowsAutomatically = false
        config.userContentController.addScriptMessageHandler(bridge, contentWorld: .page, name: "oth")
        web = WKWebView(frame: .zero, configuration: config)
        web.isHidden = true
        web.navigationDelegate = self
        web.isOpaque = false
        web.backgroundColor = view.backgroundColor
        web.scrollView.backgroundColor = view.backgroundColor
        web.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(web)
        NSLayoutConstraint.activate([
            web.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            web.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            web.topAnchor.constraint(equalTo: view.topAnchor),
            web.bottomAnchor.constraint(equalTo: view.bottomAnchor)
        ])
        privacy.backgroundColor = view.backgroundColor
        privacy.frame = view.bounds
        privacy.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        privacy.isHidden = false
        unlock.setTitle("UNLOCK ORETHIUM", for: .normal)
        unlock.setTitleColor(.black, for: .normal)
        unlock.titleLabel?.font = .monospacedSystemFont(ofSize: 15, weight: .medium)
        unlock.backgroundColor = UIColor(red: 1, green: 0.8, blue: 0.42, alpha: 1)
        unlock.layer.cornerRadius = 14
        unlock.translatesAutoresizingMaskIntoConstraints = false
        unlock.addTarget(self, action: #selector(authenticate), for: .touchUpInside)
        privacy.addSubview(unlock)
        NSLayoutConstraint.activate([
            unlock.centerXAnchor.constraint(equalTo: privacy.centerXAnchor),
            unlock.centerYAnchor.constraint(equalTo: privacy.centerYAnchor),
            unlock.heightAnchor.constraint(equalToConstant: 54),
            unlock.widthAnchor.constraint(equalToConstant: 225)
        ])
        view.addSubview(privacy)
        guard let url = Bundle.main.url(forResource: "index", withExtension: "html", subdirectory: "ui") else {
            assertionFailure("The local wallet UI folder is missing from Copy Bundle Resources")
            return
        }
        index = url
        web.loadFileURL(url, allowingReadAccessTo: url.deletingLastPathComponent())
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        let url = action.request.url
        let local = url?.isFileURL == true && url?.standardizedFileURL == index?.standardizedFileURL
        decisionHandler(local && action.targetFrame?.isMainFrame == true ? .allow : .cancel)
    }

    func hideWallet() {
        guard isViewLoaded else { return }
        privacy.isHidden = false
        web.isHidden = true
        web.endEditing(true)
        web.evaluateJavaScript("window.othLock && window.othLock()", completionHandler: nil)
    }
    func revealWallet() {
        guard isViewLoaded else { return }
        privacy.isHidden = hasAccess
        web.isHidden = !hasAccess
    }
    func resetAuthentication() {
        hasAccess = false
        challenge?.invalidate()
        challenge = nil
        unlock.isEnabled = true
        hideWallet()
    }
    @objc private func authenticate() {
        guard challenge == nil, !hasAccess else { return }
        let context = LAContext()
        var error: NSError?
        guard context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &error) else {
            unlock.setTitle("SET A DEVICE PASSCODE", for: .normal)
            return
        }
        unlock.isEnabled = false
        challenge = context
        context.evaluatePolicy(.deviceOwnerAuthentication,
            localizedReason: "Open your local Orethium wallet") { [weak self] authorized, _ in
            DispatchQueue.main.async {
                guard let self = self, self.challenge === context else { return }
                self.challenge = nil
                self.unlock.isEnabled = true
                self.hasAccess = authorized && UIApplication.shared.applicationState != .background
                if UIApplication.shared.applicationState == .active { self.revealWallet() }
            }
        }
    }
}

final class WalletBridge: NSObject, WKScriptMessageHandlerWithReply {
    private func canonical(_ value: String?, bytes: Int) -> Bool {
        guard let encoded = value, let data = Data(base64Encoded: encoded) else { return false }
        return data.count == bytes && data.base64EncodedString() == encoded
    }
    private var lookup: [String: Any] {
        [kSecClass as String: kSecClassGenericPassword,
         kSecAttrService as String: Bundle.main.bundleIdentifier ?? "dev.orethium.localwallet",
         kSecAttrAccount as String: "encrypted-oth-v1",
         kSecAttrSynchronizable as String: false]
    }

    func userContentController(_ userContentController: WKUserContentController,
                               didReceive message: WKScriptMessage,
                               replyHandler: @escaping (Any?, String?) -> Void) {
        guard message.frameInfo.isMainFrame, message.frameInfo.request.url?.isFileURL == true,
              let fields = message.body as? [String: String],
              let command = fields["op"] else {
            replyHandler(nil, "Local wallet only")
            return
        }
        var query = lookup
        switch command {
        case "load":
            query[kSecReturnData as String] = true
            query[kSecMatchLimit as String] = kSecMatchLimitOne
            var value: CFTypeRef?
            let status = SecItemCopyMatching(query as CFDictionary, &value)
            if status == errSecItemNotFound {
                replyHandler("", nil)
            } else if status == errSecSuccess, let data = value as? Data,
                      let text = String(data: data, encoding: .utf8) {
                replyHandler(text, nil)
            } else { replyHandler(nil, "Unlock the device to open your vault") }
        case "save":
            let sealedLengths = ["OTH-LOCAL-2-4": 120, "OTH-LOCAL-2-3": 96, "OTH-LOCAL-1": 48]
            guard let text = fields["text"], text.utf8.count <= 512,
                  let data = text.data(using: .utf8),
                  let item = (try? JSONSerialization.jsonObject(with: data)) as? [String: String],
                  item.count == 5, let format = item["format"], let sealed = sealedLengths[format],
                  let address = item["address"], address.utf8.count == 61,
                  address.range(of: "^OTH[A-Za-z2-7]{58}$", options: .regularExpression) != nil,
                  canonical(item["iv"], bytes: 12), canonical(item["salt"], bytes: 16),
                  canonical(item["data"], bytes: sealed) else {
                replyHandler(nil, "Invalid encrypted backup")
                return
            }
            query[kSecValueData as String] = data
            query[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
            // Add only. A second install cannot silently overwrite a surviving vault.
            replyHandler(SecItemAdd(query as CFDictionary, nil) == errSecSuccess, nil)
        case "copy":
            guard let text = fields["text"], text.utf8.count <= 65536 else {
                replyHandler(nil, "Copy failed")
                return
            }
            UIPasteboard.general.setItems([["public.utf8-plain-text": text]],
                options: [.localOnly: true, .expirationDate: Date().addingTimeInterval(120)])
            replyHandler(true, nil)
        default:
            replyHandler(nil, "Unsupported request")
        }
    }
}
