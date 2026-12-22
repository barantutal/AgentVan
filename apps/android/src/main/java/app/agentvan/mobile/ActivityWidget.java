package app.agentvan.mobile;

import android.app.PendingIntent;
import android.app.AlarmManager;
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
    private static final String EXPIRE = "app.agentvan.EXPIRE_COUNTS";
    private static final long FRESH_MS = 15 * 60_000L;

    static void publish(Context context, long updated, int working, int waiting) {
        publish(context, updated, working, waiting, false);
    }

    static void publish(Context context, long updated, int working, int waiting, boolean force) {
        SharedPreferences counts = context.getSharedPreferences("counts", Context.MODE_PRIVATE);
        long last = counts.getLong("updated", 0);
        if (!force && updated >= last && updated - last < 60_000 &&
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

    private static PendingIntent expiration(Context context) {
        return PendingIntent.getBroadcast(context, 0, new Intent(context, ActivityWidget.class).setAction(EXPIRE),
                PendingIntent.FLAG_IMMUTABLE);
    }

    @Override public void onReceive(Context context, Intent intent) {
        if (EXPIRE.equals(intent.getAction())) {
            AppWidgetManager manager = AppWidgetManager.getInstance(context);
            render(context, manager, manager.getAppWidgetIds(new ComponentName(context, ActivityWidget.class)));
        } else super.onReceive(context, intent);
    }

    @Override public void onDisabled(Context context) {
        context.getSystemService(AlarmManager.class).cancel(expiration(context));
    }

    private static void render(Context context, AppWidgetManager manager, int[] ids) {
        if (ids.length == 0) return;
        SharedPreferences counts = context.getSharedPreferences("counts", Context.MODE_PRIVATE);
        long updated = counts.getLong("updated", 0);
        RemoteViews views = new RemoteViews(context.getPackageName(), R.layout.activity_widget);
        long age = System.currentTimeMillis() - updated;
        AlarmManager alarms = context.getSystemService(AlarmManager.class);
        if (updated > 0 && age >= 0 && age < FRESH_MS) {
            // A single inexact, non-waking alarm expires cached counts. No background network access.
            alarms.set(AlarmManager.RTC, updated + FRESH_MS, expiration(context));
            views.setTextViewText(R.id.waiting, counts.getInt("waiting", 0) + " need you");
            views.setTextViewText(R.id.working, counts.getInt("working", 0) + " working");
        } else {
            alarms.cancel(expiration(context));
            views.setTextViewText(R.id.waiting, updated > 0 ? "Tap to refresh" : "Open to sync");
            views.setTextViewText(R.id.working, "");
        }
        views.setTextViewText(R.id.synced, updated > 0 ? "Synced " +
            DateFormat.getDateTimeInstance(DateFormat.SHORT, DateFormat.SHORT).format(new Date(updated)) : "");
        Intent open = new Intent(context, MainActivity.class).setAction("app.agentvan.ACTIVITY");
        views.setOnClickPendingIntent(R.id.widget, PendingIntent.getActivity(context, 0, open, PendingIntent.FLAG_IMMUTABLE));
        manager.updateAppWidget(ids, views);
    }
}
