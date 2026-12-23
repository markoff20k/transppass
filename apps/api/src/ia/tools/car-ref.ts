import { z } from 'zod';
import { formatCars, type VehicleLookup } from '../../common/car-ref';

/**
 * Referência de carro da ia.Transppass: uma porta só para toda ferramenta que recebe carro.
 *
 * A regra (como o carro escrito vira o carro do cadastro) mora em common/car-ref.ts, a mesma
 * da busca das listas; aqui ficam só os textos e o campo de entrada das ferramentas.
 */
export * from '../../common/car-ref';

/** Texto único do campo de carro, para a descrição do schema de toda ferramenta. */
export const CAR_REF_DESCRIPTION = 'Carro pelo prefixo do CCO que a tela mostra (ex.: 81759), pelo número do carro (759) ou pela placa';
/** Linha de glossário para o prompt: como o carro se escreve. */
export const CAR_REF_GLOSSARY = 'Carro = prefixo do CCO: 81 + número do carro no lote E8 (81759), 80 + número no lote AR9 (80015). Cite sempre o prefixo, nunca o número interno sozinho.';
/** Campo de carro do schema de entrada (zod), igual em toda ferramenta. */
export const carRefInput = z.string().trim().min(1).max(24).describe(CAR_REF_DESCRIPTION);
/** O mesmo campo no schema JSON que o modelo recebe. */
export const carRefJsonSchema = { type: 'string', description: CAR_REF_DESCRIPTION } as const;

/** A frase de "carro não encontrado" (ou ambíguo), igual em toda ferramenta. */
export function carNotFoundMessage(r: VehicleLookup | string): string {
  const ref = typeof r === 'string' ? r : r.ref;
  if (typeof r !== 'string' && r.status === 'ambiguous') {
    return `"${ref}" serve a mais de um carro (${formatCars(r.candidates, 6)}). Informe o prefixo do CCO completo, por exemplo 81759.`;
  }
  return `Carro "${ref}" não encontrado no cadastro. Informe o prefixo do CCO (ex.: 81759), o número do carro (759) ou a placa.`;
}

/** Saída padrão da ferramenta quando o carro pedido não existe: nunca total zero. */
export function carNotFound(r: VehicleLookup | string): { encontrado: false; erro: string } {
  return { encontrado: false, erro: carNotFoundMessage(r) };
}
