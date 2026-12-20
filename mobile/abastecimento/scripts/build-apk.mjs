// Gera o APK assinado do aplicativo de abastecimento e copia para release/.
// Uso: npm run apk   (faz o build do app, o cap sync e chama o Gradle)
// Precisa do JDK 21 (o do Android Studio serve) e da chave em keystore/ (fora do git).
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const android = join(root, 'android');
const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

if (!existsSync(join(root, 'keystore', 'abastecimento.properties'))) {
  console.error('Falta a chave de assinatura em keystore/abastecimento.properties (guardada fora do git).');
  process.exit(1);
}

// O Capacitor 7 pede o JDK 21: o do Android Studio, a não ser que FUEL_JAVA_HOME diga outro.
const javaHome = process.env.FUEL_JAVA_HOME || 'C:\\Program Files\\Android\\Android Studio\\jbr';
const win = process.platform === 'win32';
execFileSync(win ? join(android, 'gradlew.bat') : './gradlew', ['assembleRelease', '--no-daemon', '-q'], {
  cwd: android,
  stdio: 'inherit',
  shell: win,
  env: { ...process.env, JAVA_HOME: javaHome },
});

// O Gradle deste computador pode mandar o build para outra pasta (init script em ~/.gradle/init.d).
const candidates = [
  join(android, 'app', 'build', 'outputs', 'apk', 'release', 'app-release.apk'),
  join(process.env.LOCALAPPDATA ?? '', 'AxisAppGradleBuild', 'android', '_app', 'outputs', 'apk', 'release', 'app-release.apk'),
];
const apk = candidates.filter(existsSync).sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0];
if (!apk) {
  console.error('O Gradle terminou, mas o APK não foi encontrado em:\n' + candidates.join('\n'));
  process.exit(1);
}
mkdirSync(join(root, 'release'), { recursive: true });
const out = join(root, 'release', `Transppass-Abastecimento-${version}.apk`);
copyFileSync(apk, out);
console.log(`APK pronto: ${out} (${(statSync(out).size / 1048576).toFixed(1)} MB)`);
