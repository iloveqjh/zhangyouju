package dev.ledgerworkspace.android;

import android.content.res.Configuration;
import android.graphics.drawable.ColorDrawable;
import android.os.Bundle;
import android.view.View;
import android.webkit.WebView;
import android.widget.FrameLayout;
import androidx.activity.OnBackPressedCallback;
import androidx.core.content.ContextCompat;
import androidx.core.graphics.Insets;
import androidx.core.splashscreen.SplashScreen;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    private int systemBarBackground;
    private boolean darkSystemBars;
    private boolean threeButtonNavigation;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        SplashScreen.installSplashScreen(this);
        registerPlugin(LedgerExportPlugin.class);
        registerPlugin(LedgerAppearancePlugin.class);
        super.onCreate(savedInstanceState);
        if (getBridge() == null) return;
        WindowCompat.enableEdgeToEdge(getWindow());
        systemBarBackground = ContextCompat.getColor(this, R.color.ledger_startup_background);
        installNavigationProtection();
        // Capacitor posts its initial SystemBars configuration during super.onCreate.
        getWindow().getDecorView().post(this::applyLedgerSystemBars);
        getOnBackPressedDispatcher().addCallback(this, new LedgerBackCallback());
    }

    @Override
    public void onConfigurationChanged(Configuration configuration) {
        super.onConfigurationChanged(configuration);
        if (getBridge() != null) applyLedgerSystemBars();
    }

    void setLedgerSystemBars(int background, boolean dark) {
        systemBarBackground = background;
        darkSystemBars = dark;
        applyLedgerSystemBars();
    }

    private void installNavigationProtection() {
        View decor = getWindow().getDecorView();
        ColorDrawable protection = new ColorDrawable(ContextCompat.getColor(this, R.color.ledger_navigation_scrim));
        decor.getOverlay().add(protection);
        decor.addOnLayoutChangeListener((view, left, top, right, bottom, oldLeft, oldTop, oldRight, oldBottom) ->
            positionNavigationProtection(decor, protection));

        // Observe inset changes without replacing Capacitor's decor listener and its WebView padding.
        View observer = new View(this);
        addContentView(observer, new FrameLayout.LayoutParams(0, 0));
        ViewCompat.setOnApplyWindowInsetsListener(observer, (view, insets) -> {
            positionNavigationProtection(decor, protection);
            return insets;
        });
        ViewCompat.requestApplyInsets(observer);
    }

    private void positionNavigationProtection(View decor, ColorDrawable protection) {
        WindowInsetsCompat insets = ViewCompat.getRootWindowInsets(decor);
        if (insets == null) return;
        Insets buttons = Insets.min(insets.getInsets(WindowInsetsCompat.Type.tappableElement()),
            insets.getInsets(WindowInsetsCompat.Type.navigationBars()));
        int width = decor.getWidth();
        int height = decor.getHeight();
        if (buttons.bottom > 0) {
            protection.setBounds(0, height - buttons.bottom, width, height);
        } else if (buttons.left > 0) {
            protection.setBounds(0, 0, buttons.left, height);
        } else if (buttons.right > 0) {
            protection.setBounds(width - buttons.right, 0, width, height);
        } else {
            protection.setBounds(0, 0, 0, 0);
        }

        boolean hasButtons = buttons.bottom > 0 || buttons.left > 0 || buttons.right > 0;
        if (threeButtonNavigation != hasButtons) {
            threeButtonNavigation = hasButtons;
            applyLedgerSystemBars();
        }
    }

    private void applyLedgerSystemBars() {
        // Older WebViews expose the decor behind the system insets. Newer ones draw the app theme there.
        getWindow().getDecorView().setBackgroundColor(systemBarBackground);
        WindowInsetsControllerCompat controller = WindowCompat.getInsetsController(getWindow(), getWindow().getDecorView());
        controller.setAppearanceLightStatusBars(!darkSystemBars);
        controller.setAppearanceLightNavigationBars(!threeButtonNavigation && !darkSystemBars);
    }

    private class LedgerBackCallback extends OnBackPressedCallback {
        private boolean inFlight;

        LedgerBackCallback() {
            super(true);
        }

        @Override
        public void handleOnBackPressed() {
            if (inFlight) return;
            inFlight = true;
            WebView webView = getBridge().getWebView();
            webView.evaluateJavascript("window.ledgerHandleAndroidBack?.() === true", result -> {
                inFlight = false;
                if (isFinishing() || isDestroyed() || "true".equals(result)) return;
                if (webView.canGoBack()) {
                    webView.goBack();
                    return;
                }
                setEnabled(false);
                try {
                    getOnBackPressedDispatcher().onBackPressed();
                } finally {
                    setEnabled(true);
                }
            });
        }
    }
}
