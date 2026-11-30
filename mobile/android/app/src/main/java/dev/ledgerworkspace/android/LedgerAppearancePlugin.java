package dev.ledgerworkspace.android;

import android.graphics.Color;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.util.regex.Pattern;

@CapacitorPlugin(name = "LedgerAppearance")
public class LedgerAppearancePlugin extends Plugin {
    private static final Pattern RGB = Pattern.compile("#[0-9a-fA-F]{6}");

    @PluginMethod
    public void setSystemBars(PluginCall call) {
        String background = call.getString("background");
        Boolean dark = call.getBoolean("dark");
        if (background == null || !RGB.matcher(background).matches() || dark == null) {
            call.reject("A six-digit background color and dark mode flag are required.");
            return;
        }
        int color = Color.parseColor(background);
        getBridge().executeOnMainThread(() -> {
            ((MainActivity) getActivity()).setLedgerSystemBars(color, dark);
            call.resolve();
        });
    }
}
