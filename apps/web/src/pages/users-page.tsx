import { useEffect, useState } from 'react';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Copy, KeyRound, Pencil, Plus } from 'lucide-react';
import {
  createUserSchema,
  USER_ROLE_LABELS,
  UserRole,
  type CreateUserInput,
  type Paginated,
  type PasswordResetLink,
  type PublicUser,
  type UpdateUserInput,
} from '@app/shared';
import { ApiError, api } from '@/lib/api-client';
import { formatDate } from '@/lib/format';
import { useAuth } from '@/features/auth/use-auth';
import { usePageHeader } from '@/components/shell/page-header.context';
import { Drawer } from '@/components/ui/drawer';
import { MissingHint } from '@/components/ui/missing-hint';
import { useRequired } from '@/lib/required';
import { BrandLoader } from '@/components/brand/brand-loader';
import { CollapsibleCard } from '@/components/ui/collapsible-card';
import { EmptyState } from '@/components/ui/empty-state';
import { QueryError } from '@/components/ui/query-error';
import { Pager } from '@/components/ui/pager';
import { usePager } from '@/lib/pager';
import { useUiState } from '@/features/auth/use-ui-pref';
import { SortTh, useSortState, useSortedRows } from '@/components/ui/sort-th';
import { FilterEmpty, FilterRow, FilterTools } from '@/components/ui/table-filters';
import { useTableFilters } from '@/lib/table-filters';
import { Kpi, KpiRow } from '@/components/ui/kpi-console';
import { ExportButtons } from '@/components/ui/export-buttons';
import { describeFilters, type ReportSpec } from '@/lib/report/report';
import { SecretInput } from '@/components/ui/secret-input';
import { useMobileShell } from '@/mobile/use-is-mobile';
import { mobileKey } from '@/mobile/use-mobile-ui-state';
import { UsersMobileList } from '@/mobile/telas/users-mobile-list';

type UserSort = 'name' | 'email' | 'registration' | 'role' | 'state' | 'createdAt';

/** Situação da conta: um selo só. "Senha provisória" é a conta ativa que ainda não definiu a própria senha. */
type UserState = 'Ativa' | 'Senha provisória' | 'Desativada';
const stateOf = (u: PublicUser): UserState => (!u.isActive ? 'Desativada' : u.mustChangePassword ? 'Senha provisória' : 'Ativa');
const STATE_TONE: Record<UserState, 'success' | 'warning' | 'neutral'> = { Ativa: 'success', 'Senha provisória': 'warning', Desativada: 'neutral' };
const PASSWORD_HINT = 'Ainda não definiu a própria senha: entra com a provisória e troca no primeiro acesso';
type Mode = { kind: 'closed' } | { kind: 'create' } | { kind: 'edit'; user: PublicUser };

/**
 * RF-36 — contas e perfis por área.
 *
 * Não há auto-cadastro: o administrador cria a conta e escolhe o perfil, que
 * carrega a autoridade da pessoa no processo. Contas são desativadas, nunca
 * apagadas — o histórico precisa continuar legível. Toda mudança de perfil
 * vira registro de auditoria no servidor.
 */
export function UsersPage() {
  const queryClient = useQueryClient();
  const { user: me } = useAuth();
  const [mode, setMode] = useState<Mode>({ kind: 'closed' });
  // Até 1023 px a tabela vira lista de cartões (apps/web/src/mobile); de 1024 px para cima nada muda.
  // O que a pessoa arruma no celular (filtros, desativadas, tamanho da página) fica em chave própria,
  // com o prefixo "m.": no computador as chaves são as de sempre.
  const isMobile = useMobileShell();
  const [showInactive, setShowInactive] = useUiState<boolean>(mobileKey(isMobile, 'cad-usuarios.showInactive'), false);

  usePageHeader({
    eyebrow: 'Cadastros',
    title: 'Usuários',
    description: 'Contas individuais e o perfil de acesso de cada área.',
    actions: (
      <button
        type="button"
        className="tp-btn tp-btn--primary tp-btn--sm"
        onClick={() => setMode({ kind: 'create' })}
      >
        <Plus size={14} /> Novo usuário
      </button>
    ),
  });

  const { data, isPending, isError, isFetching, refetch } = useQuery({
    queryKey: ['users', showInactive],
    queryFn: () =>
      api.get<Paginated<PublicUser>>(
        `/users?perPage=100&onlyActive=${showInactive ? 'false' : 'true'}`,
      ),
  });

  const rows = data?.data ?? [];
  const invalidate = () => void queryClient.invalidateQueries({ queryKey: ['users'] });
  const activeRows = rows.filter((u) => u.isActive);
  const roles = new Set(activeRows.map((u) => u.role)).size;
  const admins = activeRows.filter((u) => u.role === 'ADMIN').length;
  const operational = activeRows.filter((u) => u.role !== 'ADMIN' && u.role !== 'GESTAO').length;

  const [sort, toggleSort] = useSortState<UserSort>(
    'cad-usuarios.sort',
    { key: 'createdAt', dir: 'desc' },
    { createdAt: 'desc' },
  );
  // Filtros por coluna, salvos na conta: os números do topo contam todas as contas, a tabela só o que passa.
  const filters = useTableFilters(mobileKey(isMobile, 'usuarios'), rows, [
    // O e-mail fica embaixo do nome, na mesma coluna: a busca dela vale para os dois.
    { key: 'name', kind: 'text', label: 'nome ou e-mail', get: (u) => `${u.name} ${u.email}`, placeholder: 'Nome ou e-mail' },
    { key: 'registration', kind: 'text', label: 'matrícula', get: (u) => u.registration, placeholder: 'Matrícula' },
    { key: 'role', kind: 'select', label: 'perfil', get: (u) => USER_ROLE_LABELS[u.role] },
    // "Desativada" só é opção com as desativadas na lista.
    {
      key: 'state',
      kind: 'select',
      label: 'situação',
      get: stateOf,
      options: showInactive ? ['Ativa', 'Senha provisória', 'Desativada'] : ['Ativa', 'Senha provisória'],
      all: 'Todas',
    },
    { key: 'createdAt', kind: 'text', label: 'data de criação', get: (u) => formatDate(u.createdAt), placeholder: 'dd/mm' },
    { key: 'actions', kind: 'none' },
  ]);
  const inactiveCount = rows.length - activeRows.length;
  const roleTotal = Object.keys(USER_ROLE_LABELS).length;
  // O indicador de administradores liga e desliga o filtro de perfil da tabela.
  const ADMIN_LABEL = USER_ROLE_LABELS[UserRole.ADMIN];
  const adminsOn = filters.values.role === ADMIN_LABEL;
  const sorted = useSortedRows(filters.rows, sort, {
    name: (u) => u.name,
    email: (u) => u.email,
    registration: (u) => u.registration,
    role: (u) => USER_ROLE_LABELS[u.role],
    state: stateOf,
    createdAt: (u) => u.createdAt,
  });
  const pager = usePager(mobileKey(isMobile, 'usuarios'), filters.rows.length, `${filters.resetKey}|${showInactive}|${sort.key}:${sort.dir}`);
  // O relatório leva a tabela inteira como está na tela: filtros e ordem, sem cortar pela página.
  const report = (): ReportSpec => ({
    section: 'Cadastros',
    title: 'Usuários',
    description: 'Contas individuais e o perfil de acesso de cada área.',
    author: me?.name,
    scope: [...describeFilters(filters), ...(showInactive ? ['inclui contas desativadas'] : [])],
    kpis: [
      { label: 'Contas ativas', value: activeRows.length, note: showInactive ? `${rows.length - activeRows.length} ${rows.length - activeRows.length === 1 ? 'desativada' : 'desativadas'} na lista` : 'desativadas ficam fora' },
      { label: 'Perfis em uso', value: `${roles} / ${Object.keys(USER_ROLE_LABELS).length}`, note: 'cada área enxerga só a sua tela' },
      { label: 'Operação e oficina', value: operational, note: 'CCO, plantão, socorro, mecânicos, almoxarifado' },
      { label: 'Administradores', value: admins, note: 'quanto menos, melhor' },
    ],
    tableTitle: 'Contas',
    columns: [
      { key: 'name', label: 'Nome', kind: 'strong', weight: 2.3, xlsxWidth: 34 },
      { key: 'email', label: 'E-mail', kind: 'muted', weight: 2.6, xlsxWidth: 36 },
      { key: 'registration', label: 'Matrícula', kind: 'muted', weight: 0.9, xlsxWidth: 12 },
      { key: 'role', label: 'Perfil', kind: 'badge', weight: 1.2, xlsxWidth: 18 },
      { key: 'state', label: 'Situação', kind: 'badge', weight: 1.3, xlsxWidth: 18 },
      { key: 'createdAt', label: 'Desde', kind: 'muted', weight: 0.9, xlsxWidth: 12 },
    ],
    rows: sorted.map((u) => ({
      name: u.name,
      email: u.email,
      registration: u.registration,
      role: { text: USER_ROLE_LABELS[u.role], tone: 'neutral' },
      state: { text: stateOf(u), tone: STATE_TONE[stateOf(u)] },
      createdAt: formatDate(u.createdAt),
    })),
    unit: ['conta', 'contas'],
    fileName: 'usuarios',
  });
  return (
    <>
      <KpiRow label="Indicadores das contas" loading={isPending}>
        <Kpi
          name="Contas ativas"
          value={isError ? null : activeRows.length}
          reading={
            showInactive && !isError
              ? `${inactiveCount} ${inactiveCount === 1 ? 'desativada' : 'desativadas'} na lista`
              : 'sem contar as desativadas'
          }
        />
        <Kpi
          name="Perfis em uso"
          value={isError ? null : roles}
          unit={`de ${roleTotal}`}
          gauge={isError ? undefined : { value: roles, total: roleTotal }}
          reading="cada área, a sua tela"
        />
        <Kpi name="Operação e oficina" value={isError ? null : operational} reading="CCO, plantão, socorro" readingExtra=", oficina, almoxarifado" />
        <Kpi
          name="Administradores"
          value={isError ? null : admins}
          tone={admins > 2 ? 'warn' : 'neutral'}
          reading="quanto menos, melhor"
          readingExtra=": tudo passa por eles"
          action={admins > 0 || adminsOn ? { label: 'Ver os administradores', short: 'Ver', onClick: () => (adminsOn ? filters.set('role', '') : filters.only('role', ADMIN_LABEL)) } : undefined}
          selected={admins > 0 || adminsOn ? adminsOn : undefined}
        />
      </KpiRow>

      <CollapsibleCard
        id="cad-usuarios.lista"
        className="tp-card"
        label="Contas"
        head={
          <>
            {/* O título cede largura (a dica quebra em duas linhas no notebook) e a contagem guarda o lugar de
                "N de M · filtros ligados" + "Limpar filtros": ligar um filtro não empurra PDF e Excel nem a tabela. */}
            <div style={{ flex: '1 1 240px' }}>
              <h3>Contas</h3>
              <span className="chart__hint">
                {isMobile
                  ? 'toque na conta para editar nome, matrícula, perfil ou gerar link de nova senha'
                  : 'clique na linha para editar nome, matrícula, perfil ou gerar link de nova senha'}
              </span>
            </div>
            {/* No celular a contagem e o Filtrar ficam logo acima da lista (UsersMobileList). */}
            {isMobile ? null : (
              <span style={{ display: 'inline-flex', justifyContent: 'flex-end', minWidth: 288 }}>
                <FilterTools filters={filters}>
                  {data ? `${rows.length.toLocaleString('pt-BR')} ${rows.length === 1 ? 'conta' : 'contas'}` : null}
                </FilterTools>
              </span>
            )}
            <label className="tp-check tp-check--inline" style={{ minHeight: 32 }}>
              <input
                type="checkbox"
                checked={showInactive}
                onChange={(e) => setShowInactive(e.target.checked)}
              />
              mostrar desativadas
            </label>
            <ExportButtons build={report} disabled={isPending || isError} />
          </>
        }
      >
        {isError ? (
          <QueryError onRetry={() => void refetch()} busy={isFetching} />
        ) : isPending ? (
          <BrandLoader size={44} label="Carregando" />
        ) : rows.length === 0 ? (
          <EmptyState
            title="Nenhuma conta cadastrada"
            hint="Não há auto-cadastro: crie a conta e escolha o perfil de acesso da pessoa."
            action={
              <button type="button" className="tp-btn tp-btn--secondary tp-btn--sm" onClick={() => setMode({ kind: 'create' })}>
                <Plus size={14} aria-hidden /> Novo usuário
              </button>
            }
          />
        ) : isMobile ? (
          <UsersMobileList
            rows={pager.slice(sorted)}
            filters={filters}
            pager={pager}
            stateOf={stateOf}
            stateTone={STATE_TONE}
            passwordHint={PASSWORD_HINT}
            onEdit={(u) => setMode({ kind: 'edit', user: u })}
          />
        ) : (
          <div className="tp-table-wrap">
            <table className="tp-table tp-table--filters">
              <thead>
                <tr>
                  <SortTh col="name" sort={sort} onSort={toggleSort}>Nome</SortTh>
                  <SortTh col="registration" sort={sort} onSort={toggleSort}>Matrícula</SortTh>
                  <SortTh col="role" sort={sort} onSort={toggleSort}>Perfil</SortTh>
                  <SortTh col="state" sort={sort} onSort={toggleSort}>Situação</SortTh>
                  <SortTh col="createdAt" sort={sort} onSort={toggleSort}>Desde</SortTh>
                  <th className="is-action" aria-label="Ações" />
                </tr>
                <FilterRow filters={filters} />
              </thead>
              <tbody>
                <FilterEmpty filters={filters} colSpan={6}>Nenhuma conta com esses filtros.</FilterEmpty>
                {pager.slice(sorted).map((u) => (
                  <tr
                    key={u.id}
                    className={`is-clickable${u.isActive ? '' : ' is-inactive'}`}
                    tabIndex={0}
                    onClick={() => setMode({ kind: 'edit', user: u })}
                    onKeyDown={(e) => e.key === 'Enter' && setMode({ kind: 'edit', user: u })}
                  >
                    <td className="is-strong">
                      {u.name}
                      <span className="users__mail">{u.email}</span>
                    </td>
                    <td className="tp-muted">{u.registration ?? '—'}</td>
                    <td>
                      <span className="tp-badge tp-badge--status">{USER_ROLE_LABELS[u.role]}</span>
                    </td>
                    <td>
                      <span
                        className={`tp-badge tp-badge--status ${STATE_TONE[stateOf(u)] === 'neutral' ? '' : `tp-badge--${STATE_TONE[stateOf(u)]}`}`}
                        title={stateOf(u) === 'Senha provisória' ? PASSWORD_HINT : undefined}
                      >
                        {stateOf(u)}
                      </span>
                    </td>
                    <td className="tp-muted">{formatDate(u.createdAt)}</td>
                    <td className="is-action">
                      <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm">
                        <Pencil size={14} aria-hidden /> Editar
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <Pager pager={pager} label="usuários" />
          </div>
        )}
      </CollapsibleCard>

      <UserDrawer
        mode={mode}
        onClose={() => setMode({ kind: 'closed' })}
        onDone={() => {
          setMode({ kind: 'closed' });
          invalidate();
        }}
      />
    </>
  );
}

// ---------------------------------------------------------------------------

const ROLE_HINTS: Record<UserRole, string> = {
  ADMIN: 'Tudo, inclusive contas e cadastros.',
  PCM: 'Triagem (com solicitação de peça), fila da garagem, preventiva, catálogo e indicadores.',
  CCO: 'Registra eventos e abre demandas do plantão.',
  PLANTAO: 'Reservas e janelas de reposição.',
  SOCORRO: 'Apontamento do socorro na rua.',
  MANUTENCAO: 'Encarregado: OS, equipes, liberação do carro.',
  MECANICO: 'Executa serviços e solicita material.',
  INSPETOR: 'Inspeciona serviços concluídos.',
  ESTOQUE: 'Fila de materiais, pool, kits e ferramentas.',
  LIMPEZA: 'Checklist de limpeza e avarias.',
  GESTAO: 'Só leitura de indicadores.',
  ABASTECEDOR: 'Registra o abastecimento no aplicativo do celular, com o PIN.',
};

/**
 * Na edição a senha é opcional: vazia, a conta segue com a senha de hoje; preenchida, vira a senha
 * provisória que o administrador passa à pessoa (mínimo de 8 caracteres, como na criação).
 */
const editUserSchema = createUserSchema.extend({
  password: z.union([z.literal(''), z.undefined(), createUserSchema.shape.password]),
});

function UserDrawer({
  mode,
  onClose,
  onDone,
}: {
  mode: Mode;
  onClose: () => void;
  onDone: () => void;
}) {
  const { user: me } = useAuth();
  const [error, setError] = useState<string | null>(null);
  const editing = mode.kind === 'edit' ? mode.user : null;

  const form = useForm<CreateUserInput>({
    resolver: zodResolver(mode.kind === 'edit' ? editUserSchema : createUserSchema),
    defaultValues: { role: UserRole.MECANICO },
  });

  useEffect(() => {
    setError(null);
    if (mode.kind === 'create')
      form.reset({ name: '', email: '', password: '', role: UserRole.MECANICO, registration: '' });
    if (mode.kind === 'edit')
      form.reset({
        name: mode.user.name,
        email: mode.user.email,
        password: '',
        role: mode.user.role,
        registration: mode.user.registration ?? '',
      });
  }, [mode, form]);

  const create = useMutation({
    meta: { success: 'Usuário criado' },
    mutationFn: (input: CreateUserInput) => api.post<PublicUser>('/users', input),
    onSuccess: onDone,
    onError: (err) =>
      setError(err instanceof ApiError ? err.message : 'Não foi possível criar a conta'),
  });
  const newPassword = editing ? (form.watch('password') ?? '') : '';
  const update = useMutation({
    meta: {
      success: newPassword
        ? 'Senha redefinida: a pessoa troca a senha no próximo acesso'
        : 'Usuário atualizado',
    },
    mutationFn: (input: UpdateUserInput) => api.patch<PublicUser>(`/users/${editing?.id}`, input),
    onSuccess: onDone,
    onError: (err) => setError(err instanceof ApiError ? err.message : 'Não foi possível salvar'),
  });

  const submit = form.handleSubmit((values) => {
    setError(null);
    if (editing) {
      update.mutate({
        name: values.name,
        role: values.role,
        registration: values.registration || undefined,
        ...(values.password ? { password: values.password } : {}),
      });
    } else {
      create.mutate({ ...values, registration: values.registration || undefined });
    }
  });

  const isSelf = editing?.id === me?.id;
  const drawerClient = useQueryClient();
  // PIN de confirmação: o administrador só zera (a pessoa cadastra o novo em Minha conta).
  const [pinCleared, setPinCleared] = useState(false);
  const pinMutation = useMutation({
    meta: { success: 'PIN zerado: a pessoa cadastra outro em Minha conta' },
    mutationFn: () => api.delete<PublicUser>(`/users/${editing?.id}/pin`),
    onSuccess: () => {
      setPinCleared(true);
      void drawerClient.invalidateQueries({ queryKey: ['users'] });
    },
    onError: (err) => setError(err instanceof ApiError ? err.message : 'Não foi possível zerar o PIN'),
  });
  const hasPin = !!editing?.hasPin && !pinCleared;
  const [resetLink, setResetLink] = useState<PasswordResetLink | null>(null);
  const [copied, setCopied] = useState(false);
  const resetMutation = useMutation({
    mutationFn: () => api.post<PasswordResetLink>(`/users/${editing?.id}/reset-link`),
    onSuccess: (link) => {
      setResetLink(link);
      setCopied(false);
      setError(null);
    },
    onError: (err) =>
      setError(err instanceof ApiError ? err.message : 'Não foi possível gerar o link'),
  });
  useEffect(() => {
    setResetLink(null);
    setPinCleared(false);
    setCopied(false);
  }, [mode]);
  const pending = create.isPending || update.isPending;
  // Na edição a senha é opcional e o e-mail não muda.
  const req = useRequired([
    { id: 'usr-name', label: 'Nome', ok: (form.watch('name') ?? '').trim().length >= 2 },
    { id: 'usr-email', label: 'E-mail', ok: Boolean(editing) || Boolean((form.watch('email') ?? '').trim()) },
    {
      id: 'usr-password',
      label: editing ? 'Nova senha com 8 caracteres ou mais' : 'Senha inicial',
      ok: editing ? newPassword.length === 0 || newPassword.length >= 8 : (form.watch('password') ?? '').length >= 8,
    },
  ]);

  return (
    <Drawer
      open={mode.kind !== 'closed'}
      onClose={onClose}
      eyebrow={editing ? `Conta · ${USER_ROLE_LABELS[editing.role]}` : 'Nova conta'}
      title={editing ? editing.name : 'Novo usuário'}
      description={
        editing
          ? editing.email
          : 'A pessoa recebe e-mail e senha de você; pode trocar a senha depois em Minha conta.'
      }
      footer={
        <>
          {editing && !isSelf && (
            <button
              type="button"
              className={`tp-btn ${editing.isActive ? 'tp-btn--ghost is-danger' : 'tp-btn--secondary'}`}
              disabled={pending}
              onClick={() => update.mutate({ isActive: !editing.isActive })}
            >
              {editing.isActive ? 'Desativar conta' : 'Reativar conta'}
            </button>
          )}
          <MissingHint req={req} />
          <span style={{ flex: 1 }} />
          <button type="button" className="tp-btn tp-btn--ghost" onClick={onClose}>
            Cancelar
          </button>
          <button
            type="button"
            className="tp-btn tp-btn--primary"
            disabled={!req.complete || pending}
            onClick={() => void submit()}
          >
            {pending ? 'Salvando' : editing ? (newPassword ? 'Salvar e redefinir senha' : 'Salvar') : 'Criar conta'}
          </button>
        </>
      }
    >
      <form
        className="tp-stack"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
        noValidate
      >
        <label className="tp-field" {...req.mark('usr-name')}>
          <span className="tp-label">
            Nome <span className="tp-label__required">obrigatório</span>
          </span>
          <input id="usr-name" className="tp-input" autoComplete="off" {...form.register('name')} />
          {form.formState.errors.name && (
            <span className="tp-error">{form.formState.errors.name.message}</span>
          )}
        </label>

        <label className="tp-field" {...req.mark('usr-email')}>
          <span className="tp-label">
            E-mail {!editing && <span className="tp-label__required">obrigatório</span>}
          </span>
          <input
            id="usr-email"
            className="tp-input"
            type="email"
            autoComplete="off"
            disabled={Boolean(editing)}
            {...form.register('email')}
          />
          {form.formState.errors.email && (
            <span className="tp-error">{form.formState.errors.email.message}</span>
          )}
          {editing && <span className="tp-help">O e-mail identifica a conta e não muda.</span>}
        </label>

        <div className="tp-grid-2">
          <label className="tp-field">
            <span className="tp-label">Matrícula</span>
            <input className="tp-input" autoComplete="off" {...form.register('registration')} />
          </label>
          {!editing && (
            <label className="tp-field" {...req.mark('usr-password')}>
              <span className="tp-label">
                Senha inicial <span className="tp-label__required">obrigatório</span>
              </span>
              <SecretInput id="usr-password" className="tp-input" autoComplete="new-password" {...form.register('password')} />
              {form.formState.errors.password && <span className="tp-error">{form.formState.errors.password.message}</span>}
              <span className="tp-help">Provisória: a pessoa define a própria senha no primeiro acesso.</span>
            </label>
          )}
        </div>

        <label className="tp-field">
          <span className="tp-label">Perfil de acesso</span>
          <select className="tp-select" disabled={isSelf} {...form.register('role')}>
            {Object.values(UserRole).map((r) => (
              <option key={r} value={r}>
                {USER_ROLE_LABELS[r]}
              </option>
            ))}
          </select>
          <span className="tp-help">
            {ROLE_HINTS[form.watch('role')]}
            {isSelf ? ' Você não altera o próprio perfil.' : ''}
          </span>
        </label>

        {editing && !isSelf && (
          <div className="reset-link" {...req.mark('usr-password')}>
            <div className="reset-link__head">
              <span className="tp-label">
                <KeyRound size={14} /> Redefinir senha
              </span>
            </div>
            <label className="tp-field">
              <span className="tp-label">Nova senha provisória</span>
              <SecretInput
                id="usr-password"
                className="tp-input"
                autoComplete="new-password"
                placeholder="Mínimo de 8 caracteres"
                {...form.register('password')}
              />
            </label>
            {newPassword.length > 0 && newPassword.length < 8 ? (
              <span className="tp-error">A senha deve ter no mínimo 8 caracteres.</span>
            ) : (
              <span className="tp-help">
                Você define a senha e passa à pessoa. No próximo acesso ela entra com essa senha e é
                obrigada a trocá-la; as sessões abertas dela são encerradas ao salvar.
              </span>
            )}
          </div>
        )}

        {editing && (
          <div className="reset-link">
            <div className="reset-link__head">
              <span className="tp-label">
                <KeyRound size={14} /> {isSelf ? 'Esqueceu a senha?' : 'Ou envie um link'}
              </span>
              <button
                type="button"
                className="tp-btn tp-btn--ghost tp-btn--sm"
                disabled={resetMutation.isPending}
                onClick={() => resetMutation.mutate()}
              >
                {resetMutation.isPending ? 'Gerando' : 'Gerar link de redefinição'}
              </button>
            </div>
            {resetLink ? (
              <>
                <div className="reset-link__url">
                  <code>{resetLink.url}</code>
                  <button
                    type="button"
                    className="tp-btn tp-btn--ghost tp-btn--sm"
                    onClick={() => {
                      void navigator.clipboard?.writeText(resetLink.url);
                      setCopied(true);
                    }}
                  >
                    <Copy size={14} /> {copied ? 'Copiado' : 'Copiar'}
                  </button>
                </div>
                <span className="tp-help">
                  {resetLink.emailed
                    ? 'Enviado por e-mail para a pessoa. '
                    : 'O servidor não tem e-mail configurado — passe o link à pessoa por outro canal. '}
                  Vale por 1 hora e uma única vez.
                </span>
              </>
            ) : (
              <span className="tp-help">
                Gera um link de uso único para a pessoa definir uma nova senha sem você saber qual
                é.
              </span>
            )}
          </div>
        )}

        {editing && (editing.role === UserRole.MANUTENCAO || editing.role === UserRole.ADMIN || editing.hasPin) && (
          <div className="reset-link">
            <div className="reset-link__head">
              <span className="tp-label">
                <KeyRound size={14} /> PIN de confirmação
              </span>
              {hasPin && (
                <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm" disabled={pinMutation.isPending} onClick={() => pinMutation.mutate()}>
                  {pinMutation.isPending ? 'Zerando' : 'Zerar PIN'}
                </button>
              )}
            </div>
            <span className="tp-help">
              {hasPin
                ? `Cadastrado${editing.pinSetAt && !pinCleared ? ` em ${formatDate(editing.pinSetAt)}` : ''}. Zere se a pessoa esqueceu ou se outra pessoa viu: ela cadastra outro em Minha conta.`
                : 'Ainda não cadastrado. A pessoa cadastra em Minha conta; sem ele, não confirma as ações da Garagem.'}
            </span>
          </div>
        )}

        {error && <p className="tp-error">{error}</p>}
      </form>
    </Drawer>
  );
}
