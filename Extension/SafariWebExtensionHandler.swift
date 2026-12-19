import Foundation
import SafariServices
import Security
import UIKit
import Vision

/// Native side of the Safari Web Extension.
/// Messages come from background.js / popup.js through
/// `browser.runtime.sendNativeMessage("application.id", payload)`.
/// Supported types:
///   ping                      -> { ok, version, platform }
///   ocr { image, languages }  -> { lines: [{ text, confidence, x, y, w, h }], width, height }
///   keychain.set { account, value }   -> { ok }
///   keychain.get { account }          -> { value }
///   keychain.delete { account }       -> { ok }
///   keychain.list                     -> { accounts: [String] }
///   uploadLog { topic, body, title }  -> { ok, status } (native POST avoids browser Origin blocks)
final class SafariWebExtensionHandler: NSObject, NSExtensionRequestHandling {
    private let keychainService = "com.mangatranslator.ios.keys"

    private var appVersion: String {
        Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "0.0.0"
    }

    func beginRequest(with context: NSExtensionContext) {
        guard let item = context.inputItems.first as? NSExtensionItem,
              let message = item.userInfo?[SFExtensionMessageKey] as? [String: Any],
              let type = message["type"] as? String else {
            respond(context, ["error": "bad-request"])
            return
        }
        switch type {
        case "ping":
            respond(context, ["ok": true, "version": appVersion, "platform": "ios"])
        case "ocr":
            handleOCR(message, context)
        case "keychain.set":
            handleKeychainSet(message, context)
        case "keychain.get":
            handleKeychainGet(message, context)
        case "keychain.delete":
            handleKeychainDelete(message, context)
        case "keychain.list":
            handleKeychainList(context)
        case "uploadLog":
            handleUploadLog(message, context)
        default:
            respond(context, ["error": "unknown-message", "type": type])
        }
    }

    private func respond(_ context: NSExtensionContext, _ payload: [String: Any]) {
        let response = NSExtensionItem()
        response.userInfo = [SFExtensionMessageKey: payload]
        context.completeRequest(returningItems: [response], completionHandler: nil)
    }

    // MARK: - Diagnostic log upload

    /// Safari extension pages send an Origin header that ntfy.sh rejects with
    /// HTTP 403, so automatic logs never reached the maintainer. Posting from
    /// the native handler via URLSession sends no browser Origin and works.
    private func handleUploadLog(_ message: [String: Any], _ context: NSExtensionContext) {
        guard let topic = message["topic"] as? String,
              topic.range(of: "^[A-Za-z0-9_-]{8,64}$", options: .regularExpression) != nil,
              let body = message["body"] as? String,
              !body.isEmpty,
              let url = URL(string: "https://ntfy.sh/" + topic) else {
            respond(context, ["error": "bad-upload-log"])
            return
        }
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.timeoutInterval = 18
        request.setValue("text/plain; charset=utf-8", forHTTPHeaderField: "Content-Type")
        if let title = message["title"] as? String, !title.isEmpty {
            request.setValue(title, forHTTPHeaderField: "Title")
        }
        request.httpBody = String(body.prefix(60_000)).data(using: .utf8)
        URLSession.shared.dataTask(with: request) { _, response, error in
            if let error = error {
                DispatchQueue.main.async {
                    self.respond(context, ["error": "upload-failed: " + error.localizedDescription])
                }
                return
            }
            let status = (response as? HTTPURLResponse)?.statusCode ?? 0
            DispatchQueue.main.async {
                if status >= 200 && status < 300 {
                    self.respond(context, ["ok": true, "status": status])
                } else {
                    self.respond(context, ["error": "ntfy-http", "status": status])
                }
            }
        }.resume()
    }

    // MARK: - Vision OCR

    private func handleOCR(_ message: [String: Any], _ context: NSExtensionContext) {
        guard let base64 = message["image"] as? String else {
            respond(context, ["error": "bad-image"])
            return
        }
        let cleaned = base64
            .replacingOccurrences(of: "\n", with: "")
            .replacingOccurrences(of: "\r", with: "")
        guard let data = Data(base64Encoded: cleaned, options: .ignoreUnknownCharacters),
              let image = UIImage(data: data) else {
            respond(context, ["error": "bad-image"])
            return
        }
        let languages = message["languages"] as? [String] ?? []
        DispatchQueue.global(qos: .userInitiated).async {
            let payload = Self.recognizeText(in: image, languages: languages)
            DispatchQueue.main.async {
                self.respond(context, payload)
            }
        }
    }

    private static func performRecognition(cgImage: CGImage,
                                            orientation: CGImagePropertyOrientation,
                                            languages: [String],
                                            autoDetect: Bool,
                                            correction: Bool) -> [VNRecognizedTextObservation]? {
        let request = VNRecognizeTextRequest()
        request.recognitionLevel = .accurate
        request.usesLanguageCorrection = correction
        request.minimumTextHeight = 0.0
        if autoDetect || languages.isEmpty {
            request.automaticallyDetectsLanguage = true
        } else {
            request.automaticallyDetectsLanguage = false
            request.recognitionLanguages = languages
        }
        let handler = VNImageRequestHandler(cgImage: cgImage, orientation: orientation, options: [:])
        do {
            try handler.perform([request])
            return request.results ?? []
        } catch {
            return nil
        }
    }

    private static func recognizeText(in image: UIImage, languages: [String]) -> [String: Any] {
        guard let cgImage = image.cgImage else {
            return ["error": "bad-image"]
        }
        let orientation = CGImagePropertyOrientation(image.imageOrientation)
        let probe = VNRecognizeTextRequest()
        let supported = (try? probe.supportedRecognitionLanguages()) ?? []
        let wanted = languages.filter { supported.contains($0) }
        var observations: [VNRecognizedTextObservation] = []
        var performed = false
        if !wanted.isEmpty {
            if let first = performRecognition(cgImage: cgImage, orientation: orientation,
                                              languages: wanted, autoDetect: false, correction: true) {
                observations = first
                performed = true
            }
        }
        if observations.isEmpty {
            // Empty result often means the language hint did not match the page
            // (e.g. site declares Japanese but the chapter is English) or the
            // stylised lettering fought language correction. Retry once with
            // automatic detection and correction off.
            if let fallback = performRecognition(cgImage: cgImage, orientation: orientation,
                                                 languages: [], autoDetect: true, correction: false) {
                observations = fallback
                performed = true
            }
        }
        if !performed {
            return ["error": "ocr-failed"]
        }
        return encode(observations: observations, width: cgImage.width, height: cgImage.height)
    }

    private static func encode(observations: [VNRecognizedTextObservation], width: Int, height: Int) -> [String: Any] {
        var lines: [[String: Any]] = []
        lines.reserveCapacity(observations.count)
        for observation in observations {
            guard let candidate = observation.topCandidates(1).first else { continue }
            let box = observation.boundingBox
            // Vision uses a bottom-left origin; the extension uses top-left.
            let x = Double(box.origin.x)
            let y = Double(1.0 - box.origin.y - box.height)
            let w = Double(box.width)
            let h = Double(box.height)
            lines.append([
                "text": candidate.string,
                "confidence": Double(candidate.confidence),
                "x": x,
                "y": y,
                "w": w,
                "h": h
            ])
        }
        return ["lines": lines, "width": width, "height": height]
    }

    // MARK: - Keychain

    private func baseQuery(account: String) -> [String: Any] {
        return [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: keychainService,
            kSecAttrAccount as String: account
        ]
    }

    private func handleKeychainSet(_ message: [String: Any], _ context: NSExtensionContext) {
        guard let account = message["account"] as? String, !account.isEmpty,
              let value = message["value"] as? String else {
            respond(context, ["error": "bad-keychain-request"])
            return
        }
        let data = Data(value.utf8)
        let query = baseQuery(account: account)
        let attributes: [String: Any] = [kSecValueData as String: data]
        var status = SecItemUpdate(query as CFDictionary, attributes as CFDictionary)
        if status == errSecItemNotFound {
            var add = query
            add[kSecValueData as String] = data
            add[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
            status = SecItemAdd(add as CFDictionary, nil)
        }
        if status == errSecSuccess {
            respond(context, ["ok": true])
        } else {
            respond(context, ["error": "keychain-set-failed", "status": Int(status)])
        }
    }

    private func handleKeychainGet(_ message: [String: Any], _ context: NSExtensionContext) {
        guard let account = message["account"] as? String, !account.isEmpty else {
            respond(context, ["error": "bad-keychain-request"])
            return
        }
        var query = baseQuery(account: account)
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        if status == errSecSuccess, let data = item as? Data, let value = String(data: data, encoding: .utf8) {
            respond(context, ["value": value])
        } else if status == errSecItemNotFound {
            respond(context, ["value": NSNull()])
        } else {
            respond(context, ["error": "keychain-get-failed", "status": Int(status)])
        }
    }

    private func handleKeychainDelete(_ message: [String: Any], _ context: NSExtensionContext) {
        guard let account = message["account"] as? String, !account.isEmpty else {
            respond(context, ["error": "bad-keychain-request"])
            return
        }
        let status = SecItemDelete(baseQuery(account: account) as CFDictionary)
        if status == errSecSuccess || status == errSecItemNotFound {
            respond(context, ["ok": true])
        } else {
            respond(context, ["error": "keychain-delete-failed", "status": Int(status)])
        }
    }

    private func handleKeychainList(_ context: NSExtensionContext) {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: keychainService,
            kSecReturnAttributes as String: true,
            kSecMatchLimit as String: kSecMatchLimitAll
        ]
        var items: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &items)
        if status == errSecItemNotFound {
            respond(context, ["accounts": [String]()])
            return
        }
        guard status == errSecSuccess, let rows = items as? [[String: Any]] else {
            respond(context, ["error": "keychain-list-failed", "status": Int(status)])
            return
        }
        let accounts = rows.compactMap { $0[kSecAttrAccount as String] as? String }
        respond(context, ["accounts": accounts])
    }
}

private extension CGImagePropertyOrientation {
    init(_ orientation: UIImage.Orientation) {
        switch orientation {
        case .up: self = .up
        case .upMirrored: self = .upMirrored
        case .down: self = .down
        case .downMirrored: self = .downMirrored
        case .left: self = .left
        case .leftMirrored: self = .leftMirrored
        case .right: self = .right
        case .rightMirrored: self = .rightMirrored
        @unknown default: self = .up
        }
    }
}
