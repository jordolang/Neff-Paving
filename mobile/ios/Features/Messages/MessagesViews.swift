import SwiftUI

/// Conversations. Staff see them filed under Website (neffpaving.com forms), Customers and
/// Team, and can start a direct or group conversation with anyone signed up on the team.
/// Customers just see their conversations with the office.
struct ThreadsView: View {
    enum Filter: String, CaseIterable, Identifiable {
        case all = "All", website = "Website", customers = "Customers", team = "Team"
        var id: String { rawValue }
        var category: String? {
            switch self {
            case .all: return nil
            case .website: return "website"
            case .customers: return "customers"
            case .team: return "team"
            }
        }
    }

    @EnvironmentObject private var session: Session
    @State private var reload = UUID()
    @State private var filter: Filter = .all
    @State private var composing: Compose? = nil
    @State private var opened: MessageThread? = nil

    enum Compose: String, Identifiable { case team, office; var id: String { rawValue } }

    var body: some View {
        LoadableView(id: reload, load: { try await session.api.get("/threads") as [MessageThread] }) { threads in
            VStack(spacing: 0) {
                if session.isInternal {
                    Picker("Show", selection: $filter) {
                        ForEach(Filter.allCases) { f in Text(label(f, threads)).tag(f) }
                    }
                    .pickerStyle(.segmented)
                    .padding(.horizontal).padding(.vertical, 8)
                }
                let shown = threads.filter { filter.category == nil || category(of: $0) == filter.category }
                ListOrEmpty(items: shown, emptyTitle: emptyTitle, emptySymbol: "bubble.left.and.bubble.right",
                            emptyMessage: emptyMessage) { thread in
                    NavigationLink { ThreadView(thread: thread) } label: { ThreadRow(thread: thread, myId: session.user?.id) }
                }
            }
        }
        .navigationTitle("Messages")
        .toolbar {
            if session.isInternal {
                ToolbarItem(placement: .topBarLeading) {
                    NavigationLink { TeamDirectoryView() } label: { Image(systemName: "person.2") }
                        .accessibilityLabel("Team directory")
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Menu {
                        Button { composing = .team } label: { Label("Message team members", systemImage: "person.2") }
                        Button { composing = .office } label: { Label("Message the office or owners", systemImage: "building.2") }
                    } label: { Image(systemName: "square.and.pencil") }
                        .accessibilityLabel("New message")
                }
            } else {
                ToolbarItem(placement: .topBarTrailing) {
                    Button { composing = .office } label: { Image(systemName: "square.and.pencil") }
                        .accessibilityLabel("New message")
                }
            }
        }
        .sheet(item: $composing, onDismiss: { reload = UUID() }) { kind in
            NavigationStack {
                switch kind {
                case .team: NewConversationView()
                case .office: NewThreadView(defaultSubject: "")
                }
            }
        }
        .onReceive(NotificationCenter.default.publisher(for: .messagesChanged)) { _ in reload = UUID() }
    }

    private func category(of thread: MessageThread) -> String {
        if let c = thread.category { return c }
        if thread.isFromWebsite { return "website" }
        return (thread.participants ?? []).contains { $0.role == .customer } ? "customers" : "team"
    }

    private func label(_ f: Filter, _ threads: [MessageThread]) -> String {
        let unread = threads.filter { f.category == nil || category(of: $0) == f.category }.reduce(0) { $0 + ($1.unreadCount ?? 0) }
        return unread > 0 ? "\(f.rawValue) (\(unread))" : f.rawValue
    }

    private var emptyTitle: String {
        switch filter {
        case .all: return "No messages"
        case .website: return "No website messages"
        case .customers: return "No customer messages"
        case .team: return "No team messages"
        }
    }

    private var emptyMessage: String? {
        switch filter {
        case .website: return "Contact, estimate, careers and data requests from the website show up here."
        case .team: return "Tap the pencil to message anyone on the team."
        default: return nil
        }
    }
}

private struct ThreadRow: View {
    let thread: MessageThread
    let myId: Int?

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack {
                if thread.isDirect == true { Image(systemName: "person.fill").font(.caption).foregroundStyle(.secondary) }
                else if (thread.participants?.count ?? 0) > 2 && !thread.isFromWebsite {
                    Image(systemName: "person.3.fill").font(.caption).foregroundStyle(.secondary)
                }
                Text(thread.title(for: myId)).font(.headline).lineLimit(1)
                if thread.isFromWebsite {
                    Label("Website", systemImage: "globe").labelStyle(.titleAndIcon)
                        .font(.caption2.bold()).padding(.horizontal, 6).padding(.vertical, 2)
                        .background(.secondary.opacity(0.15), in: Capsule())
                }
                Spacer()
                if let count = thread.unreadCount, count > 0 {
                    Text("\(count)").font(.caption.bold()).padding(6)
                        .background(Theme.current.primary, in: Circle()).foregroundStyle(Theme.current.onPrimary)
                }
            }
            if let last = thread.lastMessage {
                let who = last.sender?.id == myId ? "You" : (last.sender?.name ?? "System")
                Text("\(who): \(last.body)").font(.subheadline).foregroundStyle(.secondary).lineLimit(2)
            }
            if let updated = thread.updatedAt { Text(updated.relative).font(.caption2).foregroundStyle(.secondary) }
        }
    }
}

extension Notification.Name {
    /// Posted after a message is sent so the conversation list and tab badge refresh.
    static let messagesChanged = Notification.Name("messagesChanged")
}

// MARK: - Team directory

/// Everyone on the team who has signed up for the app, with one-tap message, call and text.
struct TeamDirectoryView: View {
    @EnvironmentObject private var session: Session
    @State private var search = ""

    var body: some View {
        LoadableView(load: { try await session.api.get("/directory") as [TeamMember] }) { people in
            let filtered = filter(people)
            ListOrEmpty(items: filtered, emptyTitle: search.isEmpty ? "Nobody else has signed up yet" : "No matches",
                        emptySymbol: "person.2",
                        emptyMessage: search.isEmpty ? "Team members appear here once they create an account in the app." : nil) { person in
                NavigationLink { DirectMessageView(person: person) } label: { TeamMemberRow(person: person) }
                    .swipeActions(edge: .trailing) {
                        if let url = ContactLinks.phone(person.phone) { Link(destination: url) { Label("Call", systemImage: "phone.fill") }.tint(.green) }
                        if let url = ContactLinks.sms(person.phone) { Link(destination: url) { Label("Text", systemImage: "message.fill") }.tint(.blue) }
                    }
            }
            .searchable(text: $search, prompt: "Search the team")
        }
        .navigationTitle("Team Directory")
    }

    private func filter(_ people: [TeamMember]) -> [TeamMember] {
        guard !search.isEmpty else { return people }
        return people.filter { $0.name.localizedCaseInsensitiveContains(search) || ($0.roleName ?? "").localizedCaseInsensitiveContains(search) }
    }
}

struct TeamMemberRow: View {
    let person: TeamMember

    var body: some View {
        HStack(spacing: 12) {
            AsyncImage(url: person.avatarUrl) { image in image.resizable().scaledToFill() } placeholder: {
                Text(person.initials).font(.subheadline.bold()).foregroundStyle(Theme.current.onPrimary)
                    .frame(maxWidth: .infinity, maxHeight: .infinity).background(Theme.current.primary)
            }
            .frame(width: 40, height: 40).clipShape(Circle())
            VStack(alignment: .leading, spacing: 2) {
                Text(person.name).font(.body)
                if let role = person.roleName { Text(role).font(.caption).foregroundStyle(.secondary) }
            }
        }
    }
}

/// Opens (or starts) the one-to-one conversation with a team member.
struct DirectMessageView: View {
    let person: TeamMember
    @EnvironmentObject private var session: Session
    @State private var thread: MessageThread? = nil
    @State private var checked = false

    var body: some View {
        Group {
            if let thread { ThreadView(thread: thread) }
            else if checked { FirstMessageView(recipients: [person], subject: nil) { thread = $0 } }
            else { ProgressView() }
        }
        .task {
            guard !checked else { return }
            let threads = (try? await session.api.get("/threads") as [MessageThread]) ?? []
            thread = threads.first { t in
                t.isDirect == true && (t.participants ?? []).contains { $0.id == person.id } && (t.participants?.count ?? 0) == 2
            }
            checked = true
        }
    }
}

// MARK: - New team conversation

/// Pick one or more signed-up team members, then write the first message.
struct NewConversationView: View {
    @EnvironmentObject private var session: Session
    @Environment(\.dismiss) private var dismiss
    @State private var people: [TeamMember] = []
    @State private var selected: Set<Int> = []
    @State private var search = ""
    @State private var loaded = false
    @State private var loadError: String? = nil
    @State private var created: MessageThread? = nil

    var body: some View {
        List {
            if let loadError { Text(loadError).foregroundStyle(.red) }
            if loaded && people.isEmpty {
                ContentUnavailableView("Nobody else has signed up yet", systemImage: "person.2",
                                       description: Text("Team members appear here once they create an account in the app."))
            }
            ForEach(filtered) { person in
                Button { toggle(person.id) } label: {
                    HStack {
                        TeamMemberRow(person: person)
                        Spacer()
                        Image(systemName: selected.contains(person.id) ? "checkmark.circle.fill" : "circle")
                            .foregroundStyle(selected.contains(person.id) ? Theme.current.primary : .secondary)
                            .font(.title3)
                    }
                }
                .buttonStyle(.plain)
            }
        }
        .searchable(text: $search, prompt: "Search the team")
        .navigationTitle(selected.isEmpty ? "New Message" : "\(selected.count) selected")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
            ToolbarItem(placement: .confirmationAction) {
                NavigationLink("Next") {
                    FirstMessageView(recipients: people.filter { selected.contains($0.id) }, subject: "") { created = $0 }
                }
                .disabled(selected.isEmpty)
            }
        }
        .navigationDestination(item: $created) { ThreadView(thread: $0) }
        .overlay { if !loaded && loadError == nil { ProgressView() } }
        .task {
            do { people = try await session.api.get("/directory"); loaded = true }
            catch { loadError = error.localizedDescription }
        }
    }

    private var filtered: [TeamMember] {
        guard !search.isEmpty else { return people }
        return people.filter { $0.name.localizedCaseInsensitiveContains(search) || ($0.roleName ?? "").localizedCaseInsensitiveContains(search) }
    }

    private func toggle(_ id: Int) {
        if selected.contains(id) { selected.remove(id) } else { selected.insert(id) }
    }
}

/// Writes the first message to specific people. One person without a subject is a direct
/// message (the server reuses an existing one); a group can be given a name.
struct FirstMessageView: View {
    let recipients: [TeamMember]
    @State var subject: String?
    var onCreated: (MessageThread) -> Void

    @EnvironmentObject private var session: Session
    @State private var bodyText = ""

    init(recipients: [TeamMember], subject: String?, onCreated: @escaping (MessageThread) -> Void) {
        self.recipients = recipients
        self._subject = State(initialValue: subject)
        self.onCreated = onCreated
    }

    var body: some View {
        Form {
            Section("To") { Text(recipients.map(\.name).joined(separator: ", ")) }
            if recipients.count > 1 {
                TextField("Group name (optional)", text: Binding(get: { subject ?? "" }, set: { subject = $0 }))
            }
            Section("Message") {
                TextField("Message", text: $bodyText, axis: .vertical).lineLimit(4...12)
            }
            AsyncButton("Send") {
                var payload: [String: JSONValue] = [
                    "toUserIds": .array(recipients.map { .int($0.id) }),
                    "body": .string(bodyText),
                ]
                if let s = subject?.nilIfBlank { payload["subject"] = .string(s) }
                let created: MessageThread = try await session.api.post("/threads", body: .object(payload))
                NotificationCenter.default.post(name: .messagesChanged, object: nil)
                // Reload so the conversation has its participants (and its title) filled in.
                let threads = (try? await session.api.get("/threads") as [MessageThread]) ?? []
                onCreated(threads.first { $0.id == created.id } ?? created)
            }
            .disabled(bodyText.nilIfBlank == nil)
        }
        .navigationTitle(recipients.count == 1 ? recipients[0].name : "New Group")
        .navigationBarTitleDisplayMode(.inline)
    }
}

struct ThreadView: View {
    let thread: MessageThread
    @EnvironmentObject private var session: Session
    @State private var messages: [Message] = []
    @State private var draft = ""
    @State private var error: String? = nil

    var body: some View {
        VStack(spacing: 0) {
            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(spacing: 8) {
                        ForEach(messages) { message in
                            MessageBubble(message: message, isMine: message.sender?.id == session.user?.id).id(message.id)
                        }
                    }
                    .padding()
                }
                .onChange(of: messages.count) { _, _ in
                    if let last = messages.last { withAnimation { proxy.scrollTo(last.id, anchor: .bottom) } }
                }
            }
            if let error { Text(error).font(.footnote).foregroundStyle(.red) }
            HStack {
                TextField("Message", text: $draft, axis: .vertical).lineLimit(1...5).textFieldStyle(.roundedBorder)
                AsyncButton(action: send) { Image(systemName: "paperplane.fill") }
                    .disabled(draft.nilIfBlank == nil)
            }
            .padding()
            .background(.bar)
        }
        .navigationTitle(thread.title(for: session.user?.id))
        .navigationBarTitleDisplayMode(.inline)
        .task { await load() }
        .refreshable { await load() }
        .task {
            // Light polling while the conversation is open.
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 20_000_000_000)
                await load()
            }
        }
    }

    private func load() async {
        do {
            messages = try await session.api.get("/threads/\(thread.id)/messages")
            messages.sort { ($0.createdAt ?? .distantPast) < ($1.createdAt ?? .distantPast) }
            error = nil
        } catch { self.error = error.localizedDescription }
    }

    private func send() async throws {
        let body = draft
        let message: Message = try await session.api.post("/threads/\(thread.id)/messages", body: ["body": .string(body)])
        draft = ""
        messages.append(message)
        NotificationCenter.default.post(name: .messagesChanged, object: nil)
    }
}

struct MessageBubble: View {
    let message: Message
    let isMine: Bool

    var body: some View {
        HStack {
            if isMine { Spacer(minLength: 40) }
            VStack(alignment: isMine ? .trailing : .leading, spacing: 2) {
                if !isMine, let sender = message.sender { Text(sender.name).font(.caption2).foregroundStyle(.secondary) }
                Text(Self.linked(message.body))
                    .tint(isMine ? Theme.current.onPrimary : Theme.current.primary)
                    .padding(10)
                    .background(isMine ? Theme.current.primary : Color.secondary.opacity(0.2), in: RoundedRectangle(cornerRadius: 14))
                    .foregroundStyle(isMine ? Theme.current.onPrimary : .primary)
                if let date = message.createdAt { Text(date.timeOnly).font(.caption2).foregroundStyle(.secondary) }
            }
            if !isMine { Spacer(minLength: 40) }
        }
    }

    /// The body with web links tappable (e.g. the map link on a website estimate request).
    static func linked(_ body: String) -> AttributedString {
        var text = AttributedString(body)
        guard let detector = try? NSDataDetector(types: NSTextCheckingResult.CheckingType.link.rawValue) else { return text }
        for match in detector.matches(in: body, range: NSRange(body.startIndex..., in: body)) {
            guard let url = match.url, ["http", "https"].contains(url.scheme?.lowercased() ?? ""),
                  let r = Range(match.range, in: body),
                  let lower = AttributedString.Index(r.lowerBound, within: text),
                  let upper = AttributedString.Index(r.upperBound, within: text) else { continue }
            text[lower..<upper].link = url
        }
        return text
    }
}

/// New conversation. Customers reach the office; employees can address the owners (`toRole: admin`).
struct NewThreadView: View {
    var defaultSubject: String
    var jobId: Int?
    var toRole: String?

    @EnvironmentObject private var session: Session
    @Environment(\.dismiss) private var dismiss
    @State private var subject = ""
    @State private var bodyText = ""
    @State private var recipient = "office_staff"
    @State private var created: MessageThread? = nil
    @State private var error: String? = nil

    init(defaultSubject: String, jobId: Int? = nil, toRole: String? = nil) {
        self.defaultSubject = defaultSubject
        self.jobId = jobId
        self.toRole = toRole
    }

    var body: some View {
        Form {
            if session.isInternal && toRole == nil {
                Picker("To", selection: $recipient) {
                    Text("Office").tag("office_staff")
                    Text("Owners").tag("admin")
                }
                .pickerStyle(.segmented)
            }
            TextField("Subject", text: $subject)
            TextField("Message", text: $bodyText, axis: .vertical).lineLimit(5...12)
            if let error { Text(error).foregroundStyle(.red) }
            AsyncButton("Send") {
                created = try await session.api.post("/threads", body: [
                    "subject": .string(subject), "body": .string(bodyText), "jobId": .optional(jobId),
                    "toRole": .string(toRole ?? recipient),
                ])
            }
            .disabled(subject.nilIfBlank == nil || bodyText.nilIfBlank == nil)
        }
        .navigationTitle("New Message")
        .onAppear { if subject.isEmpty { subject = defaultSubject }; if let toRole { recipient = toRole } }
        .navigationDestination(item: $created) { ThreadView(thread: $0) }
    }
}
