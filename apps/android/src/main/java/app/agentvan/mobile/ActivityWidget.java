package app.agentvan.mobile;

import android.app.PendingIntent;
import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProvider;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.widget.RemoteViews;
import java.text.DateFormat;
import java.util.Date;

public final class ActivityWidget extends AppWidgetProvider {
    static void publish(Context context, long updated, int working, int waiting) {
        SharedPreferences counts = context.getSharedPreferences("counts", Context.MODE_PRIVATE);
        long last = counts.getLong("updated", 0);
        if (updated >= last && updated - last < 60_000 &&
                working == counts.getInt("working", 0) && waiting == counts.getInt("waiting", 0)) return;

        SharedPreferences.Editor editor = counts.edit().clear();
        if (updated > 0) editor.putLong("updated", updated).putInt("working", working).putInt("waiting", waiting);
        editor.apply();
        AppWidgetManager manager = AppWidgetManager.getInstance(context);
        render(context, manager, manager.getAppWidgetIds(new ComponentName(context, ActivityWidget.class)));
    }

    @Override public void onUpdate(Context context, AppWidgetManager manager, int[] ids) {
        render(context, manager, ids);
    }

    private static void render(Context context, AppWidgetManager manager, int[] ids) {
        SharedPreferences counts = context.getSharedPreferences("counts", Context.MODE_PRIVATE);
        long updated = counts.getLong("updated", 0);
        RemoteViews views = new RemoteViews(context.getPackageName(), R.layout.activity_widget);
        if (updated > 0) {
            views.setTextViewText(R.id.waiting, counts.getInt("waiting", 0) + " need you");
            views.setTextViewText(R.id.working, counts.getInt("working", 0) + " working");
            views.setTextViewText(R.id.synced, DateFormat.getDateTimeInstance(DateFormat.SHORT, DateFormat.SHORT)
                    .format(new Date(updated)));
        } else {
            views.setTextViewText(R.id.waiting, "Open to sync");
            views.setTextViewText(R.id.working, "");
            views.setTextViewText(R.id.synced, "");
        }
        Intent open = new Intent(context, MainActivity.class).setAction("app.agentvan.ACTIVITY");
        views.setOnClickPendingIntent(R.id.widget, PendingIntent.getActivity(context, 0, open, PendingIntent.FLAG_IMMUTABLE));
        manager.updateAppWidget(ids, views);
    }
}
