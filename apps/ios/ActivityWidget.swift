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
                        Text("\(status.waiting) need you").bold().foregroundStyle(Color(red: 0.84, green: 0.91, blue: 0.4))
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
            .widgetURL(URL(string: "agentvan://activity"))
        }
        .configurationDisplayName("Chat activity")
        .description("Last synced counts for shared chats.")
        .supportedFamilies([.systemSmall, .systemMedium])
    }
}
