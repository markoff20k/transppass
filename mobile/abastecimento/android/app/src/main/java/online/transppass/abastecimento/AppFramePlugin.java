package online.transppass.abastecimento;

import android.view.View;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * Diz ao aplicativo onde a área dele fica dentro da janela (em dp): a janela de abertura do
 * Android põe o símbolo no centro da janela inteira, e a abertura do aplicativo (src/boot.tsx)
 * precisa desenhar o símbolo no mesmo ponto para a troca não aparecer.
 */
@CapacitorPlugin(name = "AppFrame")
public class AppFramePlugin extends Plugin {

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
            call.resolve(ret);
        });
    }
}
