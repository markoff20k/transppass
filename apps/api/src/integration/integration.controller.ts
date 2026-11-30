import { BadRequestException, Body, Controller, Get, HttpCode, NotFoundException, Param, ParseUUIDPipe, Post, Query, Req, UseGuards, type PipeTransform } from '@nestjs/common';
import type { Request } from 'express';
import { Public } from '../auth/decorators/public.decorator';
import { IntegrationKeyGuard } from './integration-key.guard';
import { IntegrationService, type BatchResult } from './integration.service';
import { cadastrosBody, manutencaoBody, operacaoBody, rodagemBody } from './integration.schemas';
import type { z, ZodTypeAny } from 'zod';

/** Corpo fora do formato (seção desconhecida, seção que não é lista): 400 com o motivo por extenso. */
class BodyPipe<S extends ZodTypeAny> implements PipeTransform<unknown, z.infer<S>> {
  constructor(private readonly schema: S) {}

  transform(value: unknown): z.infer<S> {
    const parsed = this.schema.safeParse(value ?? {});
    if (parsed.success) return parsed.data;
    const reasons = parsed.error.issues.map((i) => `${i.path.join('.') || 'corpo'}: ${i.message}${'keys' in i ? ` (${(i.keys as string[]).join(', ')})` : ''}`);
    throw new BadRequestException(`Remessa fora do formato. ${reasons.join('; ')}`);
  }
}

/**
 * Integração de dados (v1): o sistema de gestão da Transppass alimenta o PCM por
 * quatro rotas de envio e uma de consulta. Fora do login das pessoas (@Public): quem
 * entra aqui é só a chave da integração (IntegrationKeyGuard).
 */
@Public()
@UseGuards(IntegrationKeyGuard)
@Controller('integracao/v1')
export class IntegrationController {
  constructor(private readonly integration: IntegrationService) {}

  /** Frota, modelos de chassi, almoxarifado, motoristas e cobradores, tabelas de códigos. */
  @Post('cadastros')
  @HttpCode(200)
  cadastros(@Body(new BodyPipe(cadastrosBody)) body: z.infer<typeof cadastrosBody>, @Req() req: Request): Promise<BatchResult> {
    return this.integration.cadastros(body, req.ip ?? null);
  }

  /** Km rodado por carro e dia, km por carro, linha e dia, consumo de diesel e energia. */
  @Post('rodagem')
  @HttpCode(200)
  rodagem(@Body(new BodyPipe(rodagemBody)) body: z.infer<typeof rodagemBody>, @Req() req: Request): Promise<BatchResult> {
    return this.integration.rodagem(body, req.ip ?? null);
  }

  /** Fichas e OS, com os serviços e as peças aplicadas. */
  @Post('manutencao')
  @HttpCode(200)
  manutencao(@Body(new BodyPipe(manutencaoBody)) body: z.infer<typeof manutencaoBody>, @Req() req: Request): Promise<BatchResult> {
    return this.integration.manutencao(body, req.ip ?? null);
  }

  /** Viagens por linha e dia, ocorrências do CCO. */
  @Post('operacao')
  @HttpCode(200)
  operacao(@Body(new BodyPipe(operacaoBody)) body: z.infer<typeof operacaoBody>, @Req() req: Request): Promise<BatchResult> {
    return this.integration.operacao(body, req.ip ?? null);
  }

  /** As últimas remessas recebidas (sem as recusas). */
  @Get('remessas')
  remessas(@Query('limite') limite?: string) {
    return this.integration.listBatches(Math.min(100, Math.max(1, Number(limite) || 20)));
  }

  /** Uma remessa com as linhas recusadas e o motivo. */
  @Get('remessas/:id')
  async remessa(@Param('id', ParseUUIDPipe) id: string) {
    const batch = await this.integration.getBatch(id);
    if (!batch) throw new NotFoundException('Remessa não encontrada');
    return batch;
  }
}
