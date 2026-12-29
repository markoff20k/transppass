import { z } from 'zod';

/**
 * Contrato de autenticação compartilhado entre web e api.
 * O backend valida com estes schemas; o frontend infere os tipos deles.
 * Nada aqui pode importar de apps/ — este pacote é a única ponte entre os dois.
 */

export const emailSchema = z.string().trim().toLowerCase().email('E-mail inválido');

export const passwordSchema = z
  .string()
  .min(8, 'A senha deve ter no mínimo 8 caracteres')
  .max(128, 'A senha deve ter no máximo 128 caracteres');

/** PIN de confirmação: 4 a 6 dígitos, sem todos iguais e sem sequência (1234, 654321). */
export const PIN_MIN_LENGTH = 4;
export const PIN_MAX_LENGTH = 6;

/** PIN fácil de adivinhar: todos os dígitos iguais ou em sequência, subindo ou descendo. */
export function isWeakPin(pin: string): boolean {
  if (/^(\d)\1+$/.test(pin)) return true;
  const d = pin.split('').map(Number);
  const step = (k: number) => d.every((v, i) => i === 0 || v === (d[i - 1]! + k + 10) % 10);
  return step(1) || step(-1);
}

export const pinSchema = z
  .string({ required_error: 'Informe o PIN' })
  .regex(new RegExp(`^\\d{${PIN_MIN_LENGTH},${PIN_MAX_LENGTH}}$`), `O PIN tem de ${PIN_MIN_LENGTH} a ${PIN_MAX_LENGTH} números`);

/** Cadastrar ou trocar o próprio PIN: pede a senha atual, como a troca de senha. */
export const setPinSchema = z
  .object({
    currentPassword: z.string().min(1, 'Informe a senha atual'),
    pin: pinSchema.refine((p) => !isWeakPin(p), 'PIN fácil demais: evite números repetidos ou em sequência'),
    confirmPin: z.string(),
  })
  .refine((v) => v.pin === v.confirmPin, { message: 'Os dois PINs não são iguais', path: ['confirmPin'] });
export type SetPinInput = z.infer<typeof setPinSchema>;

export const loginSchema = z.object({
  email: emailSchema,
  password: z.string().min(1, 'Informe a senha'),
});

export const refreshSchema = z.object({
  refreshToken: z.string().min(1),
});

/** Perfis por área, espelhando o organograma da seção 5 do PRD. */
export const UserRole = {
  ADMIN: 'ADMIN',
  PCM: 'PCM',
  CCO: 'CCO',
  PLANTAO: 'PLANTAO',
  SOCORRO: 'SOCORRO',
  MANUTENCAO: 'MANUTENCAO',
  MECANICO: 'MECANICO',
  INSPETOR: 'INSPETOR',
  ESTOQUE: 'ESTOQUE',
  LIMPEZA: 'LIMPEZA',
  GESTAO: 'GESTAO',
  /** Registra o abastecimento na bomba pelo aplicativo do celular; no sistema web só vê o próprio perfil. */
  ABASTECEDOR: 'ABASTECEDOR',
} as const;

export type UserRole = (typeof UserRole)[keyof typeof UserRole];

export const userRoleSchema = z.nativeEnum(UserRole);

export const USER_ROLE_LABELS: Record<UserRole, string> = {
  ADMIN: 'Administrador',
  PCM: 'PCM',
  CCO: 'CCO',
  PLANTAO: 'Plantão',
  SOCORRO: 'Socorro',
  MANUTENCAO: 'Manutenção',
  MECANICO: 'Mecânico',
  INSPETOR: 'Inspetor',
  ESTOQUE: 'Almoxarifado',
  LIMPEZA: 'Limpeza',
  GESTAO: 'Gestão',
  ABASTECEDOR: 'Abastecedor',
};

/** Onde os avisos rápidos (toasts) aparecem na tela. */
export const TOAST_POSITIONS = ['top-left', 'top-right', 'bottom-left', 'bottom-right'] as const;
export type ToastPosition = (typeof TOAST_POSITIONS)[number];

/** Onde os painéis de edição abrem: encostados à direita ou como janela central. */
export const PANEL_LAYOUTS = ['side', 'center'] as const;
export type PanelLayout = (typeof PANEL_LAYOUTS)[number];

/** Máximo de atalhos no cabeçalho. */
export const MAX_SHORTCUTS = 4;

/**
 * Preferências da própria pessoa — guardadas na conta, não no navegador, para
 * seguirem o usuário de uma máquina a outra.
 */
export const userPreferencesSchema = z.object({
  /** Chaves de navegação (as mesmas do menu lateral), na ordem do cabeçalho. */
  shortcuts: z.array(z.string().min(1).max(40)).max(MAX_SHORTCUTS).default([]),
  notifications: z.boolean().default(true),
  /** Som no aviso crítico (carro na rua, segurança, prazo vencido). */
  notificationSound: z.boolean().default(true),
  /** Tipos de pendência que a pessoa não quer em toast nem no celular (continuam no sininho). */
  mutedKinds: z.array(z.string().min(1).max(32)).max(40).default([]),
  toastPosition: z.enum(TOAST_POSITIONS).default('bottom-right'),
  panelLayout: z.enum(PANEL_LAYOUTS).default('side'),
  /** Letreiro de avisos no topo do Dashboard: a pessoa pode desligar e a escolha fica na conta. */
  ticker: z.boolean().default(true),
  /** Estado de interface por pessoa (cartão recolhido, filtro, página): chave → valor. */
  ui: z.record(z.string(), z.unknown()).default({}),
});

export type UserPreferences = z.infer<typeof userPreferencesSchema>;

export const updatePreferencesSchema = userPreferencesSchema.partial();
export type UpdatePreferencesInput = z.infer<typeof updatePreferencesSchema>;

export const publicUserSchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
  email: z.string().email(),
  role: userRoleSchema,
  registration: z.string().nullable(),
  garageId: z.string().uuid().nullable(),
  phone: z.string().nullable(),
  avatarUrl: z.string().nullable(),
  preferences: userPreferencesSchema,
  isActive: z.boolean(),
  /** Senha provisória: a pessoa precisa definir a sua antes de usar o sistema. */
  mustChangePassword: z.boolean(),
  /** Já cadastrou o PIN de confirmação, e quando. */
  hasPin: z.boolean(),
  pinSetAt: z.string().datetime().nullable(),
  createdAt: z.string().datetime(),
});

// --- Resumo e atividades da própria conta ----------------------------------

export const ACCOUNT_ACTIVITY_CATEGORIES = ['security', 'profile', 'preferences', 'system'] as const;
export type AccountActivityCategory = (typeof ACCOUNT_ACTIVITY_CATEGORIES)[number];

export const accountActivityQuerySchema = z.object({
  category: z.enum(ACCOUNT_ACTIVITY_CATEGORIES).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(60),
  /** Outra conta: só a conta de auditoria pode pedir (ver canSeeOtherAccounts). */
  userId: z.string().uuid().optional(),
});

export type AccountActivityQuery = z.infer<typeof accountActivityQuerySchema>;

/**
 * A única conta que enxerga as atividades das outras contas em Minha conta.
 * É pela conta, não pelo perfil: os demais administradores veem só as próprias.
 */
export const ACCOUNT_AUDITOR_EMAIL = 'admin@transppass.local';

export function canSeeOtherAccounts(email: string | null | undefined): boolean {
  return (email ?? '').trim().toLowerCase() === ACCOUNT_AUDITOR_EMAIL;
}

/** Uma conta na lista de escolha das atividades (inclui as inativas: a trilha delas continua lá). */
export interface AccountActivityOwner {
  id: string;
  name: string;
  email: string;
  role: UserRole;
  active: boolean;
}

/** Um registro da trilha de auditoria visto pela própria pessoa. */
export interface AccountActivity {
  id: string;
  action: string;
  category: AccountActivityCategory;
  entity: string;
  entityId: string | null;
  /** Referência legível do registro (código da OS, prefixo do carro, nome…) e o motivo informado, quando houver. */
  detail: string | null;
  ip: string | null;
  userAgent: string | null;
  createdAt: string;
}

export interface AccountSummary {
  /** Ações registradas na trilha de auditoria pela pessoa, no mês corrente. */
  actionsThisMonth: number;
  /** Eventos de falha abertos pela pessoa no mês corrente. */
  eventsThisMonth: number;
  lastLoginAt: string | null;
  /** Sessões (refresh tokens) ainda válidas. */
  activeSessions: number;
  memberSince: string;
}

export const authTokensSchema = z.object({
  accessToken: z.string(),
  refreshToken: z.string(),
  expiresIn: z.number().int().positive(),
});

export const authResponseSchema = z.object({
  user: publicUserSchema,
  tokens: authTokensSchema,
});

export type LoginInput = z.infer<typeof loginSchema>;
export type RefreshInput = z.infer<typeof refreshSchema>;
export type PublicUser = z.infer<typeof publicUserSchema>;
export type AuthTokens = z.infer<typeof authTokensSchema>;
export type AuthResponse = z.infer<typeof authResponseSchema>;

/** Payload que viaja dentro do access token. */
export interface JwtAccessPayload {
  sub: string;
  email: string;
  role: UserRole;
  /** Preenchido na validação do token: a conta ainda está com senha provisória. */
  mustChangePassword?: boolean;
}

// --- Recuperação de senha ----------------------------------------------------

export const forgotPasswordSchema = z.object({
  email: emailSchema,
});

export const resetPasswordSchema = z.object({
  token: z.string().min(20, 'Link inválido').max(200),
  newPassword: passwordSchema,
});

export type ForgotPasswordInput = z.infer<typeof forgotPasswordSchema>;
export type ResetPasswordInput = z.infer<typeof resetPasswordSchema>;

/** Resposta do admin ao gerar um link de redefinição para alguém. */
export interface PasswordResetLink {
  url: string;
  expiresAt: string;
  /** Se o e-mail foi enviado pelo servidor (SMTP configurado). */
  emailed: boolean;
}

// --- Administração de usuários (RF-36) -------------------------------------

export const createUserSchema = z.object({
  name: z.string().trim().min(2, 'Informe o nome').max(120),
  email: emailSchema,
  password: passwordSchema,
  role: userRoleSchema,
  registration: z.string().trim().max(32).optional(),
  garageId: z.string().uuid().optional(),
  /** Por padrão a senha inicial é provisória: a pessoa define a sua no primeiro acesso. */
  mustChangePassword: z.boolean().default(true),
});

export const updateUserSchema = z.object({
  name: z.string().trim().min(2).max(120).optional(),
  password: passwordSchema.optional(),
  /** Com nova senha, vale `true` se não vier nada: senha dada pelo administrador é provisória. */
  mustChangePassword: z.boolean().optional(),
  role: userRoleSchema.optional(),
  registration: z.string().trim().max(32).optional(),
  garageId: z.string().uuid().optional(),
  isActive: z.boolean().optional(),
});

export const userQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  perPage: z.coerce.number().int().min(1).max(100).default(20),
  search: z.string().trim().max(60).optional(),
  role: userRoleSchema.optional(),
  onlyActive: z.coerce.boolean().default(true),
});

// --- Perfil da própria pessoa ---------------------------------------------

export const updateProfileSchema = z.object({
  name: z.string().trim().min(2, 'Informe o nome').max(120),
  phone: z.string().trim().max(32).optional(),
  /** Data URL de imagem (JPEG/PNG/WebP), no máximo ~300 KB — redimensionada no navegador. */
  avatarUrl: z
    .string()
    .max(400_000, 'Imagem grande demais')
    .regex(/^data:image\/(png|jpeg|webp);base64,/, 'Imagem inválida')
    .nullable()
    .optional(),
});

/** Código de erro da API quando a conta ainda está com senha provisória. */
export const PASSWORD_CHANGE_REQUIRED = 'PASSWORD_CHANGE_REQUIRED';

export const changePasswordSchema = z.object({
  currentPassword: z.string().min(1, 'Informe a senha atual'),
  newPassword: passwordSchema,
});

export type UpdateProfileInput = z.infer<typeof updateProfileSchema>;
export type ChangePasswordInput = z.infer<typeof changePasswordSchema>;

export type CreateUserInput = z.infer<typeof createUserSchema>;
export type UpdateUserInput = z.infer<typeof updateUserSchema>;
export type UserQuery = z.infer<typeof userQuerySchema>;
