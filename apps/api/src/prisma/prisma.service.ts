import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  constructor() {
    // O padrão do Prisma (5 s por transação) não basta quando a API fala com o banco por rede
    // lenta: uma ação da Garagem faz uma dúzia de consultas na mesma transação. 20 s dá folga
    // sem esconder travamento de verdade.
    super({ transactionOptions: { maxWait: 10_000, timeout: 20_000 } });
  }

  async onModuleInit(): Promise<void> {
    await this.$connect();
  }

  async onModuleDestroy(): Promise<void> {
    await this.$disconnect();
  }
}
