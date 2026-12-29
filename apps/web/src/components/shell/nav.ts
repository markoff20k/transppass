import {
  Activity,
  BarChart3,
  BookOpen,
  Boxes,
  Bus,
  CalendarClock,
  ClipboardCheck,
  ClipboardList,
  Cog,
  FlaskConical,
  Fuel,
  Gauge,
  HardHat,
  LayoutDashboard,
  LifeBuoy,
  ListChecks,
  Package,
  Droplets,
  Palette,
  Siren,
  Sparkles,
  Stethoscope,
  Sunrise,
  Truck,
  Users,
  Warehouse,
  Wrench,
  type LucideIcon,
} from 'lucide-react';
import { UserRole } from '@app/shared';

const {
  ADMIN, PCM, CCO, PLANTAO, SOCORRO, MANUTENCAO, MECANICO, INSPETOR, ESTOQUE, LIMPEZA, GESTAO,
} = UserRole;

export type NavKey =
  | 'dashboard' | 'fleet' | 'events' | 'triage' | 'queue' | 'field' | 'scheduling' | 'operations'
  | 'workOrders' | 'cleaning' | 'stock' | 'metrics' | 'consumption' | 'km' | 'vehicles' | 'catalog' | 'users' | 'plans' | 'materials'
  | 'designKit' | 'technicians' | 'daily' | 'dailyCheck' | 'partsLab' | 'suppliers' | 'audits' | 'components' | 'analysisDesk';

export interface NavItem {
  to: string;
  key: NavKey;
  icon: LucideIcon;
  /** No menu e na busca de telas, a marca viva da ia.Transppass no lugar do ícone (Mesa de análise). */
  mark?: 'ia';
  roles?: UserRole[];
  /** Subitens: o detalhe de um indicador mora embaixo de Indicadores, não solto no menu. */
  children?: NavItem[];
  /**
   * Tela pausada a pedido do cliente: continua no código, mas sai do menu e dos
   * atalhos, e a rota volta para o Dashboard. O texto diz qual ajuste pausou.
   */
  paused?: string;
}

export interface NavGroup {
  /** 'home' abre o menu sem título de grupo (Dashboard e Checklist diário). */
  key: 'home' | 'operation' | 'maintenance' | 'execution' | 'management' | 'registers' | 'system';
  items: NavItem[];
}

/**
 * A navegação é a primeira camada em que a autoridade de área vira permissão
 * de sistema (RF-36). O bloqueio real é do RolesGuard na API — aqui só se
 * evita oferecer o que o perfil não pode fazer. A mesma lista alimenta o menu
 * lateral e os atalhos do cabeçalho.
 */
export const NAV_GROUPS: NavGroup[] = [
  {
    key: 'home',
    items: [
      { to: '/', key: 'dashboard', icon: LayoutDashboard },
      // Mesa de análise: a tela cheia da ia.Transppass, para todo perfil que fala com ela (todos os do navegador).
      { to: '/mesa-de-analise', key: 'analysisDesk', icon: Sparkles, mark: 'ia' },
      { to: '/daily', key: 'daily', icon: Sunrise, roles: [ADMIN, PCM, MANUTENCAO, CCO, PLANTAO, GESTAO], paused: 'Ajuste 6 do cliente' },
      { to: '/checklist', key: 'dailyCheck', icon: ListChecks, roles: [ADMIN, PCM, MANUTENCAO, MECANICO, INSPETOR, CCO, PLANTAO], paused: 'Oculto a pedido do cliente (21/12/2026)' },
    ],
  },
  {
    key: 'operation',
    items: [
      { to: '/frota', key: 'fleet', icon: Bus },
      { to: '/eventos', key: 'events', icon: Activity, roles: [ADMIN, CCO, PCM, MANUTENCAO, INSPETOR, LIMPEZA] },
      { to: '/plantao', key: 'operations', icon: LifeBuoy, roles: [ADMIN, PLANTAO, CCO, PCM] },
    ],
  },
  {
    key: 'maintenance',
    items: [
      { to: '/socorro', key: 'field', icon: Siren, roles: [ADMIN, SOCORRO, PCM, CCO] },
      { to: '/triagem', key: 'triage', icon: Stethoscope, roles: [ADMIN, PCM] },
      { to: '/fila', key: 'queue', icon: Warehouse, roles: [ADMIN, PCM, MANUTENCAO, PLANTAO] },
      { to: '/preventiva', key: 'scheduling', icon: CalendarClock, roles: [ADMIN, PCM, MANUTENCAO, ESTOQUE] },
    ],
  },
  {
    key: 'execution',
    items: [
      { to: '/os', key: 'workOrders', icon: Wrench, roles: [ADMIN, MANUTENCAO, MECANICO, INSPETOR, PCM] },
      { to: '/limpeza', key: 'cleaning', icon: Droplets, roles: [ADMIN, LIMPEZA, MANUTENCAO, PCM, INSPETOR, CCO] },
      { to: '/estoque', key: 'stock', icon: Package, roles: [ADMIN, ESTOQUE, MANUTENCAO, PCM] },
      { to: '/qualidade-pecas', key: 'partsLab', icon: FlaskConical, roles: [ADMIN, ESTOQUE, MANUTENCAO, PCM, INSPETOR], paused: 'Ajuste 11 do cliente' },
      { to: '/componentes', key: 'components', icon: Cog, roles: [ADMIN, PCM, MANUTENCAO, GESTAO], paused: 'Pedido do cliente em 02/12/2026' },
    ],
  },
  {
    key: 'management',
    items: [
      {
        to: '/indicadores',
        key: 'metrics',
        icon: BarChart3,
        roles: [ADMIN, PCM, GESTAO, MANUTENCAO],
        children: [{ to: '/consumo', key: 'consumption', icon: Fuel, roles: [ADMIN, PCM, GESTAO, MANUTENCAO] }],
      },
      { to: '/km', key: 'km', icon: Gauge, roles: [ADMIN, PCM, CCO, MANUTENCAO] },
      // Auditorias (5S e conformidade) fica fora do menu por enquanto (pedido de 21/11/2026): a tela continua em /auditorias.
    ],
  },
  {
    key: 'registers',
    items: [
      { to: '/cadastros/frota', key: 'vehicles', icon: ClipboardList, roles: [ADMIN, PCM] },
      { to: '/cadastros/catalogo', key: 'catalog', icon: BookOpen, roles: [ADMIN, PCM, MANUTENCAO] },
      { to: '/cadastros/planos', key: 'plans', icon: ClipboardCheck, roles: [ADMIN, PCM] },
      { to: '/cadastros/materiais', key: 'materials', icon: Boxes, roles: [ADMIN, PCM, ESTOQUE] },
      { to: '/cadastros/tecnicos', key: 'technicians', icon: HardHat, roles: [ADMIN, PCM, MANUTENCAO] },
      { to: '/cadastros/fornecedores', key: 'suppliers', icon: Truck, roles: [ADMIN, PCM, ESTOQUE] },
      { to: '/cadastros/usuarios', key: 'users', icon: Users, roles: [ADMIN] },
    ],
  },
  {
    key: 'system',
    items: [{ to: '/design', key: 'designKit', icon: Palette, roles: [ADMIN] }],
  },
];

/** Os itens que o perfil pode ver, na ordem do menu. */
export function navItemsFor(role: UserRole | undefined): NavItem[] {
  // O abastecedor trabalha no aplicativo do celular; no navegador fica só o perfil.
  if (role === UserRole.ABASTECEDOR) return [];
  return NAV_GROUPS.flatMap((g) => g.items).filter((i) => !i.paused && (!i.roles || (role !== undefined && i.roles.includes(role))));
}

/** Rotas das telas pausadas (ajustes 6 e 11, Vida de componentes): o roteador as manda de volta ao Dashboard. */
export const PAUSED_PATHS = new Set(
  NAV_GROUPS.flatMap((g) => g.items.flatMap((i) => [i, ...(i.children ?? [])])).filter((i) => i.paused).map((i) => i.to),
);

export function navItemByKey(key: string): NavItem | undefined {
  return NAV_GROUPS.flatMap((g) => g.items).find((i) => i.key === key);
}

/**
 * Os grupos do menu para o perfil, já sem as telas pausadas e sem o que ele não pode ver
 * (subitens incluídos). É a fonte única do menu lateral e da busca de telas (Ctrl K).
 */
export function navGroupsFor(role: UserRole | undefined): NavGroup[] {
  // O abastecedor trabalha no aplicativo do celular; no navegador fica só o perfil (como em navItemsFor).
  if (role === UserRole.ABASTECEDOR) return [];
  const allowed = (i: NavItem) => !i.paused && (!i.roles || (role !== undefined && i.roles.includes(role)));
  return NAV_GROUPS.map((g) => ({
    ...g,
    items: g.items.filter(allowed).map((i) => (i.children ? { ...i, children: i.children.filter(allowed) } : i)),
  })).filter((g) => g.items.length > 0);
}
