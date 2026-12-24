import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Bus, Check, ChevronDown, ListFilter, Search } from 'lucide-react';
import type { DashboardVehicle } from '@app/shared';
import { formatNumber } from '@/lib/format';
import { useI18n } from '@/i18n/i18n.context';
import { CarCode, useCarInfo, useCarLabel } from '@/components/ui/car-code';
import { BrandLoader } from '@/components/brand/brand-loader';
import {
  FLEET_DIMS,
  dimValue,
  groupLabel,
  inGroup,
  normalizeGroup,
  optionLabel,
  useFleetFacets,
  type FleetDim,
  type FleetGroup,
} from '@/lib/fleet-group';

const NO_VEHICLES: DashboardVehicle[] = [];
const sameGroup = (a: FleetGroup | null, b: FleetGroup | null) => JSON.stringify(normalizeGroup(a)) === JSON.stringify(normalizeGroup(b));

/**
 * Escopo do cartão: a frota inteira, um recorte dela (lote, tecnologia, classe, fabricante · modelo)
 * ou um carro só. O botão mostra o que está valendo ("Toda a frota", "E8 · Diesel · 148 carros", o prefixo);
 * o painel tem as opções em caixinhas de marcar, cada uma com quantos carros tem no recorte que a
 * pessoa está montando, e o total sempre à vista. Nada vale até "Aplicar"; "Aplicar a todos os
 * cartões" leva o mesmo recorte para os outros. O painel vai para o <body> por portal, para não
 * ser cortado pela borda do cartão; no celular vira folha inferior.
 */
export function WidgetFleetPicker({
  vehicleId,
  group,
  vehicles = NO_VEHICLES,
  count,
  carTab = true,
  showCount = true,
  onChange,
  onApplyAll,
}: {
  vehicleId: string | null;
  group: FleetGroup | null;
  /** A frota que o Dashboard já carregou: a busca de "Um carro". */
  vehicles?: DashboardVehicle[];
  /** Sem a aba "Um carro" (cartões que só fazem sentido para um conjunto de carros). */
  carTab?: boolean;
  /** Carros do recorte segundo a resposta do cartão (a conta da API); sem ela, a contagem da tela. */
  count?: number | null;
  /** Mostra quantos carros o recorte tem ao lado do nome. Falso nos cartões em que o número é o da frota inteira. */
  showCount?: boolean;
  onChange: (next: { vehicleId: string | null; group: FleetGroup | null }) => void;
  /** Leva o recorte para os outros cartões; sem ele (telas com uma tabela só), o botão não aparece. */
  onApplyAll?: (group: FleetGroup | null) => void;
}) {
  const { t } = useI18n();
  const s = t.dash.widgets.scope;
  const carLabel = useCarLabel();
  const carInfo = useCarInfo();
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<'group' | 'car'>('group');
  const [draft, setDraft] = useState<FleetGroup | null>(group);
  const [query, setQuery] = useState('');
  const root = useRef<HTMLSpanElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const pop = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const [pos, setPos] = useState<{ top?: number; left?: number; maxHeight?: number } | null>(null);
  const panelId = useId();
  const active = normalizeGroup(group);
  // A frota só é buscada quando o painel abre ou quando o cartão já tem recorte.
  const facets = useFleetFacets(open || !!active);
  const fleet = useMemo(() => facets.data ?? [], [facets.data]);
  const selected = vehicleId ? (vehicles.find((v) => v.id === vehicleId) ?? null) : null;
  const activeCount = count ?? (active ? fleet.filter((v) => inGroup(v, active)).length : null);

  // Abrir sempre parte do que está valendo: recorte aplicado no rascunho, aba do que está escolhido.
  const openPanel = () => {
    setDraft(group);
    setTab(vehicleId && carTab ? 'car' : 'group');
    setQuery('');
    setOpen(true);
  };
  const close = () => {
    setOpen(false);
    trigger.current?.focus();
  };

  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      const target = e.target as Node;
      if (root.current && !root.current.contains(target) && !pop.current?.contains(target)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpen(false);
        trigger.current?.focus();
      }
    };
    document.addEventListener('mousedown', onDoc);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDoc);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);
  useEffect(() => {
    if (open && tab === 'car') input.current?.focus();
  }, [open, tab]);

  // Painel fixo na tela, ancorado embaixo do botão pela borda esquerda dele; quando não cabe inteiro,
  // a altura vai até a borda da janela, com rolagem interna. Só abre em cima com o botão colado ao pé
  // da janela. Nunca abre ao lado: ali ele cobria o menu lateral. O painel
  // não cobre o botão que o abriu nem passa da área de conteúdo para cima do menu.
  useLayoutEffect(() => {
    if (!open) return;
    const MIN_BELOW = 280;
    const place = () => {
      const r = trigger.current?.getBoundingClientRect();
      if (!r) return;
      if (window.matchMedia('(max-width: 760px)').matches) {
        setPos({});
        return;
      }
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const width = Math.min(560, vw - 32);
      // Dentro da página, a borda esquerda da área de conteúdo é o limite; num diálogo, a da janela.
      const inDialog = !!trigger.current?.closest('[role="dialog"]');
      const main = inDialog ? null : document.querySelector('main')?.getBoundingClientRect();
      const minLeft = Math.max(16, main ? main.left + 16 : 16);
      const left = Math.max(minLeft, Math.min(r.left, vw - width - 16));
      // Altura natural do painel (sem o limite de altura que esta função possa ter posto antes).
      const panel = pop.current?.firstElementChild as HTMLElement | null;
      const height = panel ? panel.scrollHeight + (panel.offsetHeight - panel.clientHeight) : 420;
      const clampTop = (top: number, h: number) => Math.max(16, Math.min(top, vh - h - 16));
      if (vh - r.bottom - 8 >= height) {
        setPos({ top: clampTop(r.bottom + 6, height), left });
        return;
      }
      // Não coube inteiro embaixo: continua embaixo do botão, com a altura até a borda da janela e
      // rolagem interna (o rodapé com Aplicar fica preso). Só sobe quando embaixo sobra menos que o
      // mínimo para escolher; em cima, para antes do cabeçalho do sistema e da faixa da seção.
      const below = vh - r.bottom - 22;
      if (below >= MIN_BELOW) {
        setPos({ top: r.bottom + 6, left, maxHeight: below });
        return;
      }
      const stuck = inDialog ? null : document.querySelector('.dash-section__head.is-stuck')?.getBoundingClientRect();
      const ceiling = Math.max(16, (main?.top ?? 0) + 8, (stuck?.bottom ?? 0) + 8);
      const above = r.top - 6 - ceiling;
      if (above >= height) {
        setPos({ top: r.top - 6 - height, left });
        return;
      }
      const maxHeight = Math.max(below, above);
      setPos({ top: below >= above ? r.bottom + 6 : r.top - 6 - maxHeight, left, maxHeight });
    };
    place();
    const ro = pop.current ? new ResizeObserver(place) : null;
    if (pop.current) ro?.observe(pop.current);
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => {
      ro?.disconnect();
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
    };
  }, [open, tab]);

  const draftN = normalizeGroup(draft);
  const total = fleet.filter((v) => inGroup(v, draftN)).length;
  // As opções de cada grupo, com quantos carros cada uma tem dado o resto do recorte (o próprio
  // grupo fica de fora da conta: é o que a pessoa ganharia ao marcar).
  const options = useMemo(() => {
    const out = {} as Record<FleetDim, { value: string; n: number }[]>;
    for (const dim of FLEET_DIMS) {
      const all = new Map<string, number>();
      for (const v of fleet) {
        const value = dimValue(v, dim);
        if (value !== null && !all.has(value)) all.set(value, 0);
      }
      for (const v of fleet) {
        const value = dimValue(v, dim);
        if (value !== null && inGroup(v, draftN, dim)) all.set(value, (all.get(value) ?? 0) + 1);
      }
      const size = (value: string) => fleet.filter((v) => dimValue(v, dim) === value).length;
      out[dim] = [...all.entries()].map(([value, n]) => ({ value, n })).sort((a, b) => size(b.value) - size(a.value) || a.value.localeCompare(b.value));
    }
    return out;
  }, [fleet, draftN]);

  const toggle = (dim: FleetDim, value: string) =>
    setDraft((g) => {
      const cur = g?.[dim] ?? [];
      const next = cur.includes(value) ? cur.filter((x) => x !== value) : [...cur, value];
      return normalizeGroup({ ...(g ?? {}), [dim]: next });
    });

  const q = query.trim().toLowerCase();
  const results = (q ? vehicles.filter((v) => v.code.toLowerCase().includes(q) || carLabel(v.code).includes(q) || v.plate.toLowerCase().includes(q)) : vehicles).slice(0, 8);
  const dirty = !sameGroup(draft, group) || !!vehicleId;

  return (
    <span ref={root} className={`wperiod wscope wfleet${open ? ' is-open' : ''}`}>
      <button
        ref={trigger}
        type="button"
        className={`wperiod__trigger${selected || active ? ' is-vehicle' : ''}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        title={
          selected
            ? [`${s.vehicle} ${carLabel(selected.code)}`, carInfo(selected.code)].filter(Boolean).join(' · ')
            : active
              ? `${s.groupTitle}: ${groupLabel(active)}${activeCount !== null && showCount ? ` · ${formatNumber(activeCount)} ${activeCount === 1 ? s.bus : s.buses}` : ''}`
              : carTab
                ? s.fleetHint
                : `${s.fleet} · ${s.filterTitle}`
        }
        onClick={() => (open ? setOpen(false) : openPanel())}
      >
        {active && !selected ? <ListFilter size={13} aria-hidden className="wperiod__icon" /> : <Bus size={13} aria-hidden className="wperiod__icon" />}
        <span className="wperiod__label">
          {selected ? <CarCode code={selected.code} /> : active ? <span className="wfleet__name">{groupLabel(active)}</span> : s.fleet}
          {showCount && active && !selected && activeCount !== null && <small className="wfleet__n">{formatNumber(activeCount)} {activeCount === 1 ? s.bus : s.buses}</small>}
        </span>
        <ChevronDown size={12} aria-hidden className="wperiod__chevron" />
      </button>
      {open &&
        createPortal(
          <>
            <div className="period__backdrop" onClick={close} aria-hidden />
            <div ref={pop} className="wperiod__pop wfleet__pop" style={pos ? { top: pos.top, left: pos.left } : { visibility: 'hidden' }}>
              <div id={panelId} role="dialog" aria-modal="false" aria-label={s.choose} className="wfleet__panel" style={pos?.maxHeight ? { maxHeight: pos.maxHeight } : undefined}>
                <header className="wfleet__head">
                  {carTab ? (
                    <div className="tp-segmented" role="radiogroup" aria-label={s.choose}>
                      <button type="button" role="radio" aria-checked={tab === 'group'} className={`tp-segmented__item${tab === 'group' ? ' is-active' : ''}`} onClick={() => setTab('group')}>
                        {s.tabGroup}
                      </button>
                      <button type="button" role="radio" aria-checked={tab === 'car'} className={`tp-segmented__item${tab === 'car' ? ' is-active' : ''}`} onClick={() => setTab('car')}>
                        {s.tabCar}
                      </button>
                    </div>
                  ) : (
                    <strong className="wfleet__title">{s.filterTitle}</strong>
                  )}
                  {tab === 'group' && fleet.length > 0 && (
                    <span className="wfleet__count" aria-live="polite">
                      <b>{formatNumber(total)}</b> {s.ofFleet.replace('{t}', formatNumber(fleet.length))}
                    </span>
                  )}
                </header>

                {tab === 'group' ? (
                  facets.isPending ? (
                    <BrandLoader size={36} label={s.loading} />
                  ) : facets.isError || fleet.length === 0 ? (
                    <p className="wfleet__none">{s.failed}</p>
                  ) : (
                    <>
                      <div className="wfleet__groups">
                        {FLEET_DIMS.map((dim) => (
                          <FacetRow key={dim} label={s.dims[dim]} dim={dim} options={options[dim]} picked={draftN?.[dim] ?? []} onToggle={(v) => toggle(dim, v)} />
                        ))}
                      </div>
                      <footer className="wfleet__foot">
                        <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm" disabled={!draftN} onClick={() => setDraft(null)}>
                          {s.clear}
                        </button>
                        {total === 0 && <span className="wfleet__warn" role="status">{s.empty}</span>}
                        <span className="wfleet__spacer" />
                        {onApplyAll && (
                          <button
                            type="button"
                            className="tp-btn tp-btn--secondary tp-btn--sm"
                            disabled={total === 0}
                            title={s.applyAllHint}
                            onClick={() => {
                              onApplyAll(draftN);
                              close();
                            }}
                          >
                            {s.applyAll}
                          </button>
                        )}
                        <button
                          type="button"
                          className="tp-btn tp-btn--primary tp-btn--sm"
                          disabled={total === 0 || !dirty}
                          onClick={() => {
                            onChange({ vehicleId: null, group: draftN });
                            close();
                          }}
                        >
                          {s.apply}
                        </button>
                      </footer>
                    </>
                  )
                ) : (
                  <div className="wfleet__car">
                    <label className="wscope__search">
                      <Search size={14} aria-hidden />
                      <input ref={input} type="text" autoComplete="off" className="tp-input" placeholder={s.search} value={query} onChange={(e) => setQuery(e.target.value)} aria-label={s.search} />
                    </label>
                    <div className="period__presets wperiod__presets" role="group">
                      <button
                        type="button"
                        className={`period__preset${!vehicleId && !active ? ' is-active' : ''}`}
                        aria-pressed={!vehicleId && !active}
                        onClick={() => {
                          onChange({ vehicleId: null, group: null });
                          close();
                        }}
                      >
                        <span>{s.all}</span>
                        <span className="period__preset-range">{formatNumber(fleet.length || vehicles.length)} {(fleet.length || vehicles.length) === 1 ? s.bus : s.buses}</span>
                        {!vehicleId && !active && <Check size={14} aria-hidden className="period__check" />}
                      </button>
                      {results.map((v) => (
                        <button
                          key={v.id}
                          type="button"
                          className={`period__preset${vehicleId === v.id ? ' is-active' : ''}`}
                          aria-pressed={vehicleId === v.id}
                          onClick={() => {
                            onChange({ vehicleId: v.id, group: null });
                            close();
                          }}
                        >
                          <span><CarCode code={v.code} /></span>
                          <span className="period__preset-range">{carInfo(v.code)}</span>
                          {vehicleId === v.id && <Check size={14} aria-hidden className="period__check" />}
                        </button>
                      ))}
                      {results.length === 0 && <span className="wscope__none">{s.none}</span>}
                    </div>
                  </div>
                )}
              </div>
            </div>
          </>,
          document.body,
        )}
    </span>
  );
}

function FacetRow({
  label,
  dim,
  options,
  picked,
  onToggle,
}: {
  label: string;
  dim: FleetDim;
  options: { value: string; n: number }[];
  picked: string[];
  onToggle: (value: string) => void;
}) {
  return (
    <div className="wfleet__row" role="group" aria-label={label}>
      <span className="wfleet__dim">{label}</span>
      <div className="wfleet__chips">
        {options.map((o) => {
          const on = picked.includes(o.value);
          return (
            <button
              key={o.value}
              type="button"
              role="checkbox"
              aria-checked={on}
              // Opção sem carro no recorte atual: apagada; só dá para tirar, se estiver marcada.
              disabled={o.n === 0 && !on}
              className={`wfleet__chip${on ? ' is-on' : ''}`}
              onClick={() => onToggle(o.value)}
            >
              {optionLabel(dim, o.value)}
              <em>{formatNumber(o.n)}</em>
            </button>
          );
        })}
      </div>
    </div>
  );
}
