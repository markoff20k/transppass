package online.transppass.abastecimento;

import android.app.Activity;
import android.content.Context;
import android.content.res.Configuration;
import android.graphics.Color;
import android.graphics.drawable.ColorDrawable;
import android.os.Build;
import android.view.View;
import android.view.Window;

import androidx.core.content.ContextCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsControllerCompat;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * A janela do aplicativo vista pela página.
 *
 * 1. Onde a área do aplicativo fica dentro da janela (em dp): a janela de abertura do Android põe o
 *    símbolo no centro da janela inteira, e a abertura do aplicativo (src/boot.tsx) precisa desenhar
 *    o símbolo no mesmo ponto para a troca não aparecer.
 * 2. O tema (src/lib/theme.ts): cor das barras de status e de navegação e dos ícones delas, fundo da
 *    janela e do WebView, o tom da janela de abertura e o aviso de que o aparelho trocou de modo.
 *
 * A escolha do tema ("light", "dark" ou "auto") é a chave "theme" de Preferences; sem escolha, escuro.
 * O tema do manifesto é o escuro: quem nunca escolheu não vê mudança em nenhum Android.
 */
@CapacitorPlugin(name = "AppFrame")
public class AppFramePlugin extends Plugin {

    /** Tom da janela de abertura que o Android mostrou nesta abertura (MainActivity preenche). */
    static boolean splashLight = false;

    /** A escolha guardada por @capacitor/preferences: arquivo "CapacitorStorage", valor em JSON (com aspas). */
    static String storedChoice(Context context) {
        String raw = context.getSharedPreferences("CapacitorStorage", Context.MODE_PRIVATE).getString("theme", null);
        if (raw == null) return "dark";
        String value = raw.replace("\"", "").trim();
        return value.equals("light") || value.equals("auto") ? value : "dark";
    }

    static boolean deviceDark(Configuration config) {
        return (config.uiMode & Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES;
    }

    /** Barras do sistema, fundo da janela e do WebView. Chamar na thread da tela. */
    static void paint(Activity activity, View web, int status, int nav, int background, boolean lightStatus, boolean lightNav) {
        Window window = activity.getWindow();
        // Android 8.0 não escurece os ícones da barra de navegação: barra clara ali os esconderia.
        if (lightNav && Build.VERSION.SDK_INT < Build.VERSION_CODES.O_MR1) {
            nav = ContextCompat.getColor(activity, R.color.nav_fallback);
            lightNav = false;
        }
        window.setStatusBarColor(status);
        window.setNavigationBarColor(nav);
        WindowInsetsControllerCompat bars = WindowCompat.getInsetsController(window, window.getDecorView());
        bars.setAppearanceLightStatusBars(lightStatus);
        bars.setAppearanceLightNavigationBars(lightNav);
        window.setBackgroundDrawable(new ColorDrawable(background));
        if (web != null) web.setBackgroundColor(background);
    }

    @PluginMethod
    public void get(PluginCall call) {
        getActivity().runOnUiThread(() -> {
            View web = getBridge().getWebView();
            View window = getActivity().getWindow().getDecorView();
            int[] at = new int[2];
            web.getLocationInWindow(at);
            float density = getContext().getResources().getDisplayMetrics().density;
            JSObject ret = new JSObject();
            ret.put("top", at[1] / density);
            ret.put("webHeight", web.getHeight() / density);
            ret.put("windowHeight", window.getHeight() / density);
            ret.put("deviceDark", deviceDark(getContext().getResources().getConfiguration()));
            ret.put("splash", splashLight ? "light" : "dark");
            call.resolve(ret);
        });
    }

    @PluginMethod
    public void setBars(PluginCall call) {
        final int status, nav, background;
        try {
            status = Color.parseColor(call.getString("status", ""));
            nav = Color.parseColor(call.getString("nav", ""));
            background = Color.parseColor(call.getString("background", ""));
        } catch (IllegalArgumentException e) {
            call.reject("Cor inválida.");
            return;
        }
        final boolean lightStatus = Boolean.TRUE.equals(call.getBoolean("lightStatus", false));
        final boolean lightNav = Boolean.TRUE.equals(call.getBoolean("lightNav", false));
        getActivity().runOnUiThread(() -> {
            paint(getActivity(), getBridge().getWebView(), status, nav, background, lightStatus, lightNav);
            call.resolve();
        });
    }

    /**
     * A janela de abertura das próximas aberturas, no tom da escolha. Só o Android 13 em diante guarda
     * isso; nos anteriores a janela continua grafite e a abertura do aplicativo faz a passagem.
     */
    @PluginMethod
    public void setSplash(PluginCall call) {
        String choice = call.getString("choice", "dark");
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            int style = "light".equals(choice) ? R.style.AppTheme_Launch_Light : "auto".equals(choice) ? R.style.AppTheme_Launch_Auto : R.style.AppTheme_NoActionBarLaunch;
            getActivity().runOnUiThread(() -> {
                getActivity().getSplashScreen().setSplashScreenTheme(style);
                call.resolve();
            });
            return;
        }
        call.resolve();
    }

    /** O aparelho trocou de modo com o aplicativo aberto (a atividade não é recriada: uiMode está em configChanges). */
    @Override
    protected void handleOnConfigurationChanged(Configuration newConfig) {
        super.handleOnConfigurationChanged(newConfig);
        JSObject state = new JSObject();
        state.put("dark", deviceDark(newConfig));
        notifyListeners("deviceTheme", state);
    }
}
