import WidgetKit
import SwiftUI

private struct Activity: TimelineEntry {
    let date = Date()
    let summary: ActivitySummary?
}

private struct Provider: TimelineProvider {
    func placeholder(in context: Context) -> Activity { Activity(summary: nil) }
    func getSnapshot(in context: Context, completion: @escaping (Activity) -> Void) {
        completion(Activity(summary: ActivitySummary.latest))
    }
    func getTimeline(in context: Context, completion: @escaping (Timeline<Activity>) -> Void) {
        completion(Timeline(entries: [Activity(summary: ActivitySummary.latest)], policy: .never))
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
                    Text("\(status.waiting) need you").bold().foregroundStyle(Color(red: 0.84, green: 0.91, blue: 0.4))
                    Text("\(status.working) working")
                    Text(status.date, style: .relative).font(.caption2).foregroundStyle(.secondary)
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
