import Foundation
import EventKit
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

    // Compare the server-verified Google UID and instant locally. Never upload
    // iPhone calendar content or make a separate iCloud copy.
    func checkCalendar(_ call: ReminderList.Call) async {
        guard !busy, let start = call.appointmentStart else { return }
        let token = generation
        busy = true
        message = nil
        defer { if generation == token { busy = false } }
        do {
            let check: CalendarCheck = try await send("appointment-verify", ["id": call.id])
            guard check.verified, check.start == start else {
                message = check.message
                return
            }
            guard let uid = check.uid, !uid.isEmpty else {
                message = check.message + " Check Apple Calendar manually. No event identifier was available."
                return
            }
            let store = EKEventStore()
            let allowed = (try? await store.requestFullAccessToEvents()) == true
            guard generation == token else { return }
            guard allowed else {
                message = check.message + " Apple Calendar access is off. Check the event in Calendar."
                return
            }
            let date = Date(timeIntervalSince1970: Double(start) / 1000)
            let range = store.predicateForEvents(withStart: date.addingTimeInterval(-60),
                                                 end: date.addingTimeInterval(60), calendars: nil)
            let found = store.events(matching: range).contains { event in
                event.calendarItemExternalIdentifier == uid && event.startDate == date && event.status != .canceled
            }
            message = found
                ? "Verified on Google Calendar and in the calendar data on this iPhone."
                : check.message + " I couldn’t match it on this iPhone. Check Google sync in Calendar Accounts and the selected calendars in Apple Calendar. Allow time to sync before checking again."
        } catch {
            if generation == token {
                message = message ?? "Calendar verification unavailable. No changes made."
            }
        }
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
