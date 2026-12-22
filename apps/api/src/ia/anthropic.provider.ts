import Anthropic from '@anthropic-ai/sdk';
import { Logger } from '@nestjs/common';
import type { IaUsage } from '@app/shared';
import type { IaCompleteRequest, IaCompleteResult, IaImageRequest, IaProvider, IaTurnRequest, IaTurnResult } from './ia-provider';

/** Fallback no servidor: se o modelo recusar a pergunta, o próprio serviço refaz no modelo de reserva. */
const FALLBACK_BETA = 'server-side-fallback-2026-07-01';

/**
 * Provedor real: a API da Anthropic pelo SDK oficial. O modelo vem de
 * IA_MODEL (Claude Opus 5.5 por padrão); o raciocínio adaptativo fica ligado
 * por padrão nesses modelos e a profundidade é controlada pelo esforço. O
 * texto chega em streaming e a mensagem final traz os blocos de ferramenta e
 * o consumo de tokens (com leitura do cache do prompt de sistema).
 *
 * Recusa: toda chamada vai com `fallbacks: "default"`. Quando o modelo recusa por política,
 * o serviço refaz a mesma chamada no modelo de reserva recomendado para aquele motivo, dentro
 * da mesma resposta; no modelo que não tem reserva, a chamada roda só nele, como antes.
 */
export class AnthropicProvider implements IaProvider {
  readonly kind = 'anthropic' as const;
  private readonly log = new Logger('ia.Transppass');
  private readonly client: Anthropic;

  constructor(
    apiKey: string,
    readonly model: string,
  ) {
    this.client = new Anthropic({ apiKey, maxRetries: 2, timeout: 120_000 });
  }

  async turn(req: IaTurnRequest): Promise<IaTurnResult> {
    const stream = this.client.beta.messages.stream(
      {
        model: this.model,
        max_tokens: req.maxTokens,
        system: req.system,
        tools: req.tools,
        messages: req.messages as Anthropic.Beta.BetaMessageParam[],
        output_config: { effort: 'medium' },
        betas: [FALLBACK_BETA],
        fallbacks: 'default',
      },
      { signal: req.signal },
    );
    stream.on('text', (delta) => req.onText(delta));
    const message = await stream.finalMessage();
    this.logFallback(message, 'resposta');
    return {
      content: echoableContent(message.content) as unknown as Anthropic.ContentBlock[],
      stopReason: message.stop_reason as Anthropic.Message['stop_reason'],
      usage: usageOf(message.usage),
    };
  }

  /** O log registra quando a reserva respondeu (o usuário não vê: para ele, é sempre a ia.Transppass). */
  private logFallback(message: Anthropic.Beta.BetaMessage, what: string): void {
    const served = (message.usage.iterations ?? []).some((it) => it.type === 'fallback_message');
    if (served) this.log.warn(`${what} recusada por ${this.model}; respondida pela reserva (${message.model})`);
  }

  async complete(req: IaCompleteRequest): Promise<IaCompleteResult> {
    const stream = this.client.beta.messages.stream({
      model: this.model,
      max_tokens: req.maxTokens,
      system: req.system,
      messages: [{ role: 'user', content: req.prompt }],
      output_config: { effort: 'medium' },
      betas: [FALLBACK_BETA],
      fallbacks: 'default',
    });
    const message = await stream.finalMessage();
    this.logFallback(message, 'leitura');
    if (message.stop_reason === 'refusal') {
      this.log.warn(`leitura recusada pelo modelo e pela reserva (${message.stop_details?.category ?? 'sem categoria'})`);
    }
    const text = echoableContent(message.content)
      .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === 'text')
      .map((b) => b.text)
      .join('');
    // O raciocínio (sempre ligado nesses modelos) gasta do mesmo teto de max_tokens que o texto:
    // com teto curto, a resposta sai cortada no meio ou só com raciocínio, sem texto nenhum.
    const truncated = message.stop_reason === 'max_tokens';
    if (truncated) {
      this.log.warn(`leitura parou no teto de ${req.maxTokens} tokens (${message.usage.output_tokens} gerados, ${text.length ? `${text.length} caracteres de texto` : 'sem texto'})`);
    }
    return { text, usage: usageOf(message.usage), truncated };
  }

  /**
   * Leitura de uma foto (número do carro, hodômetro, visor da bomba). Resposta curta e no
   * formato do esquema (saída estruturada); esforço baixo e sem nova tentativa, porque quem
   * chama está com a pessoa esperando na bomba. Erro e tempo esgotado sobem para quem chamou.
   */
  async readImage(req: IaImageRequest): Promise<IaCompleteResult> {
    const message = await this.client.beta.messages.create(
      {
        model: this.model,
        max_tokens: req.maxTokens,
        system: req.system,
        messages: [
          {
            role: 'user',
            content: [
              { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: req.imageBase64 } },
              { type: 'text', text: req.prompt },
            ],
          },
        ],
        output_config: { effort: 'low', format: { type: 'json_schema', schema: req.schema } },
        betas: [FALLBACK_BETA],
        fallbacks: 'default',
      },
      { timeout: req.timeoutMs, maxRetries: 0, signal: req.signal },
    );
    this.logFallback(message, 'leitura de foto');
    if (message.stop_reason === 'refusal') {
      this.log.warn(`leitura de foto recusada pelo modelo e pela reserva (${message.stop_details?.category ?? 'sem categoria'})`);
      return { text: '', usage: usageOf(message.usage) };
    }
    const text = echoableContent(message.content)
      .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === 'text')
      .map((b) => b.text)
      .join('');
    return { text, usage: usageOf(message.usage), truncated: message.stop_reason === 'max_tokens' };
  }
}

/**
 * Depois de uma troca de modelo no meio da resposta, o que veio antes do último marcador de
 * troca é do modelo que recusou: o raciocínio e as consultas dele não podem voltar à conversa
 * nem ser executadas. O texto fica (é o começo da resposta que a reserva continuou), e o próprio
 * marcador fica onde apareceu, como o serviço exige ao reenviar a conversa.
 */
export function echoableContent(content: Anthropic.Beta.BetaContentBlock[]): Anthropic.Beta.BetaContentBlock[] {
  let boundary = -1;
  content.forEach((b, i) => {
    if (b.type === 'fallback') boundary = i;
  });
  if (boundary < 0) return content;
  // A ia.Transppass não usa ferramentas do servidor: antes do último marcador ficam o texto e os
  // marcadores (cada um no lugar em que apareceu).
  return content.filter((b, i) => i >= boundary || b.type === 'text' || b.type === 'fallback');
}

function usageOf(u: Anthropic.Usage | Anthropic.Beta.BetaUsage): IaUsage {
  return {
    input: u.input_tokens,
    output: u.output_tokens,
    cacheRead: u.cache_read_input_tokens ?? 0,
    cacheWrite: u.cache_creation_input_tokens ?? 0,
  };
}
