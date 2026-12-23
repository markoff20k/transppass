package online.transppass.abastecimento;

import android.os.Build;
import android.os.Bundle;

import androidx.core.content.ContextCompat;

import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        // Leitor de texto das fotos (plugin do próprio app).
        registerPlugin(TextReaderPlugin.class);
        // Posição da área do aplicativo na janela, para a abertura casar com a do sistema.
        registerPlugin(AppFramePlugin.class);
        registerPlugin(NetDiagPlugin.class); // Diagnóstico de conexão: rede, DNS, porta, certificado e servidor vistos pelo Android.
        // Tema claro (src/lib/theme.ts): a escolha e o modo do aparelho são lidos antes de a janela aparecer.
        String theme = AppFramePlugin.storedChoice(this);
        boolean light = theme.equals("light") || (theme.equals("auto") && !AppFramePlugin.deviceDark(getResources().getConfiguration()));
        // Só o Android 13 em diante abre a janela de abertura no tom da escolha (AppFramePlugin.setSplash).
        AppFramePlugin.splashLight = light && Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU;
        super.onCreate(savedInstanceState);
        // Com o tema claro, as barras e o fundo já nascem claros, como na abertura do aplicativo; no
        // Android até o 12 a janela de abertura é grafite, e elas ficam grafite até a abertura fazer a passagem.
        if (AppFramePlugin.splashLight) {
            int chapa = ContextCompat.getColor(this, R.color.chassis_light);
            AppFramePlugin.paint(this, getBridge().getWebView(), chapa, chapa, chapa, true, true);
        }
    }
}
