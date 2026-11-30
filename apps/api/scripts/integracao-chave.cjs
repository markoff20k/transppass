/**
 * Gera a chave da integração de dados. A chave vai para o fornecedor (uma vez, por canal
 * seguro); no servidor fica só o SHA-256, em INTEGRACAO_CHAVE_SHA256. Rodar de novo gera
 * uma chave nova: trocar o hash no servidor invalida a anterior na hora.
 */
const { createHash, randomBytes } = require('node:crypto');

const key = `tpi_${randomBytes(32).toString('base64url')}`;
const hash = createHash('sha256').update(key).digest('hex');
console.log('Chave (entregar ao fornecedor, não guardar no servidor):');
console.log(`  ${key}`);
console.log('');
console.log('No .env do servidor:');
console.log(`  INTEGRACAO_CHAVE_SHA256=${hash}`);
