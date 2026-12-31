import Foundation
import SwiftUI

private final class NoRedirects: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest,
                    completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

@MainActor
final class Desk: ObservableObject {
    @Published private(set) var schedule: CheckIns?
    @Published private(set) var calls: [ReminderList.Call] = []
    @Published private(set) var busy = false
    @Published var message: String?
    private var credential = ""
    private var generation = UUID()
    private let endpoint = URL(string: "https://matthew-fugett-portfolio-new-projec.vercel.app/api/desk")!
    private let session = URLSession(configuration: .ephemeral, delegate: NoRedirects(), delegateQueue: nil)

    func lock() {
        generation = UUID()
        credential = ""
        schedule = nil
        calls = []
        message = nil
        busy = false
    }

    private func send<T: Decodable>(_ action: String, _ fields: [String: Any] = [:]) async throws -> T {
        let token = generation
        var request = URLRequest(url: endpoint, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 65)
        request.httpMethod = "POST"
        request.setValue("Bearer " + credential, forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        var body = fields
        body["action"] = action
        request.httpBody = try JSONSerialization.data(withJSONObject: body)
        let (data, response) = try await session.data(for: request)
        guard token == generation else { throw CancellationError() }
        guard let result = response as? HTTPURLResponse, result.statusCode == 200 else {
            if (response as? HTTPURLResponse)?.statusCode == 401 {
                lock()
                message = "Check your AEGIS dashboard key."
            } else if let error = try? JSONDecoder().decode([String: String].self, from: data) {
                message = error["error"]
            }
            throw URLError(.badServerResponse)
        }
        return try JSONDecoder().decode(T.self, from: data)
    }

    func run(_ action: String = "checkin-list", fields: [String: Any] = [:], key: String? = nil) async {
        guard !busy else { return }
        let token = generation
        if let key { credential = key.trimmingCharacters(in: .whitespacesAndNewlines) }
        busy = true
        message = nil
        defer { if token == generation { busy = false } }
        do {
            if action == "appointment-add" {
                let receipt: Receipt = try await send(action, fields)
                message = receipt.message
            } else if action == "reminder-cancel" {
                let updated: ReminderList = try await send(action, fields)
                calls = updated.items
                message = "Reminder canceled. Any calendar event stays in place."
                return
            } else {
                schedule = try await send(action, fields)
                if action != "checkin-list" { message = "Updated. Review the next text time in your schedule." }
            }
            let list: ReminderList = try await send("reminder-list")
            calls = list.items
        } catch {
            if token == generation {
                message = message ?? "Couldn’t verify the result. Refresh your schedule before retrying."
                if schedule == nil { credential = "" }
            }
        }
    }
}
