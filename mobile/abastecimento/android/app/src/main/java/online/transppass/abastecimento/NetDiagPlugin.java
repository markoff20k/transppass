package online.transppass.abastecimento;

import android.annotation.SuppressLint;
import android.app.ActivityManager;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.net.ConnectivityManager;
import android.net.LinkAddress;
import android.net.LinkProperties;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.NetworkInfo;
import android.net.ProxyInfo;
import android.net.http.X509TrustManagerExtensions;
import android.os.Build;
import android.os.PowerManager;
import android.provider.Settings;
import android.system.ErrnoException;
import android.system.OsConstants;
import android.webkit.WebView;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.Inet6Address;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.security.MessageDigest;
import java.security.cert.Certificate;
import java.security.cert.CertificateException;
import java.security.cert.X509Certificate;
import java.text.SimpleDateFormat;
import java.util.Collection;
import java.util.Collections;
import java.util.Date;
import java.util.Enumeration;
import java.util.List;
import java.util.Locale;
import java.util.TimeZone;
import java.util.concurrent.Callable;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;

import javax.net.ssl.HttpsURLConnection;
import javax.net.ssl.SNIHostName;
import javax.net.ssl.SSLContext;
import javax.net.ssl.SSLParameters;
import javax.net.ssl.SSLSession;
import javax.net.ssl.SSLSocket;
import javax.net.ssl.SSLSocketFactory;
import javax.net.ssl.TrustManager;
import javax.net.ssl.TrustManagerFactory;
import javax.net.ssl.X509TrustManager;

/**
 * Diagnóstico de conexão: as verificações que só o Android sabe fazer, uma por método, para a
 * tela "Diagnóstico de conexão" (src/screens/diagnostics.tsx) montar o veredito.
 *
 * Nenhum método grava nada nem precisa de login. Toda falha de rede volta como resultado
 * ({ ok: false, errorClass, error, causes, errno }), nunca como erro da chamada: a tela quer o
 * texto exato da exceção. Cada verificação roda numa linha própria, com prazo: uma rede que
 * engole os pacotes não segura as outras.
 */
@CapacitorPlugin(name = "NetDiag")
public class NetDiagPlugin extends Plugin {

    private final ExecutorService pool = Executors.newCachedThreadPool();

    // ---------------------------------------------------------------------
    // 1. Aparelho e aplicativo

    @PluginMethod
    public void device(PluginCall call) {
        run(call, 4000, () -> {
            Context ctx = getContext();
            JSObject ret = new JSObject();
            ret.put("manufacturer", Build.MANUFACTURER);
            ret.put("brand", Build.BRAND);
            ret.put("model", Build.MODEL);
            ret.put("device", Build.DEVICE);
            ret.put("androidRelease", Build.VERSION.RELEASE);
            ret.put("sdkInt", Build.VERSION.SDK_INT);
            ret.put("securityPatch", Build.VERSION.SECURITY_PATCH);
            ret.put("buildDisplay", Build.DISPLAY);
            // HyperOS e MIUI: a versão do sistema do fabricante.
            String vendorOs = firstProp("ro.mi.os.version.name", "ro.miui.ui.version.name");
            if (vendorOs != null) ret.put("vendorOs", vendorOs);
            String vendorBuild = firstProp("ro.mi.os.version.incremental", "ro.build.version.incremental");
            if (vendorBuild != null) ret.put("vendorBuild", vendorBuild);
            try {
                PackageInfo web = WebView.getCurrentWebViewPackage();
                if (web != null) {
                    ret.put("webViewPackage", web.packageName);
                    ret.put("webViewVersion", web.versionName);
                }
            } catch (Throwable t) {
                ret.put("webViewError", String.valueOf(t));
            }
            try {
                PackageInfo app = ctx.getPackageManager().getPackageInfo(ctx.getPackageName(), 0);
                ret.put("appPackage", app.packageName);
                ret.put("appVersion", app.versionName);
                ret.put("appVersionCode", Build.VERSION.SDK_INT >= 28 ? app.getLongVersionCode() : (long) app.versionCode);
            } catch (Throwable t) {
                ret.put("appError", String.valueOf(t));
            }
            long now = System.currentTimeMillis();
            TimeZone tz = TimeZone.getDefault();
            ret.put("nowMs", now);
            ret.put("timeZone", tz.getID());
            ret.put("utcOffsetMinutes", tz.getOffset(now) / 60000);
            ret.put("autoTime", globalInt(Settings.Global.AUTO_TIME));
            ret.put("autoTimeZone", globalInt(Settings.Global.AUTO_TIME_ZONE));
            return ret;
        });
    }

    // ---------------------------------------------------------------------
    // 2. Rede segundo o Android

    @PluginMethod
    public void network(PluginCall call) {
        run(call, 5000, () -> {
            Context ctx = getContext();
            ConnectivityManager cm = (ConnectivityManager) ctx.getSystemService(Context.CONNECTIVITY_SERVICE);
            JSObject ret = new JSObject();

            Network active = cm.getActiveNetwork();
            ret.put("hasActive", active != null);
            if (active != null) ret.put("active", describe(cm, active));

            // O estado visto por ESTE aplicativo: BLOCKED é o sistema cortando a rede dele.
            try {
                @SuppressWarnings("deprecation")
                NetworkInfo info = cm.getActiveNetworkInfo();
                if (info != null) {
                    JSObject i = new JSObject();
                    i.put("type", info.getTypeName());
                    i.put("state", String.valueOf(info.getState()));
                    i.put("detailedState", String.valueOf(info.getDetailedState()));
                    i.put("connected", info.isConnected());
                    ret.put("activeInfo", i);
                }
            } catch (Throwable t) {
                ret.put("activeInfoError", String.valueOf(t));
            }

            // Todas as redes do aparelho: se existe Wi-Fi com internet aqui e o aplicativo não tem rede ativa, é bloqueio.
            JSArray all = new JSArray();
            try {
                @SuppressWarnings("deprecation")
                Network[] networks = cm.getAllNetworks();
                for (Network n : networks) all.put(describe(cm, n));
            } catch (Throwable t) {
                ret.put("allError", String.valueOf(t));
            }
            ret.put("all", all);

            ret.put("activeMetered", cm.isActiveNetworkMetered());
            // 1 = sem restrição; 2 = economia de dados ligada, mas este aplicativo está liberado; 3 = restrito em segundo plano.
            int restrict = cm.getRestrictBackgroundStatus();
            ret.put("restrictBackground", restrict == ConnectivityManager.RESTRICT_BACKGROUND_STATUS_ENABLED ? "enabled"
                    : restrict == ConnectivityManager.RESTRICT_BACKGROUND_STATUS_WHITELISTED ? "whitelisted" : "disabled");
            ret.put("dataSaver", restrict != ConnectivityManager.RESTRICT_BACKGROUND_STATUS_DISABLED);

            try {
                ProxyInfo proxy = cm.getDefaultProxy();
                if (proxy != null) ret.put("defaultProxy", proxyText(proxy));
            } catch (Throwable ignored) {
                // sem proxy
            }
            String sysProxy = System.getProperty("https.proxyHost");
            if (sysProxy != null && !sysProxy.isEmpty()) ret.put("systemProxy", sysProxy + ":" + System.getProperty("https.proxyPort"));

            ret.put("privateDnsMode", globalString("private_dns_mode"));
            ret.put("privateDnsSpecifier", globalString("private_dns_specifier"));
            ret.put("airplaneMode", globalInt(Settings.Global.AIRPLANE_MODE_ON) == 1);

            try {
                PowerManager pm = (PowerManager) ctx.getSystemService(Context.POWER_SERVICE);
                ret.put("powerSave", pm.isPowerSaveMode());
                ret.put("ignoringBatteryOptimizations", pm.isIgnoringBatteryOptimizations(ctx.getPackageName()));
                ret.put("deviceIdle", pm.isDeviceIdleMode());
            } catch (Throwable ignored) {
                // sem a informação
            }
            if (Build.VERSION.SDK_INT >= 28) {
                try {
                    ActivityManager am = (ActivityManager) ctx.getSystemService(Context.ACTIVITY_SERVICE);
                    ret.put("backgroundRestricted", am.isBackgroundRestricted());
                } catch (Throwable ignored) {
                    // sem a informação
                }
            }
            return ret;
        });
    }

    private JSObject describe(ConnectivityManager cm, Network n) {
        JSObject o = new JSObject();
        o.put("id", String.valueOf(n));
        NetworkCapabilities c = cm.getNetworkCapabilities(n);
        if (c != null) {
            JSArray transports = new JSArray();
            if (c.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)) transports.put("wifi");
            if (c.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR)) transports.put("cellular");
            if (c.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET)) transports.put("ethernet");
            if (c.hasTransport(NetworkCapabilities.TRANSPORT_VPN)) transports.put("vpn");
            if (c.hasTransport(NetworkCapabilities.TRANSPORT_BLUETOOTH)) transports.put("bluetooth");
            o.put("transports", transports);
            o.put("internet", c.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET));
            o.put("validated", c.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED));
            o.put("captivePortal", c.hasCapability(NetworkCapabilities.NET_CAPABILITY_CAPTIVE_PORTAL));
            o.put("metered", !c.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED));
            o.put("restricted", !c.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_RESTRICTED));
            o.put("vpn", !c.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN));
            if (Build.VERSION.SDK_INT >= 28) {
                o.put("suspended", !c.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_SUSPENDED));
                o.put("foreground", c.hasCapability(NetworkCapabilities.NET_CAPABILITY_FOREGROUND));
            }
            o.put("downKbps", c.getLinkDownstreamBandwidthKbps());
            o.put("upKbps", c.getLinkUpstreamBandwidthKbps());
        }
        LinkProperties lp = cm.getLinkProperties(n);
        if (lp != null) {
            o.put("interface", lp.getInterfaceName());
            JSArray dns = new JSArray();
            for (InetAddress a : lp.getDnsServers()) dns.put(a.getHostAddress());
            o.put("dns", dns);
            JSArray addresses = new JSArray();
            for (LinkAddress a : lp.getLinkAddresses()) addresses.put(String.valueOf(a));
            o.put("addresses", addresses);
            if (Build.VERSION.SDK_INT >= 28) {
                o.put("privateDnsActive", lp.isPrivateDnsActive());
                String name = lp.getPrivateDnsServerName();
                if (name != null) o.put("privateDnsServer", name);
            }
            ProxyInfo proxy = lp.getHttpProxy();
            if (proxy != null) o.put("proxy", proxyText(proxy));
            if (Build.VERSION.SDK_INT >= 29) o.put("mtu", lp.getMtu());
        }
        return o;
    }

    private static String proxyText(ProxyInfo p) {
        if (p.getPacFileUrl() != null && !android.net.Uri.EMPTY.equals(p.getPacFileUrl())) return "PAC " + p.getPacFileUrl();
        return p.getHost() + ":" + p.getPort();
    }

    // ---------------------------------------------------------------------
    // 4. Nome do servidor (DNS)

    @PluginMethod
    public void resolve(PluginCall call) {
        String host = call.getString("host", "");
        int timeout = call.getInt("timeoutMs", 8000);
        run(call, timeout, () -> {
            long t0 = System.nanoTime();
            JSObject ret = new JSObject();
            ret.put("host", host);
            try {
                InetAddress[] found = InetAddress.getAllByName(host);
                JSArray addresses = new JSArray();
                for (InetAddress a : found) {
                    JSObject o = new JSObject();
                    o.put("ip", a.getHostAddress());
                    o.put("v6", a instanceof Inet6Address);
                    addresses.put(o);
                }
                ret.put("ok", found.length > 0);
                ret.put("addresses", addresses);
            } catch (Throwable t) {
                fail(ret, t);
            }
            ret.put("ms", since(t0));
            return ret;
        });
    }

    // ---------------------------------------------------------------------
    // 5. Porta (TCP)

    @PluginMethod
    public void tcp(PluginCall call) {
        String ip = call.getString("ip", "");
        int port = call.getInt("port", 443);
        int timeout = call.getInt("timeoutMs", 6000);
        run(call, timeout + 2000, () -> {
            long t0 = System.nanoTime();
            JSObject ret = new JSObject();
            ret.put("ip", ip);
            ret.put("port", port);
            Socket s = new Socket();
            try {
                s.connect(new InetSocketAddress(InetAddress.getByName(ip), port), timeout);
                ret.put("ok", true);
                ret.put("local", String.valueOf(s.getLocalAddress().getHostAddress()));
            } catch (Throwable t) {
                fail(ret, t);
            } finally {
                quiet(s);
            }
            ret.put("ms", since(t0));
            return ret;
        });
    }

    // ---------------------------------------------------------------------
    // 6. Conexão segura (TLS)

    /**
     * Aperto de mãos com o nome do servidor (SNI), em duas etapas.
     *
     * 1. Leitura: uma conexão só para LER o certificado que a rede entregou (com a validação
     *    normal, o Android corta antes e não mostra o certificado). O leitor guarda a cadeia e
     *    RECUSA a conexão em seguida: o aperto de mãos é abortado, nenhuma sessão sem verificação
     *    chega a existir e nenhum dado trafega por ela.
     * 2. Confiança: a cadeia lida passa pelo validador do sistema, o mesmo das chamadas do
     *    aplicativo, e o resultado vai em `trusted`. Só quando ele confia é feito um segundo
     *    aperto de mãos, com a validação normal, para ler o protocolo e a cifra.
     */
    @PluginMethod
    public void tls(PluginCall call) {
        String host = call.getString("host", "");
        String ip = call.getString("ip", null);
        int port = call.getInt("port", 443);
        int timeout = call.getInt("timeoutMs", 8000);
        run(call, timeout * 3 + 3000, () -> {
            long t0 = System.nanoTime();
            JSObject ret = new JSObject();
            ret.put("host", host);
            ret.put("port", port);
            if (ip != null) ret.put("ip", ip);
            ret.put("deviceNowMs", System.currentTimeMillis());
            ret.put("store", trustStore());
            String address = ip != null && !ip.isEmpty() ? ip : host;

            // 1. Leitura da cadeia.
            final X509Certificate[][] seen = new X509Certificate[1][];
            final String[] authType = new String[1];
            Throwable readError = null;
            Socket raw = new Socket();
            SSLSocket ssl = null;
            try {
                SSLContext ctx = SSLContext.getInstance("TLS");
                ctx.init(null, new TrustManager[] { new ChainReader(seen, authType) }, null);
                raw.connect(new InetSocketAddress(InetAddress.getByName(address), port), timeout);
                raw.setSoTimeout(timeout);
                ssl = (SSLSocket) ctx.getSocketFactory().createSocket(raw, host, port, true);
                SSLParameters params = ssl.getSSLParameters();
                params.setServerNames(Collections.singletonList(new SNIHostName(host)));
                ssl.setSSLParameters(params);
                ssl.startHandshake();
                // O leitor sempre recusa: chegar aqui é não ter recebido certificado nenhum.
                readError = new IllegalStateException("o aperto de mãos terminou sem o servidor apresentar certificado");
            } catch (Throwable t) {
                // Com a cadeia lida, o erro é a recusa do próprio leitor, que é o esperado.
                if (seen[0] == null) readError = t;
            } finally {
                quiet(ssl);
                quiet(raw);
            }

            X509Certificate[] chain = seen[0];
            if (chain == null || chain.length == 0) {
                fail(ret, readError != null ? readError : new IllegalStateException("sem certificado"));
                ret.put("ms", since(t0));
                return ret;
            }
            JSArray certs = new JSArray();
            for (X509Certificate c : chain) certs.put(certificate(c));
            ret.put("chain", certs);
            ret.put("hostnameOk", nameMatches(host, chain[0]));

            // 2. A confiança, com o validador do sistema (o mesmo das chamadas do aplicativo).
            boolean trusted = false;
            try {
                TrustManagerFactory tmf = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm());
                tmf.init((KeyStore) null);
                X509TrustManager system = null;
                for (TrustManager tm : tmf.getTrustManagers()) {
                    if (tm instanceof X509TrustManager) {
                        system = (X509TrustManager) tm;
                        break;
                    }
                }
                if (system == null) throw new IllegalStateException("sem validador de certificados no sistema");
                String type = authType[0] != null ? authType[0] : "EC".equals(chain[0].getPublicKey().getAlgorithm()) ? "ECDHE_ECDSA" : "ECDHE_RSA";
                List<X509Certificate> path = new X509TrustManagerExtensions(system).checkServerTrusted(chain, type, host);
                trusted = true;
                JSArray trustedPath = new JSArray();
                for (X509Certificate c : path) trustedPath.put(c.getSubjectX500Principal().getName());
                ret.put("trustedPath", trustedPath);
            } catch (Throwable t) {
                JSObject why = new JSObject();
                fail(why, t);
                ret.put("trustErrorClass", why.getString("errorClass"));
                ret.put("trustError", why.getString("error"));
                try {
                    ret.put("trustCauses", why.getJSONArray("causes"));
                } catch (Throwable ignored) {
                    // sem causas
                }
                // O aperto de mãos de verdade falharia com este mesmo erro.
                fail(ret, t);
            }
            ret.put("trusted", trusted);

            // Com a confiança do sistema, o aperto de mãos de verdade: protocolo, cifra e o nome conferido pelo Android.
            if (trusted) {
                Socket raw2 = new Socket();
                SSLSocket ssl2 = null;
                try {
                    SSLSocketFactory factory = HttpsURLConnection.getDefaultSSLSocketFactory();
                    raw2.connect(new InetSocketAddress(InetAddress.getByName(address), port), timeout);
                    raw2.setSoTimeout(timeout);
                    ssl2 = (SSLSocket) factory.createSocket(raw2, host, port, true);
                    SSLParameters params = ssl2.getSSLParameters();
                    params.setServerNames(Collections.singletonList(new SNIHostName(host)));
                    ssl2.setSSLParameters(params);
                    ssl2.startHandshake();
                    SSLSession session = ssl2.getSession();
                    ret.put("ok", true);
                    ret.put("protocol", session.getProtocol());
                    ret.put("cipher", session.getCipherSuite());
                    try {
                        ret.put("hostnameOk", HttpsURLConnection.getDefaultHostnameVerifier().verify(host, session));
                    } catch (Throwable t) {
                        ret.put("hostnameError", String.valueOf(t));
                    }
                } catch (Throwable t) {
                    fail(ret, t);
                } finally {
                    quiet(ssl2);
                    quiet(raw2);
                }
            }
            ret.put("ms", since(t0));
            return ret;
        });
    }

    /** A recusa do leitor de cadeia: é o fim esperado da conexão de leitura. */
    private static final class ChainRead extends CertificateException {
        ChainRead() {
            super("cadeia lida pelo diagnóstico; conexão de leitura encerrada");
        }
    }

    /**
     * Lê a cadeia que o servidor (ou a rede) entregou e recusa a conexão: nunca aceita certificado
     * nenhum, então nenhuma conexão sem verificação se forma. Ver o comentário de tls().
     */
    private static final class ChainReader implements X509TrustManager {
        private final X509Certificate[][] seen;
        private final String[] authType;

        ChainReader(X509Certificate[][] seen, String[] authType) {
            this.seen = seen;
            this.authType = authType;
        }

        @Override
        public void checkClientTrusted(X509Certificate[] chain, String type) throws CertificateException {
            throw new CertificateException("o diagnóstico não aceita certificado de cliente");
        }

        @Override
        public void checkServerTrusted(X509Certificate[] chain, String type) throws CertificateException {
            seen[0] = chain;
            authType[0] = type;
            throw new ChainRead();
        }

        @Override
        public X509Certificate[] getAcceptedIssuers() {
            return new X509Certificate[0];
        }
    }

    /** O certificado vale para este nome? Pelos nomes alternativos (DNS, com curinga no primeiro rótulo, e IP). */
    private static boolean nameMatches(String host, X509Certificate cert) {
        try {
            Collection<List<?>> names = cert.getSubjectAlternativeNames();
            if (names == null) return false;
            String wanted = host.toLowerCase(Locale.US);
            for (List<?> name : names) {
                if (name.size() < 2 || !(name.get(0) instanceof Integer) || !(name.get(1) instanceof String)) continue;
                int kind = (Integer) name.get(0);
                String value = ((String) name.get(1)).toLowerCase(Locale.US);
                if (kind == 7 && value.equals(wanted)) return true;
                if (kind != 2) continue;
                if (value.equals(wanted)) return true;
                int dot = wanted.indexOf('.');
                if (value.startsWith("*.") && dot > 0 && value.substring(1).equals(wanted.substring(dot))) return true;
            }
        } catch (Throwable ignored) {
            // sem os nomes alternativos
        }
        return false;
    }

    private static JSObject certificate(X509Certificate c) {
        JSObject o = new JSObject();
        o.put("subject", c.getSubjectX500Principal().getName());
        o.put("issuer", c.getIssuerX500Principal().getName());
        o.put("notBeforeMs", c.getNotBefore().getTime());
        o.put("notAfterMs", c.getNotAfter().getTime());
        o.put("serial", c.getSerialNumber().toString(16));
        o.put("signature", c.getSigAlgName());
        o.put("key", c.getPublicKey().getAlgorithm());
        o.put("selfSigned", c.getSubjectX500Principal().equals(c.getIssuerX500Principal()));
        try {
            byte[] hash = MessageDigest.getInstance("SHA-256").digest(c.getEncoded());
            StringBuilder hex = new StringBuilder();
            for (byte b : hash) hex.append(String.format(Locale.US, "%02X", b));
            o.put("sha256", hex.toString());
        } catch (Throwable ignored) {
            // sem a impressão digital
        }
        try {
            Collection<List<?>> names = c.getSubjectAlternativeNames();
            if (names != null) {
                JSArray alt = new JSArray();
                int n = 0;
                for (List<?> name : names) {
                    if (n++ >= 6) break;
                    if (name.size() > 1) alt.put(String.valueOf(name.get(1)));
                }
                o.put("names", alt);
            }
        } catch (Throwable ignored) {
            // sem os nomes alternativos
        }
        return o;
    }

    /** As autoridades que o aparelho conhece: quantas são do sistema, quantas alguém instalou, e se as da Let's Encrypt estão lá. */
    private static JSObject trustStore() {
        JSObject o = new JSObject();
        try {
            KeyStore ks = KeyStore.getInstance("AndroidCAStore");
            ks.load(null);
            int system = 0;
            int user = 0;
            boolean x1 = false;
            boolean x2 = false;
            boolean ye = false;
            JSArray userCas = new JSArray();
            Enumeration<String> aliases = ks.aliases();
            while (aliases.hasMoreElements()) {
                String alias = aliases.nextElement();
                Certificate cert = ks.getCertificate(alias);
                if (!(cert instanceof X509Certificate)) continue;
                String subject = ((X509Certificate) cert).getSubjectX500Principal().getName();
                if (alias.startsWith("user:")) {
                    user++;
                    if (userCas.length() < 5) userCas.put(subject);
                } else {
                    system++;
                    if (subject.contains("CN=ISRG Root X1")) x1 = true;
                    if (subject.contains("CN=ISRG Root X2")) x2 = true;
                    if (subject.contains("CN=Root YE")) ye = true;
                }
            }
            o.put("system", system);
            o.put("user", user);
            o.put("userCas", userCas);
            o.put("isrgRootX1", x1);
            o.put("isrgRootX2", x2);
            o.put("rootYE", ye);
        } catch (Throwable t) {
            o.put("error", String.valueOf(t));
        }
        return o;
    }

    // ---------------------------------------------------------------------
    // 3 e 7. Chamada HTTP pelo Android (HttpURLConnection), sem login e sem corpo

    @PluginMethod
    public void http(PluginCall call) {
        String url = call.getString("url", "");
        int timeout = call.getInt("timeoutMs", 10000);
        run(call, timeout * 2 + 3000, () -> {
            long t0 = System.nanoTime();
            JSObject ret = new JSObject();
            ret.put("url", url);
            HttpURLConnection c = null;
            try {
                c = (HttpURLConnection) new URL(url).openConnection();
                c.setRequestMethod("GET");
                c.setConnectTimeout(timeout);
                c.setReadTimeout(timeout);
                c.setInstanceFollowRedirects(false);
                c.setUseCaches(false);
                c.setRequestProperty("Accept", "application/json");
                c.setRequestProperty("Connection", "close");
                int status = c.getResponseCode();
                ret.put("deviceNowMs", System.currentTimeMillis());
                ret.put("ok", true);
                ret.put("status", status);
                String date = c.getHeaderField("Date");
                if (date != null) {
                    ret.put("date", date);
                    long ms = c.getHeaderFieldDate("Date", 0);
                    if (ms > 0) ret.put("dateMs", ms);
                }
                putHeader(ret, "server", c.getHeaderField("Server"));
                putHeader(ret, "via", c.getHeaderField("Via"));
                putHeader(ret, "location", c.getHeaderField("Location"));
                ret.put("usingProxy", c.usingProxy());
            } catch (Throwable t) {
                fail(ret, t);
            } finally {
                if (c != null) c.disconnect();
            }
            ret.put("ms", since(t0));
            return ret;
        });
    }

    /**
     * GET por HTTP simples (porta 80), escrito direto no soquete: serve para saber se a internet
     * sai mesmo quando a conexão segura falha (relógio errado, inspeção) e para ler a hora de fora.
     * Um portal de login responde aqui com outra coisa que não o 204 esperado.
     */
    @PluginMethod
    public void plainHttp(PluginCall call) {
        String host = call.getString("host", "");
        String path = call.getString("path", "/");
        int port = call.getInt("port", 80);
        int timeout = call.getInt("timeoutMs", 8000);
        run(call, timeout * 2 + 3000, () -> {
            long t0 = System.nanoTime();
            JSObject ret = new JSObject();
            ret.put("url", "http://" + host + (port == 80 ? "" : ":" + port) + path);
            Socket s = new Socket();
            try {
                s.connect(new InetSocketAddress(InetAddress.getByName(host), port), timeout);
                s.setSoTimeout(timeout);
                OutputStream out = s.getOutputStream();
                out.write(("GET " + path + " HTTP/1.1\r\nHost: " + host + "\r\nUser-Agent: abastecimento-diagnostico\r\nAccept: */*\r\nConnection: close\r\n\r\n").getBytes(StandardCharsets.US_ASCII));
                out.flush();
                InputStream in = s.getInputStream();
                ByteArrayOutputStream head = new ByteArrayOutputStream();
                byte[] buf = new byte[1024];
                int n;
                while (head.size() < 8192 && (n = in.read(buf)) > 0) {
                    head.write(buf, 0, n);
                    if (new String(head.toByteArray(), StandardCharsets.ISO_8859_1).contains("\r\n\r\n")) break;
                }
                ret.put("deviceNowMs", System.currentTimeMillis());
                String[] lines = new String(head.toByteArray(), StandardCharsets.ISO_8859_1).split("\r\n");
                String statusLine = lines.length > 0 ? lines[0] : "";
                ret.put("statusLine", statusLine);
                String[] parts = statusLine.split(" ");
                if (parts.length >= 2 && statusLine.startsWith("HTTP/")) {
                    ret.put("ok", true);
                    ret.put("status", Integer.parseInt(parts[1]));
                } else {
                    ret.put("ok", false);
                    ret.put("errorClass", "ProtocolException");
                    ret.put("error", "resposta que não é HTTP: " + (statusLine.length() > 80 ? statusLine.substring(0, 80) : statusLine));
                }
                for (int i = 1; i < lines.length; i++) {
                    String line = lines[i];
                    if (line.isEmpty()) break;
                    int colon = line.indexOf(':');
                    if (colon < 0) continue;
                    String name = line.substring(0, colon).trim().toLowerCase(Locale.US);
                    String value = line.substring(colon + 1).trim();
                    if (name.equals("date")) {
                        ret.put("date", value);
                        try {
                            SimpleDateFormat f = new SimpleDateFormat("EEE, dd MMM yyyy HH:mm:ss zzz", Locale.US);
                            Date d = f.parse(value);
                            if (d != null) ret.put("dateMs", d.getTime());
                        } catch (Throwable ignored) {
                            // data em outro formato
                        }
                    } else if (name.equals("location") || name.equals("server") || name.equals("via")) {
                        ret.put(name, value);
                    }
                }
            } catch (Throwable t) {
                fail(ret, t);
            } finally {
                quiet(s);
            }
            ret.put("ms", since(t0));
            return ret;
        });
    }

    // ---------------------------------------------------------------------
    // Relatório: compartilhar e copiar

    @PluginMethod
    public void share(PluginCall call) {
        String text = call.getString("text", "");
        String title = call.getString("title", "Diagnóstico de conexão");
        try {
            Intent send = new Intent(Intent.ACTION_SEND);
            send.setType("text/plain");
            send.putExtra(Intent.EXTRA_SUBJECT, title);
            send.putExtra(Intent.EXTRA_TEXT, text);
            getActivity().startActivity(Intent.createChooser(send, title));
            call.resolve();
        } catch (Throwable t) {
            call.reject("Não foi possível abrir o compartilhamento.", t.getClass().getSimpleName());
        }
    }

    @PluginMethod
    public void copy(PluginCall call) {
        String text = call.getString("text", "");
        getActivity().runOnUiThread(() -> {
            try {
                ClipboardManager clipboard = (ClipboardManager) getContext().getSystemService(Context.CLIPBOARD_SERVICE);
                clipboard.setPrimaryClip(ClipData.newPlainText("Diagnóstico de conexão", text));
                call.resolve();
            } catch (Throwable t) {
                call.reject("Não foi possível copiar.", t.getClass().getSimpleName());
            }
        });
    }

    // ---------------------------------------------------------------------
    // Apoio

    /** Roda a verificação fora da linha dos plugins, com prazo: quem estoura volta como falha, não fica pendurado. */
    private void run(PluginCall call, int timeoutMs, Callable<JSObject> work) {
        final Future<JSObject> job;
        try {
            job = pool.submit(work);
        } catch (Throwable t) {
            call.reject(String.valueOf(t.getMessage()), t.getClass().getSimpleName());
            return;
        }
        pool.execute(() -> {
            try {
                call.resolve(job.get(timeoutMs, TimeUnit.MILLISECONDS));
            } catch (TimeoutException e) {
                job.cancel(true);
                JSObject ret = new JSObject();
                ret.put("ok", false);
                ret.put("errorClass", "Timeout");
                ret.put("error", "sem resposta em " + timeoutMs + " ms");
                ret.put("ms", timeoutMs);
                call.resolve(ret);
            } catch (Throwable t) {
                Throwable cause = t.getCause() != null ? t.getCause() : t;
                JSObject ret = new JSObject();
                fail(ret, cause);
                call.resolve(ret);
            }
        });
    }

    /** A falha como o Android a descreve: a classe, o texto, a fila de causas e o código do sistema (EPERM, ECONNREFUSED...). */
    private static void fail(JSObject ret, Throwable t) {
        ret.put("ok", false);
        ret.put("errorClass", t.getClass().getSimpleName());
        ret.put("error", String.valueOf(t.getMessage()));
        JSArray causes = new JSArray();
        Throwable c = t.getCause();
        int depth = 0;
        Throwable at = t;
        while (at != null && depth < 8) {
            if (at instanceof ErrnoException) ret.put("errno", OsConstants.errnoName(((ErrnoException) at).errno));
            at = at.getCause();
            depth++;
        }
        depth = 0;
        while (c != null && depth < 6) {
            causes.put(c.getClass().getSimpleName() + ": " + c.getMessage());
            c = c.getCause();
            depth++;
        }
        ret.put("causes", causes);
    }

    private static void putHeader(JSObject ret, String key, String value) {
        if (value != null && !value.isEmpty()) ret.put(key, value);
    }

    private static long since(long t0) {
        return (System.nanoTime() - t0) / 1_000_000L;
    }

    private static void quiet(Socket s) {
        if (s == null) return;
        try {
            s.close();
        } catch (Throwable ignored) {
            // já fechado
        }
    }

    private int globalInt(String key) {
        try {
            return Settings.Global.getInt(getContext().getContentResolver(), key, -1);
        } catch (Throwable t) {
            return -1;
        }
    }

    private String globalString(String key) {
        try {
            String v = Settings.Global.getString(getContext().getContentResolver(), key);
            return v == null ? "" : v;
        } catch (Throwable t) {
            return "";
        }
    }

    /** Propriedade do sistema (versão do HyperOS ou da MIUI); nulo quando o aparelho não a tem ou não deixa ler. */
    @SuppressLint("PrivateApi")
    private static String firstProp(String... keys) {
        try {
            Class<?> props = Class.forName("android.os.SystemProperties");
            java.lang.reflect.Method get = props.getMethod("get", String.class);
            for (String key : keys) {
                Object v = get.invoke(null, key);
                if (v instanceof String && !((String) v).isEmpty()) return (String) v;
            }
        } catch (Throwable ignored) {
            // aparelho sem a propriedade
        }
        return null;
    }

    @Override
    protected void handleOnDestroy() {
        pool.shutdownNow();
        super.handleOnDestroy();
    }
}
