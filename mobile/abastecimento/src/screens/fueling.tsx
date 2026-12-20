import { useMemo, useState, type ReactNode } from 'react';
import { AlertTriangle, Bus, Camera, Fuel, Gauge, LoaderCircle, ScanText, Search } from 'lucide-react';
import type { FuelVehicle } from '@app/shared';
import { photoSrc, readText, takePhoto, type Photo } from '../lib/camera';
import { pickLiters, pickOdometer, pickVehicle } from '../lib/ocr';
import { CarName, Field, MainAction, Screen, TopBar, fmtDay, fmtKm, fmtL, parseNum } from '../ui';

/** O que vai sendo montado nos três passos. */
export interface Draft {
  vehicle: FuelVehicle | null;
  busPhoto: Photo | null;
  ocrVehicle: string | null;
  km: number | null;
  noKm: boolean;
  odoPhoto: Photo | null;
  ocrOdometer: string | null;
  liters: number | null;
  pumpPhoto: Photo | null;
  ocrLiters: string | null;
}

export const emptyDraft = (): Draft => ({
  vehicle: null,
  busPhoto: null,
  ocrVehicle: null,
  km: null,
  noKm: false,
  odoPhoto: null,
  ocrOdometer: null,
  liters: null,
  pumpPhoto: null,
  ocrLiters: null,
});

type Step = 0 | 1 | 2;

/** Foto do passo: o quadro tracejado vira a foto tirada, com "Tirar de novo". */
function PhotoBox({
  photo,
  icon,
  prompt,
  reading,
  onShoot,
}: {
  photo: Photo | null;
  icon: ReactNode;
  prompt: string;
  reading: boolean;
  onShoot: () => void;
}) {
  if (!photo) {
    return (
      <button type="button" className="shoot" onClick={onShoot}>
        <span className="shoot__icon" aria-hidden>{icon}</span>
        <strong>Tirar a foto</strong>
        <span>{prompt}</span>
      </button>
    );
  }
  return (
    <div className="shot">
      <img src={photoSrc(photo)} alt="" />
      {reading ? (
        <span className="shot__reading"><LoaderCircle size={18} className="spin" aria-hidden /> Lendo a foto…</span>
      ) : (
        <button type="button" className="shot__again" onClick={onShoot}>
          <Camera size={16} aria-hidden /> Tirar de novo
        </button>
      )}
    </div>
  );
}

function useShooter<T>(read: (photo: Photo) => Promise<T>, onRead: (photo: Photo, value: T) => void) {
  const [reading, setReading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const shoot = async () => {
    setError(null);
    try {
      const photo = await takePhoto();
      if (!photo) return;
      setReading(true);
      onRead(photo, await read(photo).finally(() => setReading(false)));
    } catch {
      setReading(false);
      setError('A câmera não abriu. Confira a permissão da câmera nos ajustes do celular.');
    }
  };
  return { reading, error, shoot };
}

// ---------------------------------------------------------------------------
// Passo 1: o carro

export function CarStep({
  draft,
  vehicles,
  onBack,
  onNext,
}: {
  draft: Draft;
  vehicles: FuelVehicle[];
  onBack: () => void;
  onNext: (d: Partial<Draft>) => void;
}) {
  const [photo, setPhoto] = useState(draft.busPhoto);
  const [vehicle, setVehicle] = useState<FuelVehicle | null>(draft.vehicle);
  const [read, setRead] = useState<string | null>(draft.ocrVehicle);
  const [picking, setPicking] = useState(false);
  const [tried, setTried] = useState(Boolean(draft.busPhoto));
  const cam = useShooter(
    async (p) => pickVehicle(await readText(p), vehicles),
    (p, r) => {
      setPhoto(p);
      setTried(true);
      setRead(r.read);
      setVehicle(r.vehicle);
      setPicking(!r.vehicle);
    },
  );
  return (
    <Screen
      top={<TopBar eyebrow="Passo 1 de 3" title="Foto do ônibus" onBack={onBack} steps={{ total: 3, done: 0 }} />}
      footer={
        <MainAction
          label="Está certo"
          missing={vehicle ? [] : ['carro']}
          onClick={() => onNext({ vehicle, busPhoto: photo, ocrVehicle: read })}
        />
      }
    >
      <PhotoBox photo={photo} icon={<Bus size={34} />} prompt="Enquadre o número pintado na lateral ou na frente do carro." reading={cam.reading} onShoot={cam.shoot} />
      {cam.error && <p className="alert">{cam.error}</p>}
      {vehicle && !picking && (
        <div className="found">
          <span className="found__label">{read && photo ? 'Li o carro' : 'Carro'}</span>
          <CarName v={vehicle} size="lg" />
          <span className="found__sub">{vehicle.model}</span>
          <button type="button" className="btn btn--ghost" onClick={() => setPicking(true)}>Trocar</button>
        </div>
      )}
      {tried && !vehicle && !cam.reading && (
        <p className="alert alert--soft">
          <ScanText size={18} aria-hidden /> Não achei o número do carro na foto{read ? ` (li ${read})` : ''}. Escolha na lista.
        </p>
      )}
      {(picking || (!photo && !vehicle)) && !cam.reading && (
        <VehiclePicker
          vehicles={vehicles}
          selected={vehicle?.id ?? null}
          onPick={(v) => {
            setVehicle(v);
            setPicking(false);
          }}
          collapsed={!photo && !picking}
          onOpen={() => setPicking(true)}
        />
      )}
    </Screen>
  );
}

/** Escolher o carro na lista: busca pelo número, grade com todos (nenhum escondido). */
function VehiclePicker({
  vehicles,
  selected,
  onPick,
  collapsed,
  onOpen,
}: {
  vehicles: FuelVehicle[];
  selected: string | null;
  onPick: (v: FuelVehicle) => void;
  collapsed?: boolean;
  onOpen: () => void;
}) {
  const [q, setQ] = useState('');
  const list = useMemo(() => {
    const t = q.replace(/\D/g, '');
    return t ? vehicles.filter((v) => (v.ccoPrefix ?? '').includes(t) || v.code.includes(t)) : vehicles;
  }, [q, vehicles]);
  if (collapsed) {
    return (
      <button type="button" className="link link--center" onClick={onOpen}>
        Sem foto: escolher o carro na lista
      </button>
    );
  }
  return (
    <div className="picker">
      <label className="picker__search">
        <Search size={18} aria-hidden />
        <input inputMode="numeric" placeholder="Número do carro" value={q} onChange={(e) => setQ(e.target.value)} autoFocus />
      </label>
      <div className="picker__grid">
        {list.map((v) => (
          <button key={v.id} type="button" className={`picker__car${selected === v.id ? ' is-on' : ''}`} onClick={() => onPick(v)}>
            <CarName v={v} />
          </button>
        ))}
        {list.length === 0 && <p className="muted">Nenhum carro diesel com esse número.</p>}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Passo 2: hodômetro

export function OdometerStep({ draft, onBack, onNext }: { draft: Draft; onBack: () => void; onNext: (d: Partial<Draft>) => void }) {
  const v = draft.vehicle!;
  const [photo, setPhoto] = useState(draft.odoPhoto);
  const [text, setText] = useState(draft.km != null ? fmtKm(draft.km) : '');
  const [read, setRead] = useState<string | null>(draft.ocrOdometer);
  const [noKm, setNoKm] = useState(draft.noKm);
  const cam = useShooter(
    async (p) => pickOdometer(await readText(p), v.lastKm),
    (p, r) => {
      setPhoto(p);
      setRead(r.km != null ? String(r.km) : null);
      if (r.km != null) setText(fmtKm(r.km));
      setNoKm(false);
    },
  );
  const km = parseNum(text);
  const kmInt = km == null ? null : Math.trunc(km);
  const ran = kmInt != null && v.lastKm != null ? kmInt - v.lastKm : null;
  const check =
    kmInt == null || v.lastKm == null ? null : ran! < 0 ? (
      <span className="warn"><AlertTriangle size={16} aria-hidden /> Menor que o último km do carro ({fmtKm(v.lastKm)}). Confira.</span>
    ) : ran! > 5_000 ? (
      <span className="warn"><AlertTriangle size={16} aria-hidden /> {fmtKm(ran)} km desde o último registro. Confira.</span>
    ) : (
      <span className="ok">rodou {fmtKm(ran)} km desde {v.lastKmAt ? fmtDay(v.lastKmAt) : 'o último registro'}</span>
    );
  return (
    <Screen
      top={<TopBar eyebrow={`Passo 2 de 3 · carro ${v.ccoPrefix ?? v.code}`} title="Foto do hodômetro" onBack={onBack} steps={{ total: 3, done: 1 }} />}
      footer={
        <MainAction
          label="Está certo"
          missing={noKm || kmInt != null ? [] : ['hodômetro']}
          onClick={() => onNext({ km: noKm ? null : kmInt, noKm, odoPhoto: photo, ocrOdometer: read })}
        />
      }
    >
      <PhotoBox photo={photo} icon={<Gauge size={34} />} prompt="O painel ligado, com o número do hodômetro inteiro na foto." reading={cam.reading} onShoot={cam.shoot} />
      {cam.error && <p className="alert">{cam.error}</p>}
      {!noKm ? (
        <>
          <Field
            label={read && photo ? 'Li no hodômetro (confira)' : 'Hodômetro'}
            value={text}
            onChange={setText}
            unit="km"
            inputMode="numeric"
            required
            hint={check ?? (photo && !read && !cam.reading ? 'Não consegui ler o número: digite o que o painel mostra.' : undefined)}
          />
          <button type="button" className="link" onClick={() => setNoKm(true)}>Painel apagado ou ilegível: seguir sem o km</button>
        </>
      ) : (
        <p className="alert alert--soft">
          Sem o km deste abastecimento.{' '}
          <button type="button" className="link link--inline" onClick={() => setNoKm(false)}>Digitar o km</button>
        </p>
      )}
    </Screen>
  );
}

// ---------------------------------------------------------------------------
// Passo 3: litros no visor da bomba

export function PumpStep({ draft, pump, onBack, onNext }: { draft: Draft; pump: string; onBack: () => void; onNext: (d: Partial<Draft>) => void }) {
  const v = draft.vehicle!;
  const [photo, setPhoto] = useState(draft.pumpPhoto);
  const [text, setText] = useState(draft.liters != null ? fmtL(draft.liters) : '');
  const [read, setRead] = useState<string | null>(draft.ocrLiters);
  const cam = useShooter(
    async (p) => pickLiters(await readText(p), v.typicalLiters),
    (p, l) => {
      setPhoto(p);
      setRead(l != null ? String(l) : null);
      if (l != null) setText(fmtL(l, 1));
    },
  );
  const liters = parseNum(text);
  return (
    <Screen
      top={<TopBar eyebrow={`Passo 3 de 3 · carro ${v.ccoPrefix ?? v.code}`} title="Foto do visor da bomba" onBack={onBack} steps={{ total: 3, done: 2 }} />}
      footer={
        <MainAction
          label="Está certo"
          missing={liters != null && liters > 0 && liters <= 2000 ? [] : ['litros']}
          onClick={() => onNext({ liters: Math.round(liters! * 100) / 100, pumpPhoto: photo, ocrLiters: read })}
        />
      }
    >
      <PhotoBox photo={photo} icon={<Fuel size={34} />} prompt={`O visor da bomba ${pump} com os litros deste carro.`} reading={cam.reading} onShoot={cam.shoot} />
      {cam.error && <p className="alert">{cam.error}</p>}
      <Field
        label={read && photo ? 'Li no visor (confira)' : 'Litros'}
        value={text}
        onChange={setText}
        unit="L"
        required
        hint={
          litersHint(liters, v.typicalLiters) ?? (photo && !read && !cam.reading ? 'Não consegui ler o visor: digite os litros que ele mostra.' : undefined)
        }
      />
    </Screen>
  );
}

export function litersHint(liters: number | null, typical: number | null): ReactNode {
  if (liters == null || !typical) return null;
  if (liters > typical * 1.3)
    return <span className="warn"><AlertTriangle size={16} aria-hidden /> Acima do normal deste carro (~{fmtL(typical, 0)} L). Confira.</span>;
  if (liters < typical * 0.3)
    return <span className="warn"><AlertTriangle size={16} aria-hidden /> Bem abaixo do normal deste carro (~{fmtL(typical, 0)} L). Confira.</span>;
  return <span className="ok">normal deste carro: ~{fmtL(typical, 0)} L</span>;
}

// ---------------------------------------------------------------------------
// Conferir e registrar

export function ReviewStep({
  draft,
  online,
  onBack,
  onEdit,
  onConfirm,
}: {
  draft: Draft;
  online: boolean;
  onBack: () => void;
  onEdit: (s: Step) => void;
  onConfirm: () => void;
}) {
  const v = draft.vehicle!;
  const ran = draft.km != null && v.lastKm != null ? draft.km - v.lastKm : null;
  const hint = litersHint(draft.liters, v.typicalLiters);
  const unusual = draft.liters != null && v.typicalLiters ? draft.liters > v.typicalLiters * 1.3 || draft.liters < v.typicalLiters * 0.3 : false;
  return (
    <Screen
      top={<TopBar eyebrow="Pronto para registrar" title="Confira as 3 leituras" onBack={onBack} steps={{ total: 3, done: 3 }} />}
      footer={<MainAction label="Registrar abastecimento" onClick={onConfirm} note={online ? 'Confirma com o seu PIN.' : 'Sem sinal: fica guardado no celular e sobe sozinho.'} />}
    >
      <button type="button" className="sum" onClick={() => onEdit(0)}>
        <Thumb photo={draft.busPhoto} icon={<Bus size={26} />} />
        <span className="sum__main">
          <span className="sum__label">Carro</span>
          <CarName v={v} size="lg" />
          <span className="sum__sub">{v.model}</span>
        </span>
        <span className="sum__edit">Trocar</span>
      </button>
      <button type="button" className="sum" onClick={() => onEdit(1)}>
        <Thumb photo={draft.odoPhoto} icon={<Gauge size={26} />} />
        <span className="sum__main">
          <span className="sum__label">Hodômetro</span>
          <strong>{draft.km != null ? `${fmtKm(draft.km)} km` : 'sem km'}</strong>
          {ran != null && ran >= 0 && <span className="sum__sub ok">rodou {fmtKm(ran)} km desde {v.lastKmAt ? fmtDay(v.lastKmAt) : 'o último'}</span>}
        </span>
        <span className="sum__edit">Trocar</span>
      </button>
      <button type="button" className={`sum${unusual ? ' sum--warn' : ''}`} onClick={() => onEdit(2)}>
        <Thumb photo={draft.pumpPhoto} icon={<Fuel size={26} />} />
        <span className="sum__main">
          <span className="sum__label">Bomba</span>
          <strong>{fmtL(draft.liters)} L</strong>
          {hint && <span className="sum__sub">{hint}</span>}
        </span>
        <span className="sum__edit">Trocar</span>
      </button>
    </Screen>
  );
}

function Thumb({ photo, icon }: { photo: Photo | null; icon: ReactNode }) {
  return <span className="thumb" aria-hidden>{photo ? <img src={photoSrc(photo)} alt="" /> : icon}</span>;
}
