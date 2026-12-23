import ActivityKit
import WidgetKit
import SwiftUI

private struct Activity: TimelineEntry {
    let date: Date
    let summary: ActivitySummary?

    init(date: Date = Date(), summary: ActivitySummary?) {
        self.date = date
        self.summary = summary
    }
}

private struct Provider: TimelineProvider {
    func placeholder(in context: Context) -> Activity { Activity(summary: nil) }
    func getSnapshot(in context: Context, completion: @escaping (Activity) -> Void) {
        completion(Activity(summary: ActivitySummary.latest))
    }
    func getTimeline(in context: Context, completion: @escaping (Timeline<Activity>) -> Void) {
        let first = Activity(summary: ActivitySummary.latest)
        var entries = [first]
        if let summary = first.summary, summary.isFresh(at: first.date) {
            entries.append(Activity(date: summary.expires, summary: summary))
        }
        completion(Timeline(entries: entries, policy: .never))
    }
}

@main
struct AgentVanWidgets: WidgetBundle {
    var body: some Widget {
        ActivityWidget()
        ChatLiveActivity()
    }
}

private let accent = Color(red: 0.84, green: 0.91, blue: 0.4)
private let activityURL = URL(string: "agentvan://activity")

struct ActivityWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: "AgentVanActivity", provider: Provider()) { entry in
            VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 4) {
                    Image("AgentVan").resizable().frame(width: 24, height: 24).accessibilityHidden(true)
                    Text("AgentVan").font(.headline)
                }
                Spacer()
                if let status = entry.summary {
                    if status.isFresh(at: entry.date) {
                        Text("\(status.waiting) need you").bold().foregroundStyle(accent)
                        Text("\(status.working) working")
                    } else {
                        Text("Tap to refresh").bold()
                    }
                    Text("Synced \(status.date, style: .relative)").font(.caption2).foregroundStyle(.secondary)
                } else {
                    Text("Open to sync").font(.caption)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .foregroundStyle(.white)
            .containerBackground(Color(red: 0.06, green: 0.08, blue: 0.11), for: .widget)
            .widgetURL(activityURL)
        }
        .configurationDisplayName("Chat activity")
        .description("Last synced counts for shared chats.")
        .supportedFamilies([.systemSmall, .systemMedium])
    }
}

private struct ChatLiveActivity: Widget {
    typealias Context = ActivityViewContext<ChatActivityAttributes>

    var body: some WidgetConfiguration {
        ActivityConfiguration(for: ChatActivityAttributes.self) { context in
            VStack(spacing: 12) {
                HStack {
                    brand
                    Spacer()
                    synced(context)
                }
                counts(context)
            }
            .padding()
            .foregroundStyle(.white)
            .activityBackgroundTint(Color(red: 0.06, green: 0.08, blue: 0.11))
            .activitySystemActionForegroundColor(accent)
            .widgetURL(activityURL)
        } dynamicIsland: { context in
            DynamicIsland {
                DynamicIslandExpandedRegion(.leading) { brand }
                DynamicIslandExpandedRegion(.trailing) { synced(context) }
                DynamicIslandExpandedRegion(.bottom) { counts(context).padding(.top, 4) }
            } compactLeading: {
                Image("AgentVan").resizable().scaledToFit().frame(width: 20, height: 20)
                    .accessibilityLabel("AgentVan")
            } compactTrailing: {
                indicator(context, showCount: true)
            } minimal: {
                indicator(context, showCount: false)
            }
            .widgetURL(activityURL)
            .keylineTint(accent)
        }
    }

    private var brand: some View {
        HStack(spacing: 6) {
            Image("AgentVan").resizable().frame(width: 22, height: 22).accessibilityHidden(true)
            Text("AgentVan").font(.headline)
        }
    }

    private func synced(_ context: Context) -> some View {
        Text("Synced \(context.state.date, style: .time)")
            .font(.caption).foregroundStyle(.secondary).lineLimit(1)
    }

    private func counts(_ context: Context) -> some View {
        HStack {
            if context.isStale {
                Label("Tap to refresh", systemImage: "arrow.clockwise")
                Spacer()
            } else {
                Label("\(context.state.working) working", systemImage: "waveform")
                Spacer()
                Label("\(context.state.waiting) waiting", systemImage: "hand.raised.fill")
                    .foregroundStyle(context.state.waiting > 0 ? accent : .secondary)
            }
        }
        .font(.headline).monospacedDigit().lineLimit(1).minimumScaleFactor(0.75)
    }

    @ViewBuilder
    private func indicator(_ context: Context, showCount: Bool) -> some View {
        if context.isStale {
            Image(systemName: "arrow.clockwise").accessibilityLabel("Tap to refresh")
        } else {
            let waiting = context.state.waiting > 0
            let count = waiting ? context.state.waiting : context.state.working
            HStack(spacing: 2) {
                Image(systemName: waiting ? "hand.raised.fill" : "waveform")
                if showCount { Text(count > 99 ? "99+" : "\(count)").monospacedDigit() }
            }
            .font(.caption.bold())
            .foregroundStyle(waiting ? accent : .white)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(waiting ? "\(count) waiting for you" : "\(count) working")
        }
    }
}
