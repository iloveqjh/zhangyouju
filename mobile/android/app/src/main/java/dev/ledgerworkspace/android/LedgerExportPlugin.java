package dev.ledgerworkspace.android;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.ContentResolver;
import android.content.Intent;
import android.net.Uri;
import androidx.activity.result.ActivityResult;
import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.contract.ActivityResultContracts;
import androidx.appcompat.app.AlertDialog;
import androidx.core.content.FileProvider;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.File;
import java.io.IOException;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.UUID;
import java.util.concurrent.TimeUnit;
import java.util.regex.Pattern;

@CapacitorPlugin(name = "LedgerExport")
public class LedgerExportPlugin extends Plugin {
    private static final Pattern FILENAME = Pattern.compile("\\ALedger-[A-Za-z0-9.-]{1,96}\\.json\\z");
    private static final String MIME_TYPE = "application/json";
    private static final String EXPORT_CACHE_DIRECTORY = "ledger-exports";
    private static final long EXPORT_CACHE_LIFETIME_MS = TimeUnit.HOURS.toMillis(24);

    private ActivityResultLauncher<Intent> documentLauncher;
    private PluginCall pendingExport;

    @Override
    public void load() {
        // Keep the pending JSON in memory only, outside Capacitor's saved activity state.
        documentLauncher = getBridge().registerForActivityResult(
            new ActivityResultContracts.StartActivityForResult(), this::saveResult);
        getBridge().execute(this::cleanExpiredShares);
    }

    @PluginMethod
    public void shareJson(PluginCall call) {
        String filename = call.getString("filename");
        String json = call.getString("json");
        if (filename == null || !FILENAME.matcher(filename).matches() || json == null || json.isEmpty()) {
            call.reject(getContext().getString(R.string.export_invalid));
            return;
        }

        getBridge().executeOnMainThread(() -> {
            if (getActivity().isFinishing() || getActivity().isDestroyed()) {
                call.reject(getContext().getString(R.string.export_unavailable));
                return;
            }
            new AlertDialog.Builder(getActivity())
                .setTitle(R.string.export_json_title)
                .setItems(new String[] {
                    getContext().getString(R.string.export_save),
                    getContext().getString(R.string.export_share)
                }, (dialog, choice) -> {
                    if (choice == 0) {
                        chooseSaveLocation(call, filename);
                    } else {
                        getBridge().execute(() -> prepareShare(call, filename, json));
                    }
                })
                .setOnCancelListener(dialog -> call.resolve())
                .show();
        });
    }

    private void chooseSaveLocation(PluginCall call, String filename) {
        if (pendingExport != null) {
            call.reject(getContext().getString(R.string.export_unavailable));
            return;
        }
        Intent intent = new Intent(Intent.ACTION_CREATE_DOCUMENT)
            .addCategory(Intent.CATEGORY_OPENABLE)
            .setType(MIME_TYPE)
            .putExtra(Intent.EXTRA_TITLE, filename);
        pendingExport = call;
        try {
            documentLauncher.launch(intent);
        } catch (ActivityNotFoundException | SecurityException error) {
            pendingExport = null;
            call.reject(getContext().getString(R.string.export_save_failed));
        }
    }

    private void saveResult(ActivityResult result) {
        PluginCall call = pendingExport;
        pendingExport = null;
        if (call == null) return;
        if (result.getResultCode() != Activity.RESULT_OK) {
            call.resolve();
            return;
        }
        Intent data = result.getData();
        Uri uri = data == null ? null : data.getData();
        if (uri == null || !ContentResolver.SCHEME_CONTENT.equals(uri.getScheme())) {
            call.reject(getContext().getString(R.string.export_save_failed));
            return;
        }

        getBridge().execute(() -> {
            try (OutputStream stream = getContext().getContentResolver().openOutputStream(uri, "wt")) {
                if (stream == null) throw new IOException("Document provider returned no output stream");
                stream.write(call.getString("json").getBytes(StandardCharsets.UTF_8));
            } catch (IOException | SecurityException | IllegalArgumentException error) {
                call.reject(getContext().getString(R.string.export_save_failed));
                return;
            }
            call.resolve();
        });
    }

    private void prepareShare(PluginCall call, String filename, String json) {
        cleanExpiredShares();
        File directory = new File(getExportCache(), UUID.randomUUID().toString());
        File file = new File(directory, filename);
        try {
            if (!directory.mkdirs()) throw new IOException("Could not create share directory");
            Files.write(file.toPath(), json.getBytes(StandardCharsets.UTF_8));
            Uri uri = FileProvider.getUriForFile(getContext(), getContext().getPackageName() + ".fileprovider", file);
            Intent send = new Intent(Intent.ACTION_SEND)
                .setType(MIME_TYPE)
                .putExtra(Intent.EXTRA_STREAM, uri)
                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            send.setClipData(ClipData.newRawUri(filename, uri));
            getBridge().executeOnMainThread(() -> openShareChooser(call, send));
        } catch (IOException | SecurityException | IllegalArgumentException error) {
            file.delete();
            directory.delete();
            call.reject(getContext().getString(R.string.export_share_failed));
        }
    }

    private void openShareChooser(PluginCall call, Intent send) {
        try {
            if (getActivity().isFinishing() || getActivity().isDestroyed()) {
                call.reject(getContext().getString(R.string.export_unavailable));
                return;
            }
            getActivity().startActivity(Intent.createChooser(send, getContext().getString(R.string.export_share)));
            call.resolve();
        } catch (ActivityNotFoundException | SecurityException error) {
            call.reject(getContext().getString(R.string.export_share_failed));
        }
    }

    private File getExportCache() {
        return new File(getContext().getCacheDir(), EXPORT_CACHE_DIRECTORY);
    }

    private void cleanExpiredShares() {
        File[] directories = getExportCache().listFiles(File::isDirectory);
        if (directories == null) return;
        long cutoff = System.currentTimeMillis() - EXPORT_CACHE_LIFETIME_MS;
        for (File directory : directories) {
            if (directory.lastModified() > cutoff) continue;
            File[] files = directory.listFiles(File::isFile);
            if (files == null) continue;
            for (File file : files) file.delete();
            directory.delete();
        }
    }
}
