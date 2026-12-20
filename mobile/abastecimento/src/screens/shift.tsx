import { useState, type ReactNode } from 'react';
import { AlertTriangle, Camera, CheckCircle2, Fuel, Users } from 'lucide-react';
import { FUEL_TOLERANCE_PCT, fuelDivergencePct, type FuelPumpState } from '@app/shared';
import { photoSrc, readText, takePhoto, type Photo } from '../lib/camera';
import { numbersIn } from '../lib/ocr';
import type { LocalShift } from '../lib/device';
import type { QueueState } from '../lib/sync';
import { CarName, Field, MainAction, Screen, fmtDay, fmtL, fmtTime, parseNum } from '../ui';

/** Foto opcional do visor do encerrante; o número lido preenche o campo vazio. */
function MeterPhoto({ photo, onPhoto }: { photo: Photo | null; onPhoto: (p: Photo, read: number | null) => void }) {
  const [busy, setBusy] = useState(false);
  const shoot = async () => {
    const p = await takePhoto().catch(() => null);
    if (!p) return;
    setBusy(true);
    const lines = await readText(p);
    setBusy(false);
    // O encerrante é o maior número do visor (o totalizador da bomba).
    const nums = lines.flatMap((l) => numbersIn(l.text).map((n) => n.value)).filter((n) => n >= 1000);
    onPhoto(p, nums.length ? Math.max(...nums) : null);
  };
  return photo ? (
    <div className="meter-photo">
      <img src={photoSrc(photo)} alt="Foto do visor" />
      <button type="button" className="btn btn--ghost" onClick={shoot} disabled={busy}>
        <Camera size={18} aria-hidden /> {busy ? 'Lendo…' : 'Tirar de novo'}
      </button>
    </div>
  ) : (
    <button type="button" className="dashed" onClick={shoot} disabled={busy}>
      <Camera size={22} aria-hidden /> {busy ? 'Lendo a foto…' : 'Foto do visor (opcional)'}
    </button>
  );
}

// ---------------------------------------------------------------------------
// Abrir o turno

export function OpenShift({
  top,
  pumps,
  defaultPump,
  onOpen,
}: {
  top: ReactNode;
  pumps: FuelPumpState[];
  defaultPump: string | null;
  onOpen: (pump: string, meter: number, photo: Photo | null) => void;
}) {
  const [pump, setPump] = useState(defaultPump ?? pumps[0]?.pump ?? '1');
  const [text, setText] = useState('');
  const [photo, setPhoto] = useState<Photo | null>(null);
  const state = pumps.find((p) => p.pump === pump);
  const meter = parseNum(text);
  const below = meter != null && state?.lastCloseMeter != null && meter < state.lastCloseMeter;
  return (
    <Screen
      top={top}
      footer={<MainAction label="Abrir o turno" missing={meter == null ? ['encerrante'] : []} onClick={() => onOpen(pump, meter!, photo)} />}
    >
      <div className="intro">
        <h1>Abrir o turno</h1>
        <p>Antes do primeiro carro, anote o encerrante que a bomba mostra agora.</p>
      </div>
      <div className="group">
        <span className="group__label">Bomba</span>
        <div className="seg" role="radiogroup" aria-label="Bomba">
          {pumps.map((p) => (
            <button key={p.pump} type="button" role="radio" aria-checked={pump === p.pump} className={pump === p.pump ? 'is-on' : undefined} onClick={() => setPump(p.pump)}>
              {p.pump}
            </button>
          ))}
        </div>
        {state?.openShift && (
          <span className="warn">
            <AlertTriangle size={16} aria-hidden /> A bomba {pump} tem turno aberto por {state.openShift.openedBy} desde {fmtDay(state.openShift.openedAt)} às{' '}
            {fmtTime(state.openShift.openedAt)}. Feche aquele turno no outro celular.
          </span>
        )}
      </div>
      <Field
        label={`Encerrante da bomba ${pump} (litros)`}
        value={text}
        onChange={setText}
        unit="L"
        required
        error={below ? `Menor que o último fechamento (${fmtL(state!.lastCloseMeter)} L). Confira o visor.` : null}
        hint={
          state?.lastCloseMeter != null
            ? `Fechou em ${fmtL(state.lastCloseMeter)} L${state.lastClosedAt ? ` (${fmtDay(state.lastClosedAt)} às ${fmtTime(state.lastClosedAt)})` : ''}. Confira com o visor.`
            : 'Primeiro turno desta bomba no aplicativo.'
        }
      />
      <MeterPhoto
        photo={photo}
        onPhoto={(p, read) => {
          setPhoto(p);
          if (read != null && !text) setText(fmtL(read));
        }}
      />
    </Screen>
  );
}

// ---------------------------------------------------------------------------
// O turno aberto

export function ShiftHome({
  top,
  shift,
  queuedIds,
  onFuel,
  onClose,
  onSwitch,
}: {
  top: ReactNode;
  shift: LocalShift;
  queuedIds: Set<string>;
  onFuel: () => void;
  onClose: () => void;
  onSwitch: () => void;
}) {
  const total = shift.records.reduce((s, r) => s + r.liters, 0);
  const list = [...shift.records].reverse();
  return (
    <Screen
      top={top}
      footer={
        <div className="foot__row">
          <button type="button" className="btn btn--ghost" onClick={onSwitch}>
            <Users size={18} aria-hidden /> Trocar pessoa
          </button>
          <button type="button" className="btn btn--ghost" onClick={onClose}>Fechar o turno</button>
        </div>
      }
    >
      <div className="intro">
        <h1>Turno da bomba {shift.pump}</h1>
        <p>
          Aberto às {fmtTime(shift.openedAt)} por {shift.openedBy} · encerrante {fmtL(shift.openMeter)} L
        </p>
      </div>
      <button type="button" className="btn btn--hero" onClick={onFuel}>
        <Fuel size={30} aria-hidden />
        Abastecer um carro
      </button>
      <dl className="totals">
        <div><dt>Carros abastecidos</dt><dd>{shift.records.length}</dd></div>
        <div><dt>Soma dos carros</dt><dd>{fmtL(total)} L</dd></div>
      </dl>
      {list.length > 0 && (
        <div className="list">
          {list.map((r) => (
            <div key={r.clientId} className="row">
              <span className="row__main">
                <strong><CarName v={{ code: r.vehicleCode ?? r.vehicleLabel, ccoPrefix: r.vehicleLabel }} /></strong>
                <span>{fmtTime(r.at)} · {r.by}{r.odometerKm != null ? ` · ${r.odometerKm.toLocaleString('pt-BR')} km` : ''}</span>
              </span>
              <span className="row__side">
                <strong>{fmtL(r.liters)} L</strong>
                <span className={queuedIds.has(r.clientId) ? 'tag tag--wait' : 'tag tag--ok'}>{queuedIds.has(r.clientId) ? 'na fila' : 'enviado'}</span>
              </span>
            </div>
          ))}
        </div>
      )}
    </Screen>
  );
}

// ---------------------------------------------------------------------------
// Fechar o turno

export function CloseShift({
  top,
  shift,
  queue,
  onClose,
}: {
  top: ReactNode;
  shift: LocalShift;
  queue: QueueState;
  onClose: (meter: number, photo: Photo | null) => void;
}) {
  const [text, setText] = useState('');
  const [photo, setPhoto] = useState<Photo | null>(null);
  const total = Math.round(shift.records.reduce((s, r) => s + r.liters, 0) * 100) / 100;
  const meter = parseNum(text);
  const below = meter != null && meter < shift.openMeter;
  const pumpL = meter != null && !below ? Math.round((meter - shift.openMeter) * 100) / 100 : null;
  const pct = pumpL != null ? fuelDivergencePct(pumpL, total) : null;
  const inside = pct == null || Math.abs(pct) <= FUEL_TOLERANCE_PCT;
  return (
    <Screen
      top={top}
      footer={
        <MainAction
          label="Fechar o turno"
          missing={meter == null ? ['encerrante'] : []}
          onClick={() => (below ? undefined : onClose(meter!, photo))}
          note={queue.pending > 0 ? `${queue.pending} envio${queue.pending > 1 ? 's' : ''} ainda na fila: sobe${queue.pending > 1 ? 'm' : ''} quando o sinal voltar.` : undefined}
        />
      }
    >
      <div className="intro">
        <h1>Fechar o turno</h1>
        <p>Bomba {shift.pump} · {fmtTime(shift.openedAt)} às agora</p>
      </div>
      <dl className="totals">
        <div><dt>Carros abastecidos</dt><dd>{shift.records.length}</dd></div>
        <div><dt>Soma dos carros</dt><dd>{fmtL(total)} L</dd></div>
      </dl>
      <Field
        label="Encerrante agora (litros)"
        value={text}
        onChange={setText}
        unit="L"
        required
        error={below ? `Menor que o da abertura (${fmtL(shift.openMeter)} L). Confira o visor.` : null}
        hint={`Na abertura: ${fmtL(shift.openMeter)} L`}
      />
      <MeterPhoto
        photo={photo}
        onPhoto={(p, read) => {
          setPhoto(p);
          if (read != null && !text) setText(fmtL(read));
        }}
      />
      {pumpL != null && (
        <section className={`check${inside ? '' : ' check--warn'}`}>
          <h2>Conferência da bomba</h2>
          <dl>
            <div><dt>Bomba (encerrante)</dt><dd>{fmtL(pumpL)} L</dd></div>
            <div><dt>Soma dos {shift.records.length} carros</dt><dd>{fmtL(total)} L</dd></div>
            <div className="check__total">
              <dt>Diferença</dt>
              <dd>
                {fmtL(Math.round((pumpL - total) * 10) / 10)} L · {pct == null ? '—' : `${pct.toLocaleString('pt-BR', { maximumFractionDigits: 2 })}%`}
              </dd>
            </div>
          </dl>
          <p>
            {inside ? <CheckCircle2 size={18} aria-hidden /> : <AlertTriangle size={18} aria-hidden />}
            {inside
              ? `Dentro da tolerância de ${FUEL_TOLERANCE_PCT.toLocaleString('pt-BR')}%.`
              : `Acima da tolerância de ${FUEL_TOLERANCE_PCT.toLocaleString('pt-BR')}%: o PCM recebe o aviso para conferir. Confira o encerrante antes de fechar.`}
          </p>
        </section>
      )}
    </Screen>
  );
}
