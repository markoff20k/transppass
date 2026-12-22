package online.transppass.abastecimento;

import android.os.Bundle;

import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        // Leitor de texto das fotos (plugin do próprio app).
        registerPlugin(TextReaderPlugin.class);
        // Posição da área do aplicativo na janela, para a abertura casar com a do sistema.
        registerPlugin(AppFramePlugin.class);
        super.onCreate(savedInstanceState);
    }
}
