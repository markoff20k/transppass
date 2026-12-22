/**
 * Símbolo provisório do Grupo CSC: as setas duplas do logotipo do site, de braços
 * arredondados, o de cima no verde-água principal e o de baixo no verde-água claro.
 * O logotipo da tela, o loader, o relatório (PDF e Excel) e o desenho do carro usam o mesmo traço.
 */
export const CSC_TEAL = '#01a497';
export const CSC_TEAL_LIGHT = '#8ccec6';

/** Braço de cima e braço de baixo de uma seta (traço de 9, pontas redondas). */
export const CSC_CHEVRON_UP = 'M0 0 L18 15';
export const CSC_CHEVRON_DOWN = 'M18 15 L0 30';
export const CSC_VIEWBOX = '0 0 50 40';
/** Posição de cada seta dentro do viewBox. */
export const CSC_CHEVRON_AT = ['translate(5 5)', 'translate(27 5)'] as const;
