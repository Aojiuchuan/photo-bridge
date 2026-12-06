import Foundation

struct UploadPayload {
    let full: Data
    let thumb: Data
    let name: String
    let width: Int
    let height: Int
}

enum UploadError: LocalizedError {
    case badURL
    case notTheBridge
    case http(Int)
    case serverMessage(String)

    var errorDescription: String? {
        switch self {
        case .badURL:
            return "地址格式不对"
        case .notTheBridge:
            return "这个地址上不是「照片桥」服务"
        case .http(let code):
            return "电脑返回了 HTTP \(code)"
        case .serverMessage(let message):
            return message
        }
    }
}

/// Talks to the desktop receiver. Nothing is written to the PC's disk:
/// the server keeps bytes in memory only, and serves them with `no-store`.
struct Uploader {

    private let session: URLSession

    init() {
        let config = URLSessionConfiguration.default
        config.timeoutIntervalForRequest = 30
        config.timeoutIntervalForResource = 180
        config.waitsForConnectivity = true
        config.allowsExpensiveNetworkAccess = true
        config.httpMaximumConnectionsPerHost = 1
        session = URLSession(configuration: config)
    }

    func ping(base: URL) async throws {
        var request = URLRequest(url: base.appendingPathComponent("api/ping"))
        request.timeoutInterval = 6
        request.cachePolicy = .reloadIgnoringLocalCacheData

        let (data, response) = try await session.data(for: request)
        guard let http = response as? HTTPURLResponse else { throw UploadError.badURL }
        guard http.statusCode == 200 else { throw UploadError.http(http.statusCode) }
        guard
            let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
            object["app"] as? String == "photo-bridge"
        else {
            throw UploadError.notTheBridge
        }
    }

    /// Returns true when the PC already had this exact photo (server-side dedupe).
    func upload(_ payload: UploadPayload, base: URL) async throws -> Bool {
        let boundary = "----PhotoBridge\(UUID().uuidString)"
        var body = Data()

        func text(_ value: String) {
            body.append(Data(value.utf8))
        }

        text("--\(boundary)\r\n")
        text("Content-Disposition: form-data; name=\"file\"; filename=\"\(payload.name)\"\r\n")
        text("Content-Type: image/jpeg\r\n\r\n")
        body.append(payload.full)
        text("\r\n--\(boundary)\r\n")
        text("Content-Disposition: form-data; name=\"thumb\"; filename=\"thumb.jpg\"\r\n")
        text("Content-Type: image/jpeg\r\n\r\n")
        body.append(payload.thumb)
        text("\r\n--\(boundary)--\r\n")

        guard var components = URLComponents(url: base.appendingPathComponent("api/upload"), resolvingAgainstBaseURL: false) else {
            throw UploadError.badURL
        }
        components.queryItems = [
            URLQueryItem(name: "name", value: payload.name),
            URLQueryItem(name: "w", value: String(payload.width)),
            URLQueryItem(name: "h", value: String(payload.height)),
            URLQueryItem(name: "source", value: "app"),
        ]
        guard let url = components.url else { throw UploadError.badURL }

        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("multipart/form-data; boundary=\(boundary)", forHTTPHeaderField: "Content-Type")
        request.timeoutInterval = 120

        let (data, response) = try await session.upload(for: request, from: body)
        guard let http = response as? HTTPURLResponse else { throw UploadError.badURL }

        guard (200..<300).contains(http.statusCode) else {
            if
                let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                let message = object["error"] as? String
            {
                throw UploadError.serverMessage(message)
            }
            throw UploadError.http(http.statusCode)
        }

        let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
        return object?["duplicate"] as? Bool ?? false
    }
}
