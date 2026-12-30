import { Inject, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import * as argon2 from 'argon2';
import { UserRole } from '@prisma/client';
import type { IaStreamEvent } from '@app/shared';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../common/audit.service';
import { spDayOf, spDayStart } from '../common/schedule-day-range';
import { IaService } from '../ia/ia.service';
import { WHATSAPP_CONFIG, type WhatsappConfig } from './whatsapp.config';
import { WhatsappSenderService } from './whatsapp-sender.service';
import { formatAnswerForWhatsapp } from './whatsapp-format';
import { maskPhone, parseCredentials, phoneKey, sameRegistration } from './whatsapp-phone';
import { LOCK_MINUTES, QUESTION_MAX_CHARS, QUESTIONS_PER_HOUR, TEXTS } from './whatsapp-texts';

/** Como a conversa aberta pelo WhatsApp fica marcada em AiConversation.context. */
export const WHATSAPP_CONTEXT = 'whatsapp';
/** A trilha de auditoria guarda a sessão do dia: entidade, com a chave do telefone em entityId. */
export const SESSION_ENTITY = 'WhatsappSession';
export const ACTION_LOGIN = 'whatsapp.login';
export const ACTION_LOGIN_FAILED = 'whatsapp.login-failed';
export const ACTION_LOGOUT = 'whatsapp.logout';

/**
 * Perfis que não usam a ia.Transppass: o abastecedor trabalha só no aplicativo da bomba (no web
 * ele vê apenas o próprio perfil). Conta com senha provisória também fica de fora, como no web.
 */
export const DENIED_ROLES: UserRole[] = [UserRole.ABASTECEDOR];

/** O mesmo limite do PIN no aplicativo de abastecimento: 5 erros em 15 minutos travam até a janela passar. */
export const MAX_FAILURES = 5;
export const FAILURE_WINDOW_MS = LOCK_MINUTES * 60_000;
/** Por quanto tempo a pergunta enviada antes da identificação fica guardada (só em memória). */
export const PENDING_TTL_MS = 10 * 60_000;
/** Aviso reentregue pela Meta muito depois (o servidor esteve fora): a mensagem velha não é respondida. */
export const STALE_MS = 15 * 60_000;
/** O teto de uma resposta: passou disso, a rodada é interrompida. */
export const ANSWER_TIMEOUT_MS = 4 * 60_000;
const HOUR_MS = 3_600_000;
const TEXT_ONLY_EVERY_MS = 10 * 60_000;
const DEDUP_TTL_MS = 24 * HOUR_MS;
const MEMORY_CAP = 5000;

/** Tipos de aviso que não pedem resposta nenhuma. */
const SILENT_TYPES = new Set(['reaction', 'system']);

/** Uma mensagem recebida, já tirada do envelope do webhook. */
export interface IncomingMessage {
  id: string;
  /** O número de quem escreveu, como a Meta manda (só números, com o código do país). */
  from: string;
  type: string;
  text?: string;
  /** Quando a pessoa enviou. */
  sentAt?: Date;
}

interface Candidate {
  id: string;
  name: string;
  registration: string | null;
  phone: string | null;
  pinHash: string | null;
  pinSetAt: Date | null;
}

const fold = (s: string) => s.trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[.!?"']/g, '').replace(/\s+/g, ' ');
const isExit = (t: string) => fold(t) === 'sair';
const isNewConversation = (t: string) => fold(t) === 'nova conversa';
/** Mensagem curta, só de números e rótulos (uma tentativa de RE e PIN mal escrita): nunca vira pergunta guardada. */
const looksLikeCredentials = (t: string) => t.length <= 80 && /\d{4,}/.test(t) && !/[a-zà-ÿ]{3,}/i.test(t.replace(/\b(matr[ií]cula|registro|senha|pin)\b/gi, ''));

/**
 * ia.Transppass pelo WhatsApp: a pessoa pergunta pelo número da empresa e recebe a resposta ali.
 *
 * É o MESMO agente do web: a pergunta entra em IaService.send, com as mesmas consultas, travas e
 * conversas gravadas (a conversa do dia aparece depois na Mesa de análise). O que este serviço
 * acrescenta é a porta: quem é a pessoa (telefone do cadastro + RE + PIN, uma vez por dia), os
 * comandos "sair" e "nova conversa", os limites e a conversão da resposta em texto de WhatsApp.
 *
 * A sessão do dia fica na trilha de auditoria (nenhuma tabela nova). O que é só de momento (a
 * pergunta à espera da identificação, quem está sendo respondido, a cota por hora, os avisos já
 * vistos) fica em memória: perde-se num reinício, sem prejuízo além de repetir a pergunta.
 */
@Injectable()
export class WhatsappService {
  private readonly log = new Logger('WhatsApp');
  /** Trocável nos testes. */
  clock: () => Date = () => new Date();

  private readonly seen = new Map<string, number>();
  private readonly pending = new Map<string, { text: string; at: number }>();
  private readonly busy = new Set<string>();
  private readonly asked = new Map<string, number[]>();
  private readonly refused = new Map<string, string>();
  private readonly textOnlyAt = new Map<string, number>();
  /** Uma fila por telefone para a parte rápida (identificar e decidir): duas mensagens seguidas não se atropelam. */
  private readonly lanes = new Map<string, Promise<unknown>>();

  constructor(
    @Inject(WHATSAPP_CONFIG) private readonly config: WhatsappConfig | null,
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly ia: IaService,
    private readonly sender: WhatsappSenderService,
  ) {}

  get enabled(): boolean {
    return this.config !== null;
  }

  // --- O envelope do webhook ------------------------------------------------------

  /** As mensagens recebidas de um aviso da Meta. Avisos de entrega e leitura (statuses) e de outro número ficam de fora. */
  messagesOf(body: unknown): IncomingMessage[] {
    const out: IncomingMessage[] = [];
    const root = body as { object?: unknown; entry?: unknown } | null;
    if (!root || root.object !== 'whatsapp_business_account' || !Array.isArray(root.entry)) return out;
    for (const entry of root.entry as { changes?: unknown }[]) {
      if (!Array.isArray(entry?.changes)) continue;
      for (const change of entry.changes as { field?: unknown; value?: { metadata?: { phone_number_id?: unknown }; messages?: unknown } }[]) {
        if (change?.field !== 'messages' || !change.value) continue;
        if (String(change.value.metadata?.phone_number_id ?? '') !== this.config?.phoneNumberId) continue;
        if (!Array.isArray(change.value.messages)) continue;
        for (const m of change.value.messages as { id?: unknown; from?: unknown; type?: unknown; timestamp?: unknown; text?: { body?: unknown } }[]) {
          if (typeof m?.id !== 'string' || !m.id) continue;
          // Sem o número de quem escreveu (conta que só expõe o nome de usuário) não há como conferir o cadastro.
          if (typeof m.from !== 'string' || !m.from) {
            this.log.warn('mensagem sem o número de origem: ignorada');
            continue;
          }
          const seconds = Number(m.timestamp);
          out.push({
            id: m.id,
            from: m.from,
            type: typeof m.type === 'string' ? m.type : 'unknown',
            text: typeof m.text?.body === 'string' ? m.text.body : undefined,
            sentAt: Number.isFinite(seconds) && seconds > 0 ? new Date(seconds * 1000) : undefined,
          });
        }
      }
    }
    return out;
  }

  /** Trata um aviso inteiro. O controller já respondeu 200 à Meta; nada aqui lança. */
  async handleWebhook(body: unknown): Promise<void> {
    if (!this.config) return;
    await Promise.all(this.messagesOf(body).map((m) => this.handleMessage(m)));
  }

  /** Trata uma mensagem recebida, do começo ao fim (inclusive a resposta da ia.Transppass). */
  async handleMessage(msg: IncomingMessage): Promise<void> {
    if (!this.config) return;
    const now = this.clock().getTime();
    if (this.isDuplicate(msg.id, now)) return;
    if (msg.sentAt && now - msg.sentAt.getTime() > STALE_MS) {
      this.log.warn(`mensagem antiga de ${maskPhone(msg.from)} ignorada (reentrega)`);
      return;
    }
    try {
      const lane = phoneKey(msg.from) ?? msg.from;
      const work = await this.inLane(lane, () => this.decide(msg));
      if (work) await work();
    } catch (err) {
      // O texto do erro pode trazer dado do pedido: só o tipo e o começo, e nunca o conteúdo da mensagem.
      this.log.error(`falha ao tratar mensagem de ${maskPhone(msg.from)}: ${err instanceof Error ? err.message.slice(0, 200) : 'erro'}`);
      await this.sender.sendText(msg.from, TEXTS.failed());
    }
  }

  // --- A decisão (rápida, uma por vez por telefone) -----------------------------------

  private async decide(msg: IncomingMessage): Promise<(() => Promise<void>) | null> {
    const now = this.clock();
    const key = phoneKey(msg.from);
    const candidates = key ? await this.candidates(key) : [];
    if (!key || candidates.length === 0) {
      // Uma resposta curta por dia para o número que não está liberado; depois, silêncio.
      const day = spDayOf(now);
      if (this.refused.get(msg.from) !== day) {
        this.remember(this.refused, msg.from, day);
        await this.sender.sendText(msg.from, TEXTS.notAllowed());
      }
      return null;
    }
    void this.sender.markRead(msg.id);

    if (msg.type !== 'text') {
      if (SILENT_TYPES.has(msg.type)) return null;
      if (now.getTime() - (this.textOnlyAt.get(key) ?? 0) >= TEXT_ONLY_EVERY_MS) {
        this.remember(this.textOnlyAt, key, now.getTime());
        await this.sender.sendText(msg.from, TEXTS.textOnly());
      }
      return null;
    }
    const text = (msg.text ?? '').trim();
    if (!text) return null;

    const user = await this.sessionUser(key, candidates, now);
    return user ? this.identified(user, key, msg.from, text, now) : this.unidentified(candidates, key, msg.from, text, now);
  }

  private async unidentified(candidates: Candidate[], key: string, from: string, text: string, now: Date): Promise<(() => Promise<void>) | null> {
    const creds = parseCredentials(text);
    if (!creds) {
      if (isExit(text)) {
        await this.sender.sendText(from, TEXTS.notLoggedIn());
        return null;
      }
      // A pergunta que chegou antes da identificação espera alguns minutos; tentativa de RE e PIN mal escrita, nunca.
      const keep = !isNewConversation(text) && !looksLikeCredentials(text) && text.length <= QUESTION_MAX_CHARS;
      if (keep) this.remember(this.pending, key, { text, at: now.getTime() });
      await this.sender.sendText(from, keep ? TEXTS.askCredentialsKeepQuestion() : TEXTS.askCredentials());
      return null;
    }

    if (await this.isLocked(key, now)) {
      await this.sender.sendText(from, TEXTS.locked());
      return null;
    }
    // O RE só vale para a conta cujo telefone é este: RE de outra pessoa falha como PIN errado.
    const user = candidates.find((u) => sameRegistration(u.registration, creds.re));
    const ok = !!user?.pinHash && (await argon2.verify(user.pinHash, creds.pin));
    if (!user || !ok) {
      await this.audit.write({ actorId: user?.id, action: ACTION_LOGIN_FAILED, entity: SESSION_ENTITY, entityId: key, after: { phone: from }, userAgent: 'whatsapp' });
      this.log.warn(`identificação recusada para ${maskPhone(from)}`);
      await this.sender.sendText(from, TEXTS.wrongCredentials());
      return null;
    }

    await this.audit.write({ actorId: user.id, action: ACTION_LOGIN, entity: SESSION_ENTITY, entityId: key, after: { phone: from }, userAgent: 'whatsapp' });
    this.log.log(`${user.id} identificado por ${maskPhone(from)}`);
    const waiting = this.pending.get(key);
    this.pending.delete(key);
    const question = waiting && now.getTime() - waiting.at <= PENDING_TTL_MS ? waiting.text : null;
    const blocked = question ? this.reserve(user.id, now) : null;
    const firstName = user.name.trim().split(/\s+/)[0] ?? '';
    await this.sender.sendText(from, `${TEXTS.welcome(firstName)}\n\n${question && !blocked ? TEXTS.welcomePending() : TEXTS.welcomeAsk()}`);
    return question && !blocked ? () => this.answer(user, from, question) : null;
  }

  private async identified(user: Candidate, key: string, from: string, text: string, now: Date): Promise<(() => Promise<void>) | null> {
    if (isExit(text)) {
      await this.audit.write({ actorId: user.id, action: ACTION_LOGOUT, entity: SESSION_ENTITY, entityId: key, after: { phone: from }, userAgent: 'whatsapp' });
      this.pending.delete(key);
      await this.sender.sendText(from, TEXTS.loggedOut());
      return null;
    }
    // RE e PIN de novo com a sessão aberta: a mensagem nunca segue para a IA nem fica gravada.
    if (parseCredentials(text)) {
      await this.sender.sendText(from, TEXTS.alreadyIdentified());
      return null;
    }
    if (isNewConversation(text)) {
      if (this.busy.has(user.id)) {
        await this.sender.sendText(from, TEXTS.busy());
        return null;
      }
      await this.ia.createConversation(user.id, undefined, WHATSAPP_CONTEXT);
      await this.sender.sendText(from, TEXTS.newConversation());
      return null;
    }
    if (text.length > QUESTION_MAX_CHARS) {
      await this.sender.sendText(from, TEXTS.tooLong());
      return null;
    }
    const blocked = this.reserve(user.id, now);
    if (blocked) {
      await this.sender.sendText(from, blocked);
      return null;
    }
    return () => this.answer(user, from, text);
  }

  // --- A pergunta: a mesma rodada do web ------------------------------------------------

  /** Reserva a vez da pessoa: uma pergunta por vez e a cota por hora. Devolve o texto da recusa, ou null quando pode seguir. */
  private reserve(userId: string, now: Date): string | null {
    if (this.busy.has(userId)) return TEXTS.busy();
    const recent = (this.asked.get(userId) ?? []).filter((at) => now.getTime() - at < HOUR_MS);
    if (recent.length >= QUESTIONS_PER_HOUR) {
      this.asked.set(userId, recent);
      return TEXTS.rateLimited();
    }
    this.remember(this.asked, userId, [...recent, now.getTime()]);
    this.busy.add(userId);
    return null;
  }

  /** Roda a pergunta na conversa do dia e envia a resposta. A vez já foi reservada em `reserve`. */
  private async answer(user: Candidate, from: string, question: string): Promise<void> {
    const started = Date.now();
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), ANSWER_TIMEOUT_MS);
    try {
      const conversationId = await this.conversationOfToday(user.id);
      let answer: { text: string; error: string | null } | null = null;
      const emit = (e: IaStreamEvent) => {
        if (e.type === 'done') answer = { text: e.message.text, error: e.message.error };
      };
      // A pergunta entra como digitada, sem prefixo de tela: para o agente é uma pergunta como as do painel.
      await this.ia.send(user.id, conversationId, { text: question, origin: 'typed' }, emit, abort.signal);
      const done = answer as { text: string; error: string | null } | null;
      const messages = done ? formatAnswerForWhatsapp(done.text, { webUrl: this.config?.webUrl }) : [];
      const sent = await this.sender.sendTexts(from, messages.length ? messages : [TEXTS.failed()]);
      this.log.log(`pergunta de ${user.id} ${done?.error ? 'com falha' : 'respondida'} em ${Date.now() - started} ms (${messages.length} mensagem(ns)${sent ? '' : ', envio falhou'})`);
    } catch (err) {
      const off = err instanceof ServiceUnavailableException;
      this.log.warn(`pergunta de ${user.id} sem resposta: ${off ? 'IA desligada' : err instanceof Error ? err.message.slice(0, 200) : 'erro'}`);
      await this.sender.sendText(from, off ? TEXTS.unavailable() : TEXTS.failed());
    } finally {
      clearTimeout(timer);
      this.busy.delete(user.id);
    }
  }

  /** A conversa de hoje da pessoa no WhatsApp (a mais nova do dia de São Paulo); sem nenhuma, abre uma. */
  private async conversationOfToday(userId: string): Promise<string> {
    const since = spDayStart(spDayOf(this.clock()));
    const last = await this.prisma.aiConversation.findFirst({
      where: { userId, context: WHATSAPP_CONTEXT, createdAt: { gte: since } },
      orderBy: { createdAt: 'desc' },
      select: { id: true },
    });
    return last?.id ?? (await this.ia.createConversation(userId, undefined, WHATSAPP_CONTEXT)).id;
  }

  // --- Quem é a pessoa -------------------------------------------------------------------

  /** As contas ativas, com acesso à IA, cujo telefone do cadastro é este número. */
  private async candidates(key: string): Promise<Candidate[]> {
    const rows = await this.prisma.user.findMany({
      where: { isActive: true, mustChangePassword: false, phone: { not: null }, role: { notIn: DENIED_ROLES } },
      select: { id: true, name: true, registration: true, phone: true, pinHash: true, pinSetAt: true },
    });
    return rows.filter((u) => phoneKey(u.phone) === key);
  }

  /**
   * Quem está identificado neste telefone hoje: o último registro de entrada ou saída do telefone
   * desde a meia-noite de São Paulo. Vale só enquanto a conta seguir ativa, com acesso e com este
   * telefone no cadastro (a lista de candidatos), e enquanto o PIN não for trocado depois da entrada.
   */
  private async sessionUser(key: string, candidates: Candidate[], now: Date): Promise<Candidate | null> {
    const last = await this.prisma.auditLog.findFirst({
      where: { entity: SESSION_ENTITY, entityId: key, action: { in: [ACTION_LOGIN, ACTION_LOGOUT] }, createdAt: { gte: spDayStart(spDayOf(now)) } },
      orderBy: { createdAt: 'desc' },
      select: { action: true, actorId: true, createdAt: true },
    });
    if (!last || last.action !== ACTION_LOGIN || !last.actorId) return null;
    const user = candidates.find((u) => u.id === last.actorId) ?? null;
    if (user?.pinSetAt && user.pinSetAt.getTime() > last.createdAt.getTime()) return null;
    return user;
  }

  /** Travado: as últimas 5 tentativas do telefone nos últimos 15 minutos foram todas erradas. */
  private async isLocked(key: string, now: Date): Promise<boolean> {
    const recent = await this.prisma.auditLog.findMany({
      where: { entity: SESSION_ENTITY, entityId: key, action: { in: [ACTION_LOGIN, ACTION_LOGIN_FAILED] }, createdAt: { gte: new Date(now.getTime() - FAILURE_WINDOW_MS) } },
      orderBy: { createdAt: 'desc' },
      take: MAX_FAILURES,
      select: { action: true },
    });
    return recent.length >= MAX_FAILURES && recent.every((r) => r.action === ACTION_LOGIN_FAILED);
  }

  // --- Memória de momento ------------------------------------------------------------------

  private isDuplicate(id: string, now: number): boolean {
    const at = this.seen.get(id);
    if (at !== undefined && now - at < DEDUP_TTL_MS) return true;
    this.remember(this.seen, id, now);
    return false;
  }

  /** Grava num mapa sem deixá-lo crescer sem limite: cheio, saem as entradas mais antigas. */
  private remember<K, V>(map: Map<K, V>, key: K, value: V): void {
    map.delete(key);
    map.set(key, value);
    if (map.size > MEMORY_CAP) {
      for (const k of map.keys()) {
        map.delete(k);
        if (map.size <= MEMORY_CAP * 0.8) break;
      }
    }
  }

  private inLane<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.lanes.get(key) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.catch(() => undefined);
    this.lanes.set(key, tail);
    void tail.then(() => {
      if (this.lanes.get(key) === tail) this.lanes.delete(key);
    });
    return next;
  }
}
