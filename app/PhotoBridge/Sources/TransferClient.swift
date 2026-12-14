import Foundation
import UniformTypeIdentifiers

/// 电脑端 /api/files 返回的一条文件记录（互传通道，不是照片缓存）。
struct RemoteFile: Identifiable, Decodable, Hashable {
    let id: String
    let name: String
    let mime: String
    let size: Int
    let from: String
    let ts: Double
    let kind: String

    var date: Date { Date(timeIntervalSince1970: ts / 1000) }
}

private struct FileListPayload: Decodable {
    let ok: Bool
    let items: [RemoteFile]
}

private struct SendPayload: Decodable {
    let ok: Bool
    let duplicate: Bool?
}

enum TransferError: LocalizedError {
    case badURL
    case badResponse
    case http(Int, String?)

    var errorDescription: String? {
        switch self {
        case .badURL:
            return "电脑地址格式不对"
        case .badResponse:
            return "电脑返回的内容看不懂（版本对不上？）"
        case .http(let code, let message):
            if let message, !message.isEmpty { return message }
            return "电脑返回了 HTTP \(code)"
        }
    }
}

/// 互传接口的客户端：列文件、下载、上传任意文件。
/// 和照片通道（/api/upload）共用同一台电脑、同一个端口，但走 /api/files 与 /api/send。
struct TransferClient {

    private let session: URLSession

    init() {
        let config = URLSessionConfiguration.default
        config.timeoutIntervalForRequest = 30
        config.timeoutIntervalForResource = 3600
        config.waitsForConnectivity = true
        config.allowsExpensiveNetworkAccess = true
        config.httpMaximumConnectionsPerHost = 1
        session = URLSession(configuration: config)
    }

    /// 电脑发到手机的文件（from=pc）。
    func list(base: URL) async throws -> [RemoteFile] {
        guard
            var components = URLComponents(url: base.appendingPathComponent("api/files"), resolvingAgainstBaseURL: false)
        else {
            throw TransferError.badURL
        }
        components.queryItems = [URLQueryItem(name: "from", value: "pc")]
        guard let url = components.url else { throw TransferError.badURL }

        var request = URLRequest(url: url)
        request.cachePolicy = .reloadIgnoringLocalCacheData
        request.timeoutInterval = 10

        let (data, response) = try await session.data(for: request)
        guard let http = response as? HTTPURLResponse else { throw TransferError.badResponse }
        guard http.statusCode == 200 else { throw TransferError.http(http.statusCode, nil) }
        guard let payload = try? JSONDecoder().decode(FileListPayload.self, from: data) else {
            throw TransferError.badResponse
        }
        return payload.items
    }

    /// 下载到指定目录，返回落地后的文件位置。
    func download(_ file: RemoteFile, base: URL, folder: URL) async throws -> URL {
        let url = base.appendingPathComponent("api/files/\(file.id)/dl")
        var request = URLRequest(url: url)
        request.timeoutInterval = 3600
        request.cachePolicy = .reloadIgnoringLocalCacheData

        let (tempURL, response) = try await session.download(for: request)
        guard let http = response as? HTTPURLResponse else {
            try? FileManager.default.removeItem(at: tempURL)
            throw TransferError.badResponse
        }
        guard http.statusCode == 200 else {
            try? FileManager.default.removeItem(at: tempURL)
            throw TransferError.http(http.statusCode, nil)
        }

        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let destination = Self.uniqueDestination(in: folder, name: file.name)
        do {
            try FileManager.default.moveItem(at: tempURL, to: destination)
        } catch {
            try? FileManager.default.removeItem(at: tempURL)
            throw error
        }
        return destination
    }

    /// 手机 → 电脑：任意文件（不限于照片），流式上传，不整块进内存。
    func send(fileURL: URL, base: URL) async throws {
        guard
            var components = URLComponents(url: base.appendingPathComponent("api/send"), resolvingAgainstBaseURL: false)
        else {
            throw TransferError.badURL
        }
        let name = fileURL.lastPathComponent
        let mime = Self.mimeType(for: fileURL)
        components.queryItems = [
            URLQueryItem(name: "name", value: name),
            URLQueryItem(name: "type", value: mime),
            URLQueryItem(name: "from", value: "phone"),
        ]
        guard let url = components.url else { throw TransferError.badURL }

        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue(mime, forHTTPHeaderField: "Content-Type")
        request.timeoutInterval = 3600
        request.cachePolicy = .reloadIgnoringLocalCacheData

        let (data, response) = try await session.upload(for: request, fromFile: fileURL)
        guard let http = response as? HTTPURLResponse else { throw TransferError.badResponse }
        guard (200..<300).contains(http.statusCode) else {
            var message: String?
            if let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
               let text = object["error"] as? String {
                message = text
            }
            throw TransferError.http(http.statusCode, message)
        }
        if let payload = try? JSONDecoder().decode(SendPayload.self, from: data), payload.ok == false {
            throw TransferError.badResponse
        }
    }

    // MARK: - Helpers

    static func mimeType(for url: URL) -> String {
        if let type = UTType(filenameExtension: url.pathExtension), let mime = type.preferredMIMEType {
            return mime
        }
        return "application/octet-stream"
    }

    static func uniqueDestination(in folder: URL, name: String) -> URL {
        let clean = name.replacingOccurrences(of: "/", with: "-").replacingOccurrences(of: ":", with: "-")
        let safeName = clean.isEmpty ? "file" : clean
        var candidate = folder.appendingPathComponent(safeName)
        guard FileManager.default.fileExists(atPath: candidate.path) else { return candidate }

        let base = (safeName as NSString).deletingPathExtension
        let ext = (safeName as NSString).pathExtension
        var index = 2
        while FileManager.default.fileExists(atPath: candidate.path) {
            let composed = ext.isEmpty ? "\(base)-\(index)" : "\(base)-\(index).\(ext)"
            candidate = folder.appendingPathComponent(composed)
            index += 1
            if index > 999 { break }
        }
        return candidate
    }
}
