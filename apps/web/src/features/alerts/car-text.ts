/** "Carro 759: …" do aviso vira "Carro 81759: …": o texto vem pronto do servidor com o número do carro. */
export function withCarPrefix(text: string, prefixes: Map<string, string>): string {
  if (prefixes.size === 0) return text;
  return text.replace(/\b([Cc]arro)\s+(\d+)\b/g, (all, word: string, code: string) => {
    const prefix = prefixes.get(code);
    return prefix ? `${word} ${prefix}` : all;
  });
}
