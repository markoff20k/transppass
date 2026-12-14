import { Injectable, PipeTransform } from '@nestjs/common';
import type { ZodType, ZodTypeDef } from 'zod';

/**
 * Usa os schemas de @app/shared como validação de entrada da API,
 * garantindo que front e back validem exatamente a mesma regra.
 * O ZodError é convertido em 422 pelo HttpExceptionFilter.
 */
@Injectable()
export class ZodValidationPipe<T> implements PipeTransform<unknown, T> {
  // A entrada do schema pode ter outro formato que a saída (lista separada por vírgula que vira lista): T é a saída.
  constructor(private readonly schema: ZodType<T, ZodTypeDef, unknown>) {}

  transform(value: unknown): T {
    return this.schema.parse(value);
  }
}
