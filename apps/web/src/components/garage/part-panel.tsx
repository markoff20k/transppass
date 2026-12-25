import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Search } from 'lucide-react';
import { MaterialRequestStatus, isAwaitingWithdrawal, materialRequestLabel } from '@app/shared';
import type { GarageActionResult, GaragePartResult, GaragePartSuggestion, GarageSheetRow, MaterialOption, MaterialRequestRow } from '@app/shared';
import { api } from '@/lib/api-client';
import { materialRequestTone } from '@/lib/tones';
import { garagePost } from './garage-api';
import { ConfirmFooter, LeaderConfirmBlock, useLeaderConfirm } from './leader-confirm';
import { CloseFooter, Loading, PanelShell, Stepper, SummaryRow } from './panel-kit';

interface Part {
  id: string;
  code: string;
  description: string;
  unit: string;
  /** Saldo livre: o que decide se o serviço segue ou espera. */
  available: number;
}

const norm = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
const qty = (n: number) => n.toLocaleString('pt-BR', { maximumFractionDigits: 2 });
const when = new Intl.DateTimeFormat('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });

/** Peças da ficha: as da OS e as da preventiva encaixada (OS ligada), que faz parte da ficha. */
function useRequests(row: GarageSheetRow, enabled: boolean) {
  const ids = [row.workOrderId, ...(row.linkedWorkOrderIds ?? [])];
  return useQuery({
    queryKey: ['materials', 'requests', 'garage', ...ids],
    queryFn: async () => (await Promise.all(ids.map((id) => api.get<MaterialRequestRow[]>(`/materials/requests?workOrderId=${id}`)))).flat(),
    enabled,
    staleTime: 0,
  });
}

/** Peças pedidas da ficha, com a situação de cada uma. */
function RequestList({ requests }: { requests: MaterialRequestRow[] }) {
  return (
    <ul className="gp-reqs">
      {requests.map((r) => (
        <li key={r.id} className="gp-req">
          <div className="gp-req__txt">
            <p className="gp-req__name">{r.materialDescription}</p>
            <p className="gp-req__meta">
              {qty(r.quantity)} · {r.materialCode}
              {r.partWaiting && !r.partWaiting.arrivedAt && <> · previsão {when.format(new Date(r.partWaiting.expectedAt))}</>}
              {r.partWaiting?.arrivedAt && <> · a peça chegou</>}
            </p>
          </div>
          <span className={`tp-badge ${materialRequestTone(r)}`}>{materialRequestLabel(r)}</span>
        </li>
      ))}
    </ul>
  );
}

/** Caixinha A ou B já marcada: só informa as peças pedidas; ela desmarca sozinha quando a peça chega. */
export function PartInfoPanel({ row, onClose, onReceive }: { row: GarageSheetRow; onClose: () => void; onReceive?: () => void }) {
  const stopped = row.boxes.B.checked;
  const requests = useRequests(row, true);
  const open = (requests.data ?? []).filter((r) => r.status !== MaterialRequestStatus.DELIVERED);
  const toWithdraw = open.filter((r) => isAwaitingWithdrawal(r)).length;

  return (
    <PanelShell
      row={row}
      letter={stopped ? 'B' : 'A'}
      title={stopped ? 'Carro parado por falta de peça' : 'Aguardando peça'}
      onClose={onClose}
      footer={
        <>
          <CloseFooter onClose={onClose} />
          {onReceive && toWithdraw > 0 && (
            <button type="button" className="tp-btn tp-btn--primary tp-btn--touch" onClick={onReceive}>
              Confirmar recebimento
            </button>
          )}
        </>
      }
    >
      <div className="gp-block">
        <p className="gp-label">Peças solicitadas</p>
        {requests.isLoading ? (
          <Loading text="Carregando as peças solicitadas" />
        ) : requests.isError ? (
          <p className="gp-hint">Não foi possível carregar as peças. Feche o painel e tente novamente.</p>
        ) : open.length === 0 ? (
          <p className="gp-hint">Nenhuma peça em aberto nesta ficha.</p>
        ) : (
          <RequestList requests={open} />
        )}
      </div>
      <p className="gp-text gp-text--next">
        {stopped
          ? 'O Almoxarifado avisa quando a peça chegar. A caixinha B desmarca sozinha e o serviço volta a andar.'
          : toWithdraw > 0
            ? 'Peça com saldo: o mecânico retira no Almoxarifado e você confirma o recebimento. A caixinha A desmarca sozinha.'
            : 'A caixinha A desmarca sozinha quando a peça for entregue.'}
      </p>
    </PanelShell>
  );
}

/**
 * Caixinha A ("Falta peça") e caixinha B ("Carro parado por falta de peça", stopCar).
 * Na B, se a ficha já tem peça pedida, o painel só confirma a parada.
 */
export function PartPanel({ row, stopCar, onClose }: { row: GarageSheetRow; stopCar: boolean; onClose: () => void }) {
  const requests = useRequests(row, stopCar && row.openPartRequests > 0);
  const stoppable = (requests.data ?? []).filter(
    (r) => r.status === MaterialRequestStatus.REQUESTED || r.status === MaterialRequestStatus.WAITING_PART,
  );
  const checking = stopCar && row.openPartRequests > 0 && requests.isLoading;
  const onlyConfirm = stopCar && stoppable.length > 0;

  const suggestions = useQuery({
    queryKey: ['garage', 'part-suggestions', row.workOrderId],
    queryFn: () => api.get<GaragePartSuggestion[]>(`/garage/${row.workOrderId}/part-suggestions`),
    staleTime: 0,
  });
  const catalog = useQuery({
    queryKey: ['materials', 'catalog'],
    queryFn: () => api.get<MaterialOption[]>('/materials/catalog'),
    staleTime: 60_000,
  });

  const suggested: Part[] = useMemo(
    () => (suggestions.data ?? []).map((s) => ({ id: s.materialId, code: s.code, description: s.description, unit: s.unit, available: s.availableQty })),
    [suggestions.data],
  );
  const all: Part[] = useMemo(
    () => (catalog.data ?? []).map((m) => ({ id: m.id, code: m.code, description: m.description, unit: m.unit, available: m.availableQty ?? m.stockQty })),
    [catalog.data],
  );

  const [part, setPart] = useState<Part | null>(null);
  const [choosing, setChoosing] = useState(true);
  const [search, setSearch] = useState('');
  const [quantity, setQuantity] = useState(1);

  const term = norm(search.trim());
  const found = useMemo(() => (term.length < 2 ? [] : all.filter((p) => norm(`${p.code} ${p.description}`).includes(term))), [all, term]);
  const list = term.length < 2 ? suggested : found;

  const c = useLeaderConfirm<GaragePartResult>({
    // Com a lista reaberta pelo "Alterar", a peça anterior não vale: só a que está à vista.
    fields: [{ id: 'gp-part-search', label: 'Peça', ok: !checking && (onlyConfirm || (!!part && !choosing)) }],
    run: (confirmToken) =>
      garagePost(`/garage/${row.workOrderId}/part`, onlyConfirm ? { stopCar: true, confirmToken } : { materialId: part?.id, quantity, stopCar, confirmToken }),
    success: (r) => r.message,
    onDone: onClose,
  });

  const covers = !!part && part.available >= quantity;
  const title = stopCar ? 'Carro parado por falta de peça' : 'Falta peça';
  const label = onlyConfirm ? 'Confirmar parada' : stopCar ? 'Solicitar peça e parar o carro' : 'Solicitar peça';

  return (
    <PanelShell row={row} letter={stopCar ? 'B' : 'A'} title={title} onClose={onClose} footer={<ConfirmFooter c={c} label={label} onCancel={onClose} />}>
      {checking ? (
        <Loading text="Abrindo as peças solicitadas" />
      ) : onlyConfirm ? (
        <div className="gp-block">
          <p className="gp-label">Peças que o carro espera</p>
          <RequestList requests={stoppable} />
          <p className="gp-hint">O carro fica parado até a peça chegar. O Almoxarifado é avisado.</p>
        </div>
      ) : (
        <div className="gp-sum">
          {part && !choosing ? (
            <SummaryRow
              k="Peça"
              v={part.description}
              note={
                <p className="gp-row__note">
                  <i className={`gp-dot${covers && !stopCar ? '' : ' gp-dot--wait'}`} aria-hidden />
                  {stopCar
                    ? 'O carro fica parado até a peça chegar'
                    : covers
                      ? `${qty(part.available)} em estoque: o serviço segue`
                      : part.available > 0
                        ? `Só ${qty(part.available)} em estoque: a ficha fica aguardando a peça`
                        : 'Sem saldo: a ficha fica aguardando a peça'}
                </p>
              }
              onChange={() => {
                setPart(null);
                setChoosing(true);
              }}
            />
          ) : (
            <div className="gp-row gp-row--open" {...c.mark('gp-part-search')}>
              <p className="gp-label">Peça</p>
              <div className="gp-find">
                <Search size={20} className="gp-find__icon" aria-hidden />
                <input
                  id="gp-part-search"
                  className="tp-input tp-input--touch"
                  type="search"
                  placeholder="Buscar por nome ou código"
                  autoComplete="off"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                />
              </div>
              {term.length < 2 && suggestions.isLoading ? (
                <Loading text="Buscando as peças mais usadas neste defeito" />
              ) : term.length >= 2 && catalog.isLoading ? (
                <Loading text="Carregando o catálogo" />
              ) : list.length === 0 ? (
                <p className="gp-hint">
                  {term.length >= 2 ? 'Nenhuma peça com esse nome ou código.' : 'Sem histórico de peças para este defeito. Busque pelo nome ou código.'}
                </p>
              ) : (
                <>
                  {term.length < 2 && <p className="gp-hint">Mais usadas neste defeito</p>}
                  <div className="gp-list" role="radiogroup" aria-label="Peça">
                    {list.map((p) => (
                      <button
                        key={p.id}
                        type="button"
                        role="radio"
                        aria-checked={p.id === part?.id}
                        className={`gp-opt${p.id === part?.id ? ' is-active' : ''}`}
                        onClick={() => {
                          setPart(p);
                          setChoosing(false);
                        }}
                      >
                        <span className="gp-opt__name">{p.description}</span>
                        <span className="gp-opt__stock">
                          <i className={`gp-dot${p.available > 0 ? '' : ' gp-dot--wait'}`} aria-hidden />
                          {p.available > 0 ? `${qty(p.available)} em estoque` : 'sem saldo'}
                        </span>
                      </button>
                    ))}
                  </div>
                </>
              )}
            </div>
          )}
          <div className="gp-row">
            <div className="gp-row__txt">
              <p className="gp-label">Quantidade</p>
              {part && <p className="gp-row__k">{part.unit}</p>}
            </div>
            <Stepper
              label="Quantidade"
              value={quantity}
              onMinus={() => setQuantity((q) => Math.max(1, q - 1))}
              onPlus={() => setQuantity((q) => q + 1)}
              minusDisabled={quantity <= 1}
            />
          </div>
        </div>
      )}
      <LeaderConfirmBlock c={c} />
    </PanelShell>
  );
}

/**
 * "Confirmar recebimento": a peça tinha saldo ("A retirar"), o mecânico retirou no Almoxarifado e o
 * Líder confirma aqui, sem ir à OS. A peça sai do saldo nessa hora; quem recebeu fica registrado como
 * o Líder que confirmou.
 */
export function ReceivePartPanel({ row, onClose }: { row: GarageSheetRow; onClose: () => void }) {
  const requests = useRequests(row, true);
  const pending = (requests.data ?? []).filter((r) => isAwaitingWithdrawal(r));
  const [picked, setPicked] = useState<string | null>(null);
  const [serial, setSerial] = useState('');
  // Com uma peça só, ela já vem escolhida.
  const chosen = pending.find((r) => r.id === (picked ?? (pending.length === 1 ? pending[0]!.id : null))) ?? null;

  const c = useLeaderConfirm<GarageActionResult>({
    fields: [
      { id: 'gp-receive', label: 'Peça', ok: !!chosen },
      ...(chosen?.isSerialized ? [{ id: 'gp-serial', label: 'Número de série', ok: serial.trim().length > 0 }] : []),
    ],
    run: (confirmToken) =>
      garagePost(`/garage/${row.workOrderId}/receive-part`, {
        requestId: chosen?.id,
        ...(chosen?.isSerialized ? { serialNumber: serial.trim() } : {}),
        confirmToken,
      }),
    success: (r) => r.message,
    onDone: onClose,
  });

  return (
    <PanelShell row={row} title="Confirmar recebimento" onClose={onClose} footer={<ConfirmFooter c={c} label="Confirmar recebimento" onCancel={onClose} />}>
      {requests.isLoading ? (
        <Loading text="Carregando as peças a retirar" />
      ) : requests.isError ? (
        <p className="gp-hint">Não foi possível carregar as peças. Feche o painel e tente novamente.</p>
      ) : pending.length === 0 ? (
        <p className="gp-hint">Nenhuma peça a retirar nesta ficha.</p>
      ) : (
        <div className="gp-block" {...c.mark('gp-receive')}>
          <p className="gp-label">{pending.length === 1 ? 'Peça a retirar' : 'Qual peça o mecânico recebeu?'}</p>
          <div className="gp-list" role="radiogroup" aria-label="Peça">
            {pending.map((r) => (
              <button
                key={r.id}
                id={r.id === pending[0]!.id ? 'gp-receive' : undefined}
                type="button"
                role="radio"
                aria-checked={r.id === chosen?.id}
                className={`gp-opt${r.id === chosen?.id ? ' is-active' : ''}`}
                onClick={() => setPicked(r.id)}
              >
                <span className="gp-opt__name">{r.materialDescription}</span>
                <span className="gp-opt__stock">
                  {qty(r.quantity)} · {r.materialCode}
                </span>
              </button>
            ))}
          </div>
          <p className="gp-hint">A peça sai do saldo do Almoxarifado quando você confirmar.</p>
        </div>
      )}
      {chosen?.isSerialized && (
        <div className="gp-block" {...c.mark('gp-serial')}>
          <label className="gp-label" htmlFor="gp-serial">
            Número de série
          </label>
          <input
            id="gp-serial"
            className="tp-input tp-input--touch tp-mono"
            value={serial}
            maxLength={64}
            autoComplete="off"
            onChange={(e) => setSerial(e.target.value)}
          />
          <p className="gp-hint">Peça controlada por número de série: informe o número da peça recebida.</p>
        </div>
      )}
      <LeaderConfirmBlock c={c} />
    </PanelShell>
  );
}
