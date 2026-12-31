import Foundation

struct CheckIn: Decodable, Identifiable {
    let id: String
    let time: String
    let city: String
    let daily: Bool
    let wait: Int
    let pending: Bool
    let status: String
    let lastDue: Int64?
    let next: Int64?

    var nextText: String? {
        guard let next else { return nil }
        let formatter = DateFormatter()
        formatter.timeZone = TimeZone(identifier: city == "Tampa" ? "America/New_York" : "America/Chicago")
        formatter.setLocalizedDateFormatFromTemplate("MMM d jmm z")
        return formatter.string(from: Date(timeIntervalSince1970: Double(next) / 1000))
    }
}

struct CheckIns: Decodable {
    let enrolled: Bool
    let suffix: String
    let items: [CheckIn]
}

struct ReminderList: Decodable {
    struct Call: Decodable, Identifiable {
        let id: String
        let time: String
        let note: String
        let appointmentStart: Int64?
    }
    let items: [Call]
}

struct CalendarCheck: Decodable {
    let verified: Bool
    let message: String
    let start: Int64?
    let uid: String?
}

struct Receipt: Decodable {
    let message: String
}

func clockText(_ date: Date, includeDay: Bool = false) -> String {
    let f = DateFormatter()
    f.locale = Locale(identifier: "en_US_POSIX")
    f.calendar = Calendar(identifier: .gregorian)
    f.timeZone = .current
    f.dateFormat = includeDay ? "yyyy-MM-dd'T'HH:mm" : "HH:mm"
    return f.string(from: date)
}
