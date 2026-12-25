import { useMemo, useState, type ReactNode } from 'react';
import { AlertTriangle, Bus, Camera, CameraOff, Fuel, Gauge, Keyboard, List, LoaderCircle, Pencil, Search } from 'lucide-react';
import { fuelPumpLiters, type FuelVehicle } from '@app/shared';
import { photoSrc, takePhoto, type Photo } from '../lib/camera';
import { LINK_TEXT, type Link } from '../lib/link';
import { PUMP_READING_MAX } from '../lib/ocr';
import { readOdometerPhoto, readPumpPhoto, readVehiclePhoto } from '../lib/remote-read';
import { Button, CarName, EditKey, Field, IconButton, Led, Lens, MainAction, Notice, Panel, Piece, Screen, Sphere, StepRail, TopBar, asKm, asLiters, carLabel, fmtDay, fmtKm, fmtL, parseNum } from '../ui';
import './fueling.css';

/**
 * O que vai sendo montado nos três passos: ônibus, hodômetro e bomba. O passo da bomba
 * tem duas fotos, uma antes e outra depois de abastecer.
 */
export interface Draft {
  vehicle: FuelVehicle | null;
  busPhoto: Photo | null;
  ocrVehicle: string | null;
  km: number | null;
  noKm: boolean;
  odoPhoto: Photo | null;
  ocrOdometer: string | null;
  /** Leitura do visor antes de abastecer (0 quando o visor zera a cada carro). */
  pumpStart: number | null;
  pumpStartPhoto: Photo | null;
  ocrPumpStart: string | null;
  /** Leitura do visor depois de abastecer; `pumpPhoto` e `ocrLiters` são a foto e a leitura dela. */
  pumpEnd: number | null;
  pumpPhoto: Photo | null;
  ocrLiters: string | null;
  /** Litros abastecidos: a leitura do fim menos a do início. */
  liters: number | null;
}

export const emptyDraft = (): Draft => ({
  vehicle: null,
  busPhoto: null,
  ocrVehicle: null,
  km: null,
  noKm: false,
  odoPhoto: null,
  ocrOdometer: null,
  pumpStart: null,
  pumpStartPhoto: null,
  ocrPumpStart: null,
  pumpEnd: null,
  pumpPhoto: null,
  ocrLiters: null,
  liters: null,
});

/** Maior abastecimento aceito de uma vez, em litros (o mesmo limite do servidor). */
export const MAX_LITERS = 2_000;

/** Litros pelas duas leituras; null enquanto falta uma delas ou a conta não fecha num abastecimento válido. */
export function draftLiters(pumpStart: number | null, pumpEnd: number | null): number | null {
  if (pumpStart == null || pumpEnd == null) return null;
  const liters = fuelPumpLiters(pumpStart, pumpEnd);
  return liters > 0 && liters <= MAX_LITERS ? liters : null;
}

/** Onde retomar um abastecimento que ficou pela metade (o aplicativo fechou com o carro na bomba). */
export function draftView(d: Draft): 'car' | 'odo' | 'pumpStart' | 'pumpEnd' | 'review' {
  if (!d.vehicle) return 'car';
  if (d.liters != null) return 'review';
  if (d.pumpStart != null) return 'pumpEnd';
  return d.km != null || d.noKm ? 'pumpStart' : 'odo';
}

export type Step = 'car' | 'odo' | 'pumpStart' | 'pumpEnd';

/** Texto do campo → leitura do visor com duas casas; vazio → null. */
function readingOf(text: string): number | null {
  const n = parseNum(text);
  return n == null ? null : Math.round(n * 100) / 100;
}
const badReading = (n: number | null) => n != null && (n < 0 || n > PUMP_READING_MAX);

/** Espaço que não quebra: o número não se separa da unidade no fim da linha. */
const NBSP = '\u00a0';

const cx = (...parts: (string | false | null | undefined)[]) => parts.filter(Boolean).join(' ');

// ---------------------------------------------------------------------------
// Peças da tela de fotos

type GuideKind = 'bus' | 'odo' | 'pump';

/** Desenho do que enquadrar: o número procurado fica aceso em azul. */
function Guide({ kind }: { kind: GuideKind }) {
  if (kind === 'bus')
    return (
      <svg className="fl-guide" viewBox="0 0 168 136" width="168" height="136" aria-hidden>
        <path className="fl-guide__body" d="M26 14a12 12 0 0 1 12-12h92a12 12 0 0 1 12 12v94a12 12 0 0 1-12 12H38a12 12 0 0 1-12-12zM26 79h116M37 35h94v35H37zM84 35v35M38 120v12h20v-12M110 120v12h20v-12M26 42h-9v20M142 42h9v20" />
        <circle className="fl-guide__body" cx="47" cy="100" r="8" />
        <circle className="fl-guide__body" cx="121" cy="100" r="8" />
        <rect className="fl-guide__mark" x="50" y="9" width="68" height="19" rx="4" />
        <text className="fl-guide__digits" x="84" y="24" textAnchor="middle">81759</text>
      </svg>
    );
  if (kind === 'odo')
    return (
      <svg className="fl-guide" viewBox="0 0 168 136" width="168" height="136" aria-hidden>
        <path className="fl-guide__body" d="M14 108a70 70 0 0 1 140 0M84 38v10M34 58l7 7M134 58l-7 7M22 96h10M146 96h-10M84 100l26-34" />
        <circle className="fl-guide__body" cx="84" cy="102" r="6" />
        <rect className="fl-guide__mark" x="40" y="112" width="88" height="21" rx="4" />
        <text className="fl-guide__digits" x="84" y="128" textAnchor="middle">412880</text>
      </svg>
    );
  return (
    <svg className="fl-guide" viewBox="0 0 168 136" width="168" height="136" aria-hidden>
      <path className="fl-guide__body" d="M38 134V14a12 12 0 0 1 12-12h56a12 12 0 0 1 12 12v120M28 134h100M118 62h10a10 10 0 0 1 10 10v34a8 8 0 0 0 16 0V44l-14-14M50 74h56M50 92h56" />
      <rect className="fl-guide__mark" x="48" y="18" width="60" height="30" rx="4" />
      <text className="fl-guide__digits" x="78" y="39" textAnchor="middle">1102,1</text>
    </svg>
  );
}

/** Visor vazio: mostra o que enquadrar. Tocar nele abre a câmera, igual ao botão do rodapé. */
function Finder({ kind, prompt, failed, onShoot }: { kind: GuideKind; prompt: ReactNode; failed?: boolean; onShoot: () => void }) {
  return (
    <button type="button" className={cx('fl-finder', failed && 'fl-finder--failed')} onClick={onShoot} aria-label={failed ? 'Tentar abrir a câmera novamente' : 'Tirar a foto'}>
      <i aria-hidden />
      <i aria-hidden />
      <i aria-hidden />
      <i aria-hidden />
      {failed ? <CameraOff size={44} strokeWidth={1.6} aria-hidden /> : <Guide kind={kind} />}
      {!failed && <span className="fl-finder__text">{prompt}</span>}
    </button>
  );
}

/**
 * A foto tirada: ocupa a moldura inteira, sem faixas, para a pessoa comparar com o número lido.
 * A tecla de tirar de novo fica no canto de cima, fora do meio da foto, onde está o número.
 * Enquanto a foto é lida, a luz varre a foto (o botão do rodapé diz "Lendo a foto").
 */
function Shot({ photo, reading, onShoot }: { photo: Photo; reading: boolean; onShoot: () => void }) {
  return (
    <div className={cx('fl-shot', reading && 'is-reading')}>
      <img src={photoSrc(photo)} alt="" />
      {reading ? (
        <i className="fl-shot__scan" aria-hidden />
      ) : (
        <button type="button" className="icon-btn icon-btn--key fl-shot__key" onClick={onShoot} aria-label="Tirar a foto de novo">
          <Camera size={24} aria-hidden />
        </button>
      )}
    </div>
  );
}

/** Linha em branco que guarda o lugar da conferência enquanto a leitura não chega: a tela não pula. */
const HOLD = <span className="fl-line">{'\u00a0'}</span>;

/** "Padron 13 m · Diesel" em uma linha: se faltar largura, é o modelo que encolhe; o combustível fica inteiro. */
function Model({ text, className }: { text: string; className?: string }) {
  const cut = text.lastIndexOf(' · ');
  return (
    <span className={cx('fl-model', className)}>
      <span>{cut < 0 ? text : text.slice(0, cut)}</span>
      {cut >= 0 && <span>{text.slice(cut)}</span>}
    </span>
  );
}

/** A foto não deu leitura: ela encolhe (o toque tira outra) e o aviso diz o que fazer. */
function Missed({ photo, tone = 'warn', title, children, onShoot }: { photo: Photo; tone?: 'warn' | 'info'; title: string; children: ReactNode; onShoot?: () => void }) {
  return (
    <div className="fl-missed">
      {onShoot ? (
        <button type="button" className="fl-thumb fl-thumb--lg" onClick={onShoot} aria-label="Tirar outra foto">
          <img src={photoSrc(photo)} alt="" />
          <i className="fl-thumb__chip" aria-hidden>
            <Camera size={18} />
          </i>
        </button>
      ) : (
        <span className="fl-thumb fl-thumb--lg" aria-hidden>
          <img src={photoSrc(photo)} alt="" />
        </span>
      )}
      <Notice tone={tone} title={title}>
        {children}
      </Notice>
    </div>
  );
}

/** Linha de conferência abaixo do número: ponto verde quando está normal, alerta âmbar quando foge. */
function Line({ tone = 'info', children }: { tone?: 'ok' | 'warn' | 'info'; children: ReactNode }) {
  return (
    <span className={`fl-line fl-line--${tone}`}>
      {tone === 'ok' ? <Led tone="ok" /> : tone === 'warn' ? <AlertTriangle size={18} aria-hidden /> : null}
      <span>{children}</span>
    </span>
  );
}

/** Aviso de câmera: o texto vem de useShooter, separado em título e orientação. */
function CameraNotice({ error }: { error: string | null }) {
  if (!error) return null;
  const cut = error.indexOf('. ');
  return (
    <Notice tone="crit" title={cut > 0 ? error.slice(0, cut + 1) : error}>
      {cut > 0 ? error.slice(cut + 2) : null}
    </Notice>
  );
}

/** Rodapé dos passos de foto: sem foto, o botão tira a foto; com leitura na tela, confirma. */
function StepAction({
  shooting,
  cam,
  missing,
  fix,
  note,
  shootNote,
  onTry,
  onNext,
}: {
  /** Ainda não há foto nem número na tela: o botão principal abre a câmera. */
  shooting: boolean;
  cam: { reading: boolean; error: string | null; shoot: () => void };
  missing: string[];
  /** O que está com erro à vista e impede de seguir. */
  fix?: string | null;
  note: ReactNode;
  shootNote: ReactNode;
  onTry: () => void;
  onNext: () => void;
}) {
  // Um indicador só: o botão ocupado (e a luz sobre a foto). A linha de baixo já é a do passo seguinte, e o rodapé não muda de altura.
  if (cam.reading) return <MainAction label="Lendo a foto" busy onClick={() => undefined} note={note} />;
  if (shooting)
    return (
      <MainAction
        label={cam.error ? 'Tentar novamente' : 'Tirar a foto'}
        icon={<Camera size={26} strokeWidth={2.4} aria-hidden />}
        onClick={cam.shoot}
        note={shootNote}
      />
    );
  return (
    <MainAction
      label="Está certo"
      missing={missing}
      fix={fix}
      onTry={onTry}
      onClick={onNext}
      note={note}
    />
  );
}

function useShooter<T>(read: (photo: Photo) => Promise<T>, onRead: (photo: Photo, value: T) => void) {
  const [reading, setReading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // A foto que acabou de ser tirada aparece na tela enquanto o celular lê o número dela.
  const [pending, setPending] = useState<Photo | null>(null);
  const shoot = async () => {
    setError(null);
    try {
      const photo = await takePhoto();
      if (!photo) return;
      setPending(photo);
      setReading(true);
      onRead(photo, await read(photo).finally(() => setReading(false)));
    } catch {
      setReading(false);
      setError('A câmera não abriu. Confira a permissão da câmera nos ajustes do celular.');
    }
  };
  return { reading, error, pending: reading ? pending : null, shoot: () => void shoot(), dismiss: () => setError(null) };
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
  const [pressed, setPressed] = useState(false);
  const cam = useShooter(
    (p) => readVehiclePhoto(p, vehicles),
    (p, r) => {
      setPhoto(p);
      setRead(r.read);
      setVehicle(r.vehicle);
      setPicking(!r.vehicle);
    },
  );
  const shooting = !photo && !vehicle && !picking;
  return (
    <Screen
      top={<TopBar eyebrow="Passo 1 de 3" title="Foto do ônibus" onBack={onBack} />}
      footer={
        <StepAction
          shooting={shooting}
          cam={cam}
          missing={vehicle ? [] : ['ônibus']}
          note="Em seguida: foto do hodômetro."
          shootNote={cam.error ? 'Sem a câmera, dá para seguir pela lista.' : 'O celular lê o número. Você só confere.'}
          onTry={() => setPressed(true)}
          onNext={() => onNext({ vehicle, busPhoto: photo, ocrVehicle: read })}
        />
      }
    >
      <Panel className="fl">
        <StepRail current={0} />
        {cam.reading && (cam.pending ?? photo) ? (
          <>
            <Shot photo={cam.pending ?? photo!} reading onShoot={cam.shoot} />
            {/* A peça do número já no tamanho final, com o mostrador vazio pulsando. */}
            <Piece>
              <span className="t-label">Número do ônibus</span>
              <div className="fl-read">
                <Lens align="center" value="" waiting />
                <EditKey label="Trocar o ônibus" disabled />
              </div>
              {HOLD}
            </Piece>
          </>
        ) : picking ? (
          <>
            {photo &&
              (vehicle ? (
                <Missed photo={photo} tone="info" title="Trocar o ônibus">
                  Escolha o ônibus certo na lista ou tire outra foto.
                </Missed>
              ) : (
                <Missed photo={photo} title="Não achei o número do ônibus na foto">
                  {read ? `Li ${read}. ` : ''}Escolha na lista ou tire outra foto.
                </Missed>
              ))}
            <CameraNotice error={cam.error} />
            <VehiclePicker
              vehicles={vehicles}
              selected={vehicle?.id ?? null}
              missing={pressed && !vehicle}
              onShoot={cam.shoot}
              onPick={(v) => {
                // Carro escolhido na lista: o aviso da câmera já não tem o que dizer.
                cam.dismiss();
                setVehicle(v);
                setPicking(false);
              }}
            />
          </>
        ) : (
          <>
            {photo ? (
              <Shot photo={photo} reading={false} onShoot={cam.shoot} />
            ) : (
              !vehicle && (
                <Finder
                  kind="bus"
                  failed={Boolean(cam.error)}
                  onShoot={cam.shoot}
                  prompt={
                    <>
                      Enquadre o <b>número do ônibus</b>, na frente ou na lateral.
                    </>
                  }
                />
              )
            )}
            <CameraNotice error={cam.error} />
            {vehicle && (
              <Piece>
                <span className="t-label">{read && photo ? 'Li o número do ônibus (confira)' : 'Ônibus'}</span>
                <div className="fl-read">
                  <Lens align="center" value={<CarName v={vehicle} />} />
                  <EditKey label={`Trocar o ônibus ${carLabel(vehicle)}`} onClick={() => setPicking(true)} />
                </div>
                {vehicle.model && <Line tone="ok">{vehicle.model}</Line>}
              </Piece>
            )}
            {vehicle && !photo && (
              <Button full icon={<Camera size={20} aria-hidden />} onClick={cam.shoot}>
                Tirar a foto do ônibus
              </Button>
            )}
          </>
        )}
      </Panel>
      {shooting && !cam.reading && (
        <Button
          full
          tall
          icon={<List size={22} aria-hidden />}
          onClick={() => {
            cam.dismiss();
            setPicking(true);
          }}
        >
          Escolher o ônibus na lista
        </Button>
      )}
    </Screen>
  );
}

/** Escolher o carro na lista: busca pelo número, grade com todos (nenhum escondido). */
function VehiclePicker({
  vehicles,
  selected,
  missing,
  onPick,
  onShoot,
}: {
  vehicles: FuelVehicle[];
  selected: string | null;
  /** A pessoa tentou seguir sem escolher: a busca acende em vermelho. */
  missing?: boolean;
  onPick: (v: FuelVehicle) => void;
  onShoot: () => void;
}) {
  const [q, setQ] = useState('');
  const list = useMemo(() => {
    const t = q.replace(/\D/g, '');
    return t ? vehicles.filter((v) => (v.ccoPrefix ?? '').includes(t) || v.code.includes(t)) : vehicles;
  }, [q, vehicles]);
  return (
    <Piece tight className={cx('fl-picker', missing && 'is-missing')}>
      <div className="fl-picker__bar">
        <label className="fl-search">
          <Search size={22} aria-hidden />
          <input inputMode="numeric" placeholder="Número do ônibus" aria-label="Buscar pelo número do ônibus" value={q} onChange={(e) => setQ(e.target.value)} autoFocus />
        </label>
        <IconButton raised label="Tirar a foto do ônibus" onClick={onShoot}>
          <Camera size={24} aria-hidden />
        </IconButton>
      </div>
      {missing && (
        <span className="fl-line fl-line--crit">
          <AlertTriangle size={18} aria-hidden />
          <span>Escolha o ônibus para continuar.</span>
        </span>
      )}
      {list.length > 0 ? (
        <div className="fl-grid">
          {list.map((v) => (
            <button key={v.id} type="button" className={cx('fl-grid__car', selected === v.id && 'is-on')} aria-pressed={selected === v.id} onClick={() => onPick(v)}>
              <CarName v={v} />
            </button>
          ))}
        </div>
      ) : (
        <div className="fl-empty">
          <Sphere tone="off" size={52}>
            <Bus size={24} aria-hidden />
          </Sphere>
          {vehicles.length === 0 ? (
            <p>
              <b>A lista de ônibus ainda não chegou neste celular.</b> Com sinal, atualize a lista em Ajustes.
            </p>
          ) : (
            <p>Nenhum ônibus diesel com esse número.</p>
          )}
        </div>
      )}
    </Piece>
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
  // O campo, depois que apareceu, fica na tela: quem volta para corrigir e apaga o número inteiro
  // continua com o campo e o teclado (ver `shooting`).
  const [manual, setManual] = useState(draft.km != null);
  const [pressed, setPressed] = useState(false);
  const edit = (t: string) => {
    setManual(true);
    setText(t);
  };
  const cam = useShooter(
    (p) => readOdometerPhoto(p, v.lastKm),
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
      <Line tone="warn">Menor que o último km do ônibus ({fmtKm(v.lastKm)}). Confira.</Line>
    ) : ran! > 5_000 ? (
      <Line tone="warn">{fmtKm(ran)} km desde o último registro. Confira.</Line>
    ) : (
      <Line tone="ok">rodou {fmtKm(ran)} km desde {v.lastKmAt ? fmtDay(v.lastKmAt) : 'o último registro'}</Line>
    );
  const shooting = !photo && !noKm && !manual && text === '';
  // A foto não deu número: ela encolhe para o campo e o caminho sem km caberem na tela.
  const missed = Boolean(photo) && !read;
  return (
    <Screen
      top={<TopBar eyebrow={<CarStepLine car={carLabel(v)} step={2} />} title="Foto do hodômetro" onBack={onBack} />}
      footer={
        <StepAction
          shooting={shooting}
          cam={cam}
          missing={noKm || kmInt != null ? [] : ['hodômetro']}
          note="Em seguida: bomba, antes de abastecer."
          shootNote={cam.error ? 'Sem a câmera, dá para digitar o km.' : 'O celular lê o número. Você só confere.'}
          onTry={() => setPressed(true)}
          onNext={() => onNext({ km: noKm ? null : kmInt, noKm, odoPhoto: photo, ocrOdometer: read })}
        />
      }
    >
      <Panel className="fl">
        <StepRail current={1} />
        {cam.reading && (cam.pending ?? photo) ? (
          <>
            <Shot photo={cam.pending ?? photo!} reading onShoot={cam.shoot} />
            {/* O campo do número já no tamanho final, vazio e pulsando. */}
            <Piece>
              <Field editLabel="Corrigir o hodômetro" label="Hodômetro" value="" onChange={() => undefined} unit="km" waiting hint={HOLD} />
            </Piece>
          </>
        ) : (
          <>
            {photo && missed ? (
              <Missed photo={photo} title="Não consegui ler o número" onShoot={cam.shoot}>
                Digite o que o painel mostra ou tire outra foto.
              </Missed>
            ) : photo ? (
              <Shot photo={photo} reading={false} onShoot={cam.shoot} />
            ) : (
              shooting && (
                <Finder
                  kind="odo"
                  failed={Boolean(cam.error)}
                  onShoot={cam.shoot}
                  prompt={
                    <>
                      O painel ligado, com o <b>número do hodômetro</b> inteiro na foto.
                    </>
                  }
                />
              )
            )}
            <CameraNotice error={cam.error} />
            {noKm ? (
              <Piece>
                <div className="fl-nokm">
                  <Sphere tone="off" size={48}>
                    <Gauge size={24} aria-hidden />
                  </Sphere>
                  <span className="grow">
                    <span className="t-head">Sem o km deste abastecimento.</span>
                    <span className="fl-nokm__why">Só quando o painel está apagado ou ilegível.</span>
                  </span>
                </div>
                <Button full icon={<Keyboard size={20} aria-hidden />} onClick={() => setNoKm(false)}>
                  Digitar o km
                </Button>
              </Piece>
            ) : (
              !shooting && (
                <Piece>
                  <Field
                    editLabel="Corrigir o hodômetro"
                    label={read && photo ? 'Li no hodômetro (confira)' : 'Hodômetro'}
                    value={text}
                    onChange={edit}
                    unit="km"
                    format={asKm}
                    inputMode="numeric"
                    required
                    tried={pressed}
                    autoFocus={manual && !photo}
                    hint={check ?? undefined}
                  />
                </Piece>
              )
            )}
            {!shooting && !photo && (
              <Button full icon={<Camera size={20} aria-hidden />} onClick={cam.shoot}>
                Tirar a foto do hodômetro
              </Button>
            )}
          </>
        )}
      </Panel>
      {!cam.reading && shooting && (
        <div className="fl-options">
          <Button
            tall
            icon={<Keyboard size={22} aria-hidden />}
            onClick={() => {
              cam.dismiss();
              setManual(true);
            }}
          >
            Digitar o km
          </Button>
          <Button tall onClick={() => setNoKm(true)}>
            Seguir sem o km
          </Button>
        </div>
      )}
      {/* Com um número no campo não há por que seguir sem o km; apagando o número, o caminho volta. */}
      {!cam.reading && !shooting && !noKm && kmInt == null && (
        <Button full onClick={() => setNoKm(true)}>
          Painel apagado: seguir sem o km
        </Button>
      )}
    </Screen>
  );
}

// ---------------------------------------------------------------------------
// Passo 3: o visor da bomba, antes e depois de abastecer

/** Uma das duas fotos do visor: miniatura em cima, leitura embaixo. A da vez fica acesa e abre a câmera. */
function PumpTile({
  label,
  photo,
  value,
  placeholder,
  now,
  reading,
  onShoot,
}: {
  label: string;
  photo: Photo | null;
  value: number | null;
  /** O que aparece no lugar do número enquanto ele não existe ("depois"). */
  placeholder?: string;
  now?: boolean;
  reading?: boolean;
  onShoot?: () => void;
}) {
  const shown = value != null ? fmtL(value) : null;
  const body = (
    <>
      <span className="fl-tile__pic">
        {photo ? <img src={photoSrc(photo)} alt="" /> : onShoot ? <Camera size={26} aria-hidden /> : <Fuel size={24} aria-hidden />}
        {reading ? (
          <span className="fl-tile__veil">
            <LoaderCircle size={24} className="spin" aria-hidden />
          </span>
        ) : (
          photo && onShoot && (
            <span className="fl-tile__chip">
              <Camera size={18} aria-hidden />
            </span>
          )
        )}
      </span>
      <span className="fl-tile__row">
        <span>{label}</span>
        {shown ? <b className={shown.length > 8 ? 'is-long' : undefined}>{shown}</b> : <em>{placeholder}</em>}
      </span>
    </>
  );
  const cls = cx('fl-tile', now && 'is-now', !now && value == null && 'fl-tile--later');
  return onShoot ? (
    <button
      type="button"
      className={cls}
      onClick={onShoot}
      disabled={reading}
      aria-label={`${photo ? 'Tirar de novo a foto' : 'Tirar a foto'} do visor, ${label.toLowerCase()}`}
    >
      {body}
    </button>
  ) : (
    <div className={cls}>{body}</div>
  );
}

/** Antes de abastecer: a leitura do início. Visor que zera a cada carro mostra 0. */
export function PumpStartStep({
  draft,
  lastEnd,
  onBack,
  onNext,
}: {
  draft: Draft;
  /** Leitura do fim do último abastecimento de hoje neste celular: só uma pista para ler a foto. */
  lastEnd: number | null;
  onBack: () => void;
  onNext: (d: Partial<Draft>) => void;
}) {
  const v = draft.vehicle!;
  const [photo, setPhoto] = useState(draft.pumpStartPhoto);
  const [text, setText] = useState(draft.pumpStart != null ? fmtL(draft.pumpStart) : '');
  const [read, setRead] = useState<string | null>(draft.ocrPumpStart);
  // O campo, depois que apareceu, fica na tela mesmo com o número apagado (ver `shooting`).
  const [manual, setManual] = useState(draft.pumpStart != null);
  const [pressed, setPressed] = useState(false);
  const edit = (t: string) => {
    setManual(true);
    setText(t);
  };
  const cam = useShooter(
    async (p) => (await readPumpPhoto(p, { expected: lastEnd })).value,
    (p, l) => {
      setPhoto(p);
      setRead(l != null ? String(l) : null);
      if (l != null) setText(fmtL(l));
    },
  );
  const start = readingOf(text);
  const bad = badReading(start);
  const shooting = !photo && !manual && text === '';
  return (
    <Screen
      top={<TopBar eyebrow={<CarStepLine car={carLabel(v)} step={3} />} title="Bomba no início" onBack={onBack} />}
      footer={
        <StepAction
          shooting={shooting}
          cam={cam}
          missing={start == null ? ['leitura do início'] : []}
          fix={bad ? 'leitura do início' : null}
          note="Agora abasteça o ônibus. Depois, a foto do fim."
          shootNote={cam.error ? 'Sem a câmera, dá para digitar a leitura.' : 'O celular lê o visor. Você só confere.'}
          onTry={() => setPressed(true)}
          onNext={() => onNext({ pumpStart: start, pumpStartPhoto: photo, ocrPumpStart: read })}
        />
      }
    >
      <Panel className="fl">
        <StepRail current={2} part={{ of: 2, done: 0 }} />
        <div className="fl-tiles">
          <PumpTile label="Início" photo={cam.pending ?? photo} value={bad || cam.reading ? null : start} placeholder="agora" now reading={cam.reading} onShoot={cam.shoot} />
          <PumpTile label="Fim" photo={null} value={null} placeholder="depois" />
        </div>
        <CameraNotice error={cam.error} />
        {cam.reading ? (
          <Piece>
            <Field editLabel="Corrigir a leitura do início" label="Leitura do início" value="" onChange={() => undefined} unit="L" waiting hint={HOLD} />
          </Piece>
        ) : shooting ? (
          // Com o aviso da câmera na tela, a orientação da foto sai: o aviso já diz o que fazer.
          !cam.error && <p className="fl-prompt">
            Fotografe o <b>visor da bomba</b> antes de abastecer este ônibus.
          </p>
        ) : (
          <Piece>
            <Field
              editLabel="Corrigir a leitura do início"
              label={read && photo ? 'Li no visor, antes de abastecer' : 'Leitura do início'}
              value={text}
              onChange={edit}
              unit="L"
              format={asLiters}
              required
              tried={pressed}
              autoFocus={manual && !photo}
              error={bad ? 'Leitura fora do que o visor mostra. Confira o número.' : null}
              hint={
                start === 0 ? (
                  <Line tone="ok">Visor zerado: os litros serão a leitura do fim.</Line>
                ) : start != null ? (
                  <Line>Confira com o visor da bomba.</Line>
                ) : photo && !read ? (
                  <Line tone="warn">Não consegui ler o visor: digite os litros que ele mostra agora. Se está zerado, digite 0.</Line>
                ) : (
                  <Line>Os litros que o visor mostra antes de abastecer. Se está zerado, digite 0.</Line>
                )
              }
            />
          </Piece>
        )}
      </Panel>
      {shooting && !cam.reading && (
        <Button full tall icon={<Keyboard size={22} aria-hidden />} onClick={() => {
            // Escolheu digitar: o aviso da câmera já foi visto e sai da frente do campo.
            cam.dismiss();
            setManual(true);
          }}
        >
          Digitar a leitura sem a foto
        </Button>
      )}
    </Screen>
  );
}

/** Depois de abastecer: a leitura do fim. Os litros do carro são o fim menos o início. */
export function PumpEndStep({ draft, onBack, onNext }: { draft: Draft; onBack: () => void; onNext: (d: Partial<Draft>) => void }) {
  const v = draft.vehicle!;
  const start = draft.pumpStart ?? 0;
  const [photo, setPhoto] = useState(draft.pumpPhoto);
  const [text, setText] = useState(draft.pumpEnd != null ? fmtL(draft.pumpEnd) : '');
  const [read, setRead] = useState<string | null>(draft.ocrLiters);
  // O campo, depois que apareceu, fica na tela mesmo com o número apagado (ver `shooting`).
  const [manual, setManual] = useState(draft.pumpEnd != null);
  const [pressed, setPressed] = useState(false);
  const edit = (t: string) => {
    setManual(true);
    setText(t);
  };
  const cam = useShooter(
    async (p) => (await readPumpPhoto(p, { expected: v.typicalLiters ? start + v.typicalLiters : null, min: start })).value,
    (p, l) => {
      setPhoto(p);
      setRead(l != null ? String(l) : null);
      if (l != null) setText(fmtL(l));
    },
  );
  const end = readingOf(text);
  const diff = end == null ? null : fuelPumpLiters(start, end);
  const error =
    end == null || diff == null
      ? null
      : badReading(end)
        ? 'Leitura fora do que o visor mostra. Confira o número.'
        : diff < 0
          ? 'A leitura do fim é menor que a do início. Confira as duas leituras.'
          : diff === 0
            ? 'A leitura do fim é igual à do início: nenhum litro abastecido.'
            : diff > MAX_LITERS
              ? `Mais de ${fmtKm(MAX_LITERS)} L em um abastecimento. Confira as duas leituras.`
              : null;
  const liters = error ? null : diff;
  const shooting = !photo && !manual && text === '';
  return (
    <Screen
      top={<TopBar eyebrow={<CarStepLine car={carLabel(v)} step={3} />} title="Bomba no fim" onBack={onBack} />}
      footer={
        <StepAction
          shooting={shooting}
          cam={cam}
          missing={end == null ? ['leitura do fim'] : []}
          fix={error ? 'leitura do fim' : null}
          note="Em seguida: conferência das leituras."
          shootNote={cam.error ? 'Sem a câmera, dá para digitar a leitura.' : 'O celular lê o visor. Você só confere.'}
          onTry={() => setPressed(true)}
          onNext={() => onNext({ pumpEnd: end, liters, pumpPhoto: photo, ocrLiters: read })}
        />
      }
    >
      <Panel className="fl">
        <StepRail current={2} part={{ of: 2, done: 1 }} />
        <div className="fl-tiles">
          <PumpTile label="Início" photo={draft.pumpStartPhoto} value={start} />
          <PumpTile label="Fim" photo={cam.pending ?? photo} value={end != null && !badReading(end) && !cam.reading ? end : null} placeholder="agora" now reading={cam.reading} onShoot={cam.shoot} />
        </div>
        <CameraNotice error={cam.error} />
        {cam.reading ? (
          <Piece>
            <Field editLabel="Corrigir a leitura do fim" label="Leitura do fim" value="" onChange={() => undefined} unit="L" waiting hint={HOLD} />
          </Piece>
        ) : shooting ? (
          // Com o aviso da câmera na tela, a orientação da foto sai: o aviso já diz o que fazer.
          !cam.error && <p className="fl-prompt">
            Fotografe o <b>visor da bomba</b> depois de abastecer este ônibus.
          </p>
        ) : (
          <Piece>
            <Field
              editLabel="Corrigir a leitura do fim"
              label={read && photo ? 'Li no visor, depois de abastecer' : 'Leitura do fim'}
              value={text}
              onChange={edit}
              unit="L"
              format={asLiters}
              required
              tried={pressed}
              autoFocus={manual && !photo}
              error={error}
              hint={
                liters != null && end != null ? (
                  // A conta fica logo abaixo do número, à vista sem rolar a tela.
                  <span className="fl-calc">
                    <PumpMath start={start} end={end} liters={liters} />
                    {litersHint(liters, v.typicalLiters)}
                  </span>
                ) : photo && !read && end == null ? (
                  <Line tone="warn">Não consegui ler o visor: digite os litros que ele mostra agora.</Line>
                ) : end == null ? (
                  <Line>Os litros que o visor mostra depois de abastecer.</Line>
                ) : undefined
              }
            />
          </Piece>
        )}
      </Panel>
      {shooting && !cam.reading && (
        <Button full tall icon={<Keyboard size={22} aria-hidden />} onClick={() => {
            // Escolheu digitar: o aviso da câmera já foi visto e sai da frente do campo.
            cam.dismiss();
            setManual(true);
          }}
        >
          Digitar a leitura sem a foto
        </Button>
      )}
    </Screen>
  );
}

/** A conta à vista: "fim 1.284,6 − início 1.102,1 = 182,5 L". */
export function PumpMath({ start, end, liters }: { start: number; end: number; liters: number }) {
  return (
    <span className={cx('fl-math', fmtL(end).length > 7 && 'fl-math--long')} role="img" aria-label={`fim ${fmtL(end)} menos início ${fmtL(start)}, igual a ${fmtL(liters)} litros`}>
      <span className="fl-math__term">
        <small>Fim</small>
        <b>{fmtL(end)}</b>
      </span>
      <i>−</i>
      <span className="fl-math__term">
        <small>Início</small>
        <b>{fmtL(start)}</b>
      </span>
      <i>=</i>
      <span className="fl-math__term fl-math__term--out">
        <small>Abastecido</small>
        <b>{fmtL(liters)} L</b>
      </span>
    </span>
  );
}

export function litersHint(liters: number | null, typical: number | null): ReactNode {
  if (liters == null || !typical) return null;
  if (liters > typical * 1.3) return <Line tone="warn">Acima do normal deste ônibus (~{fmtL(typical, 0)}{NBSP}L). Confira.</Line>;
  if (liters < typical * 0.3) return <Line tone="warn">Bem abaixo do normal deste ônibus (~{fmtL(typical, 0)}{NBSP}L). Confira.</Line>;
  return <Line tone="ok">normal deste ônibus: ~{fmtL(typical, 0)}{NBSP}L</Line>;
}

// ---------------------------------------------------------------------------
// Conferir e registrar

export function ReviewStep({
  draft,
  link,
  onBack,
  onEdit,
  onConfirm,
}: {
  draft: Draft;
  /** A ligação com o servidor: sem ela, o registro fica guardado e sobe sozinho. */
  link: Link;
  onBack: () => void;
  onEdit: (s: Step) => void;
  onConfirm: () => void;
}) {
  const v = draft.vehicle!;
  const start = draft.pumpStart ?? 0;
  const end = draft.pumpEnd ?? 0;
  const ran = draft.km != null && v.lastKm != null ? draft.km - v.lastKm : null;
  const hint = litersHint(draft.liters, v.typicalLiters);
  const unusual = draft.liters != null && v.typicalLiters ? draft.liters > v.typicalLiters * 1.3 || draft.liters < v.typicalLiters * 0.3 : false;
  return (
    <Screen
      top={<TopBar eyebrow="Pronto para registrar" title="Confira as leituras" onBack={onBack} />}
      footer={<MainAction label="Registrar abastecimento" onClick={onConfirm} note={link === 'online' ? 'Confirma com o seu PIN.' : `${LINK_TEXT[link]}: fica guardado e é enviado sozinho.`} />}
    >
      <Panel className="fl fl--review">
        <StepRail current={3} />
        <Piece row className="fl-sum" onClick={() => onEdit('car')} ariaLabel={`Ônibus ${carLabel(v)}. Trocar`}>
          <Thumb photo={draft.busPhoto} icon={<Bus size={26} />} />
          <span className="fl-sum__main">
            <span className="fl-sum__label">Ônibus</span>
            <CarName v={v} size="lg" />
            {v.model && <Model text={v.model} className="fl-sum__sub" />}
          </span>
          <EditKey mark />
        </Piece>
        <Piece row className="fl-sum" onClick={() => onEdit('odo')} ariaLabel={`Hodômetro ${draft.km != null ? `${fmtKm(draft.km)} km` : 'sem km'}. Trocar`}>
          <Thumb photo={draft.odoPhoto} icon={<Gauge size={26} />} />
          <span className="fl-sum__main">
            <span className="fl-sum__label">Hodômetro</span>
            {draft.km != null ? (
              <span className="fl-sum__value">
                {fmtKm(draft.km)} <small>km</small>
              </span>
            ) : (
              <span className="fl-sum__value fl-sum__value--none">sem km</span>
            )}
            {ran != null && ran >= 0 && <span className="fl-sum__sub">{fmtKm(ran)} km desde {v.lastKmAt ? fmtDay(v.lastKmAt) : 'o último'}</span>}
          </span>
          <EditKey mark />
        </Piece>
        <Piece tight className={cx('fl-pump', unusual && 'fl-pump--warn')}>
          <div className="fl-pump__head">
            <span className="fl-sum__label">Bomba</span>
            {!unusual && hint}
          </div>
          {unusual && hint}
          <div className="fl-pair">
            <button type="button" className="fl-mini" onClick={() => onEdit('pumpStart')} aria-label={`Início ${fmtL(start)} litros. Trocar`}>
              <Thumb photo={draft.pumpStartPhoto} icon={<Fuel size={22} />} small />
              <span className="fl-mini__main">
                <MiniLabel>Início</MiniLabel>
                <b className={fmtL(start).length > 7 ? 'is-long' : undefined}>{fmtL(start)}</b>
              </span>
            </button>
            <button type="button" className="fl-mini" onClick={() => onEdit('pumpEnd')} aria-label={`Fim ${fmtL(end)} litros. Trocar`}>
              <Thumb photo={draft.pumpPhoto} icon={<Fuel size={22} />} small />
              <span className="fl-mini__main">
                <MiniLabel>Fim</MiniLabel>
                <b className={fmtL(end).length > 7 ? 'is-long' : undefined}>{fmtL(end)}</b>
              </span>
            </button>
          </div>
          <div className="fl-total">
            <span>Abastecido</span>
            <Lens size="md" value={fmtL(draft.liters)} unit="L" />
          </div>
        </Piece>
      </Panel>
    </Screen>
  );
}

/**
 * Nome da leitura da bomba na conferência, com o lápis ao lado: a peça inteira é o toque de
 * corrigir, e a miniatura fica livre para servir de prova do número.
 */
function MiniLabel({ children }: { children: ReactNode }) {
  return (
    <span className="fl-mini__label">
      {children}
      <Pencil size={15} aria-hidden />
    </span>
  );
}

/** Sobretítulo dos passos com carro escolhido: o número do carro na frente, em destaque. */
function CarStepLine({ car, step }: { car: string; step: number }) {
  return (
    <>
      Ônibus <b>{car}</b> · passo {step} de 3
    </>
  );
}

function Thumb({ photo, icon, small }: { photo: Photo | null; icon: ReactNode; small?: boolean }) {
  return (
    <span className={cx('fl-thumb', small && 'fl-thumb--sm')} aria-hidden>
      {photo ? <img src={photoSrc(photo)} alt="" /> : icon}
    </span>
  );
}
