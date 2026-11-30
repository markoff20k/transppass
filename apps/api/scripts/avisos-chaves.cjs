/**
 * Gera o par de chaves VAPID do aviso no celular (Web Push). As duas vão para o .env do
 * servidor; a pública também chega aos aparelhos pela API. Trocar o par desliga os
 * aparelhos já cadastrados: cada pessoa liga de novo no Perfil.
 */
const webpush = require('web-push');

const { publicKey, privateKey } = webpush.generateVAPIDKeys();
console.log('No .env do servidor:');
console.log(`  VAPID_PUBLIC_KEY=${publicKey}`);
console.log(`  VAPID_PRIVATE_KEY=${privateKey}`);
console.log('  VAPID_SUBJECT=mailto:pcm@transppass.com.br');
