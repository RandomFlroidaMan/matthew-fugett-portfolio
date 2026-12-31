import SwiftUI

@main
struct AEGISApp: App {
    var body: some Scene { WindowGroup { Home() } }
}

private struct Home: View {
    @StateObject private var desk = Desk()
    @Environment(\.scenePhase) private var phase
    @State private var key = ""
    @State private var form: String?
    @State private var remove: CheckIn?
    @State private var cancel: ReminderList.Call?

    var body: some View {
        NavigationStack {
            List {
                Section {
                    VStack(alignment: .leading, spacing: 14) {
                        Label("AEGIS", systemImage: "shield.lefthalf.filled")
                            .font(.caption.bold()).tracking(2).foregroundStyle(Color(red: 1, green: 0.86, blue: 0.59))
                        Text(desk.schedule == nil ? "Private reminders" : "Check-ins & calls")
                            .font(.title.bold())
                        Text(desk.schedule.map { "Owner phone ending in " + $0.suffix } ?? "Use your personal AEGIS dashboard key.")
                            .font(.subheadline)
                    }
                    .padding(20).frame(maxWidth: .infinity, alignment: .leading)
                    .foregroundStyle(.white)
                    .background(LinearGradient(colors: [Color(red: 0.02, green: 0.19, blue: 0.22), Color(red: 0.04, green: 0.37, blue: 0.34)], startPoint: .topLeading, endPoint: .bottomTrailing))
                    .listRowInsets(EdgeInsets())
                }
                if desk.busy { ProgressView("Checking AEGIS…") }
                if let schedule = desk.schedule {
                    Section {
                        if !schedule.enrolled { Text("Enable texting in the AEGIS dashboard first.") }
                        ForEach(schedule.items) { item in
                            VStack(alignment: .leading, spacing: 8) {
                                Text((item.daily ? "Daily" : "Once") + " · " + item.time + " " + item.city).font(.headline)
                                Text("Text first, then one call after \(item.wait) minutes.")
                                if let next = item.nextText { Text("Next text · " + next) }
                                Text(item.status).font(.footnote).foregroundStyle(.secondary)
                                if item.pending, let due = item.lastDue {
                                    Button("Got it · Stop backup call") {
                                        Task { await desk.run("checkin-ack", fields: ["id": item.id, "due": due]) }
                                    }.buttonStyle(.borderedProminent)
                                }
                                Button("Remove", role: .destructive) { remove = item }.buttonStyle(.bordered)
                            }
                        }
                        Button("Add check-in", systemImage: "plus.circle.fill") { form = "checkin-add" }
                            .disabled(!schedule.enrolled)
                    } header: { Text("Medication check-ins") } footer: {
                        Text("Reply OK or Got it to stop the backup call. A reply never logs a dose. Keep a backup and check your own record if unsure.")
                    }
                    Section {
                        Button("Add appointment", systemImage: "calendar.badge.plus") { form = "appointment-add" }
                        ForEach(desk.calls) { call in
                            VStack(alignment: .leading, spacing: 6) {
                                Text(call.time).font(.headline)
                                Text(call.note).font(.subheadline)
                                if call.appointmentStart != nil {
                                    Button("Check Google & Apple Calendar") {
                                        Task { await desk.checkCalendar(call) }
                                    }.buttonStyle(.bordered)
                                }
                                Button("Cancel call", role: .destructive) { cancel = call }.buttonStyle(.bordered)
                            }
                        }
                    } header: { Text("Appointment & reminder calls") } footer: {
                        Text("Show your Google calendar in Apple Calendar for a single synced event. The optional check needs full calendar access on this iPhone. Matching stays on this device.")
                    }
                    Button("Lock AEGIS") { desk.lock() }
                } else {
                    Section {
                        SecureField("Dashboard key", text: $key)
                            .textInputAutocapitalization(.never).autocorrectionDisabled()
                        Button("Unlock") {
                            let secret = key
                            key = ""
                            Task { await desk.run(key: secret) }
                        }.disabled(key.isEmpty)
                    } footer: {
                        Text("Your key stays in memory for this session. AEGIS locks when the app goes into the background.")
                    }
                }
            }
            .disabled(desk.busy)
            .refreshable { if desk.schedule != nil { await desk.run() } }
            .toolbar {
                if desk.schedule != nil {
                    Button("Refresh", systemImage: "arrow.clockwise") { Task { await desk.run() } }
                        .disabled(desk.busy)
                }
            }
            .navigationBarTitleDisplayMode(.inline)
        }
        .tint(.teal)
        .sheet(isPresented: Binding(get: { form != nil }, set: { if !$0 { form = nil } })) {
            if let action = form, let schedule = desk.schedule {
                Editor(action: action, suffix: schedule.suffix) { fields in
                    form = nil
                    Task { await desk.run(action, fields: fields) }
                }
            }
        }
        .alert("AEGIS", isPresented: Binding(get: { desk.message != nil }, set: { if !$0 { desk.message = nil } })) {
            Button("OK") { desk.message = nil }
        } message: { Text(desk.message ?? "") }
        .alert("Stop this check-in and future repeats?", isPresented: Binding(get: { remove != nil }, set: { if !$0 { remove = nil } }), presenting: remove) { item in
            Button("Remove", role: .destructive) { Task { await desk.run("checkin-remove", fields: ["id": item.id]) } }
            Button("Keep", role: .cancel) {}
        }
        .alert("Cancel the call and keep the calendar event?", isPresented: Binding(get: { cancel != nil }, set: { if !$0 { cancel = nil } }), presenting: cancel) { call in
            Button("Cancel call", role: .destructive) { Task { await desk.run("reminder-cancel", fields: ["id": call.id]) } }
            Button("Keep", role: .cancel) {}
        }
        .onChange(of: phase) { _, state in
            if state == .background {
                key = ""; form = nil; remove = nil; cancel = nil; desk.lock()
            }
        }
    }
}

private struct Editor: View {
    let action: String
    let suffix: String
    let submit: ([String: Any]) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var city = "Tampa"
    @State private var time = Date.now.addingTimeInterval(3600)
    @State private var event = Date.now.addingTimeInterval(7200)
    @State private var daily = false
    @State private var wait = 10
    @State private var calendar = true
    var check: Bool { action == "checkin-add" }
    var body: some View {
        NavigationStack {
            Form {
                Section {
                    Picker("Time zone", selection: $city) {
                        Text("Tampa · Eastern").tag("Tampa")
                        Text("Pensacola · Central").tag("Pensacola")
                    }
                    if check {
                        DatePicker("Text me", selection: $time, displayedComponents: .hourAndMinute)
                        Toggle("Repeat daily", isOn: $daily)
                        Picker("Call if no reply after", selection: $wait) {
                            ForEach([5, 10, 15, 30], id: \.self) { Text("\($0) min").tag($0) }
                        }
                    } else {
                        DatePicker("Appointment", selection: $event)
                        DatePicker("Call me", selection: $time)
                        Toggle("Add to Google Calendar", isOn: $calendar)
                        if calendar {
                            Text("For Apple Calendar, enable Calendars for this Google account in iPhone Settings → Apps → Calendar → Calendar Accounts.")
                                .font(.footnote).foregroundStyle(.secondary)
                        }
                    }
                } footer: {
                    Text(check ? "Choose your prescribed time. One generic text and at most one unrecorded call per check-in. Daily reminders skip missing or repeated hours when clocks change." : "Enter both times in the selected zone. The optional private event uses your default meeting length and has no guests.")
                }
                Section {
                    Button("Schedule for •••• " + suffix) {
                        var values: [String: Any] = ["city": city, "confirm": suffix]
                        if check {
                            values["time"] = clockText(time)
                            values["daily"] = daily
                            values["wait"] = wait
                        } else {
                            values["call"] = clockText(time, includeDay: true)
                            values["event"] = clockText(event, includeDay: true)
                            values["calendar"] = calendar
                        }
                        submit(values)
                    }.disabled(!check && time >= event)
                } footer: { Text("Twilio charges apply. Calls may reach voicemail. Delivery is best effort.") }
            }
            .navigationTitle(check ? "New check-in" : "Appointment").navigationBarTitleDisplayMode(.inline)
            .toolbar { Button("Cancel") { dismiss() } }
        }
    }
}
