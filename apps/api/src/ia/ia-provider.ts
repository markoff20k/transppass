import { iaName } from '../common/brand';
import Anthropic from '@anthropic-ai/sdk';
import type { IaProviderKind, IaUsage } from '@app/shared';

/**
 * O que o agente precisa de um provedor de modelo: uma rodada de conversa
 * (com ferramentas e texto em streaming) e uma conclusão simples (para a
 * leitura do mês). A API fala com a Anthropic por aqui; em desenvolvimento e
 * QA, um provedor simulado responde com o mesmo formato, sem chave e sem custo.
 */
export interface IaTurnRequest {
  system: Anthropic.TextBlockParam[];
  messages: Anthropic.MessageParam[];
  tools: Anthropic.Tool[];
  maxTokens: number;
  onText: (delta: string) => void;
  signal?: AbortSignal;
}

export interface IaTurnResult {
  content: Anthropic.ContentBlock[];
  stopReason: Anthropic.Message['stop_reason'];
  usage: IaUsage;
}

export interface IaCompleteRequest {
  system: string;
  prompt: string;
  maxTokens: number;
}

export interface IaCompleteResult {
  text: string;
  usage: IaUsage;
  /**
   * A resposta parou no teto de tokens (o raciocínio do modelo conta nesse teto): o texto pode
   * ter vindo cortado ou nem ter vindo. Ausente no provedor simulado, que nunca corta.
   */
  truncated?: boolean;
}

/** Leitura de uma foto: o modelo recebe a imagem e responde no formato do esquema (JSON). */
export interface IaImageRequest {
  system: string;
  prompt: string;
  /** JPEG em base64, sem o prefixo data:. */
  imageBase64: string;
  /** Esquema JSON da resposta (saída estruturada). */
  schema: Record<string, unknown>;
  maxTokens: number;
  /** Tempo máximo da chamada; sem nova tentativa depois dele. */
  timeoutMs: number;
  signal?: AbortSignal;
}

export interface IaProvider {
  readonly kind: IaProviderKind;
  readonly model: string;
  turn(req: IaTurnRequest): Promise<IaTurnResult>;
  complete(req: IaCompleteRequest): Promise<IaCompleteResult>;
  /** Opcional: provedor que não lê imagem fica sem o método, e quem chama trata como "sem leitura". */
  readImage?(req: IaImageRequest): Promise<IaCompleteResult>;
}

export const IA_PROVIDER = Symbol('IA_PROVIDER');

export const EMPTY_USAGE: IaUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

export const addUsage = (a: IaUsage, b: IaUsage): IaUsage => ({
  input: a.input + b.input,
  output: a.output + b.output,
  cacheRead: a.cacheRead + b.cacheRead,
  cacheWrite: a.cacheWrite + b.cacheWrite,
});

/**
 * O erro do provedor em uma frase para a tela, sem citar fornecedor nem modelo:
 * para o usuário a IA é só a ia.Transppass (o detalhe técnico vai para o log).
 */
export function describeProviderError(err: unknown): string {
  if (err instanceof Anthropic.AuthenticationError || err instanceof Anthropic.PermissionDeniedError) return `o acesso da ${iaName()} está mal configurado; avise o administrador do sistema`;
  if (err instanceof Anthropic.RateLimitError) return `a ${iaName()} está com muitas perguntas agora; tente novamente em instantes`;
  if (err instanceof Anthropic.BadRequestError) return `a ${iaName()} não conseguiu processar esta pergunta`;
  if (err instanceof Anthropic.APIConnectionError) return `a ${iaName()} está fora do ar no momento; tente novamente em alguns minutos`;
  // O código do erro fica só no registro interno (quem chama grava a mensagem original no log).
  if (err instanceof Anthropic.APIError) return `a ${iaName()} não conseguiu responder agora; tente novamente em alguns minutos`;
  return `a ${iaName()} não conseguiu concluir; tente novamente`;
}
