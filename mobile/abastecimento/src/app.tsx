import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { App as CapApp } from '@capacitor/app';
import { Capacitor } from '@capacitor/core';
import { loadServer, saveServer } from './lib/api';
import {
  loadCurrent,
  loadSetup,
  loadUsers,
  refreshSetup,
  removeUser,
  saveCurrent,
  saveSetup,
  signWithPin,
  upsertUser,
  type CachedSetup,
  type DeviceUser,
} from './lib/device';
import { uuid } from './lib/pin-crypto';
import { recordBody, recordText, type RecordBase } from './lib/record';
import { draftStore } from './lib/storage';
import { enqueue, onQueue, startSync, type QueueState } from './lib/sync';
import { DRAFT_MAX_AGE_MS, addRecord, forgetLegacyShift, markRefused, recordsOfDay, resumableDraft, type DayRecord, type SavedDraft } from './lib/today';
import { LoginFlow, WhoScreen } from './screens/auth';
import { CarStep, OdometerStep, PumpEndStep, PumpStartStep, ReviewStep, draftLiters, draftView, emptyDraft, type Draft } from './screens/fueling';
import { Diagnostics } from './screens/diagnostics';
import { HomeScreen } from './screens/home';
import { Settings } from './screens/settings';
import { Boot, bootSeen } from './boot';
import { showAppBars } from './lib/theme';
import { Flash, FlashContext, PIN_WRONG, PinSheet, StatusPill, TopBar, carLabel, fmtL, type FlashMessage, type FlashTone } from './ui';

type View = 'boot' | 'login' | 'who' | 'home' | 'car' | 'odo' | 'pumpStart' | 'pumpEnd' | 'review' | 'settings';

/**
 * O abastecimento em andamento fica guardado no celular (lib/today.ts): entre a foto do
 * início e a do fim o carro fica alguns minutos na bomba, e o Android pode fechar o
 * aplicativo nesse meio. Vale por até 2 horas.
 */

interface PinRequest {
  title: string;
  detail: string;
  /** O texto que o PIN assina, montado na hora da assinatura (a hora do registro é a da confirmação). */
  text: () => string;
  after: (signature: string, user: DeviceUser) => Promise<void>;
}

export function App() {
  const [view, setView] = useState<View>('boot');
  const [users, setUsers] = useState<DeviceUser[]>([]);
  const [current, setCurrent] = useState<DeviceUser | null>(null);
  const [setup, setSetup] = useState<CachedSetup | null>(null);
  /** Abastecimentos guardados neste celular; a tela mostra só os de hoje (`today`). */
  const [records, setRecords] = useState<DayRecord[]>([]);
  /** Relógio da tela: vira o dia, a lista de hoje zera sem precisar reabrir o aplicativo. */
  const [now, setNow] = useState(() => Date.now());
  const [queue, setQueue] = useState<QueueState | null>(null);
  const [draft, setDraft] = useState<Draft>(emptyDraft);
  const [pin, setPin] = useState<PinRequest | null>(null);
  const [pinError, setPinError] = useState<string | null>(null);
  /** Linha abaixo do erro do PIN: quantas tentativas restam (a frase do erro não muda). */
  const [pinNote, setPinNote] = useState<string | null>(null);
  /** Tentativas que falharam na folha aberta: a cada uma o mostrador do PIN esvazia. */
  const [pinAttempt, setPinAttempt] = useState(0);
  const [pinBusy, setPinBusy] = useState(false);
  const [flash, setFlash] = useState<FlashMessage | null>(null);
  const notify = useCallback((title: string, detail?: string, tone: FlashTone = 'ok') => setFlash({ title, detail, tone }), []);
  const clearFlash = useCallback(() => setFlash(null), []);
  // A abertura fica por cima da primeira tela e some em 220 ms: sem corte seco.
  const [boot, setBoot] = useState<'on' | 'leaving' | 'off'>('on');
  /** Quando o carro em andamento foi mexido pela última vez. */
  const draftAt = useRef(0);
  const settingsBack = useRef<View>('home');
  /** Ajustes aberto pelo selo sem estar "Online": a tela já abre na Conexão. */
  const [settingsFocus, setSettingsFocus] = useState<'connection' | null>(null);
  /**
   * Diagnóstico de conexão: fica por cima da tela em que a pessoa estava (entrar, Ajustes), sem
   * login e sem desmontar nada. Voltar devolve a pessoa de onde veio, com o que já tinha digitado.
   */
  const [diagnosing, setDiagnosing] = useState(false);

  const home = useCallback((u: DeviceUser | null, list: DeviceUser[]) => setView(u ? 'home' : list.length ? 'who' : 'login'), []);

  useEffect(() => {
    void (async () => {
      await loadServer();
      // Celular que tinha o aplicativo 1.1.0: o que ele guardou do turno da bomba é esquecido aqui.
      const [list, currentId, cached, day, saved] = await Promise.all([loadUsers(), loadCurrent(), loadSetup(), forgetLegacyShift(), draftStore.load<SavedDraft<Draft>>()]);
      const me = list.find((u) => u.userId === currentId) ?? null;
      // A leitura do armazenamento é rápida: a abertura fica ao menos 900 ms para não piscar.
      await bootSeen();
      setUsers(list);
      setCurrent(me);
      setSetup(cached);
      setRecords(day);
      setNow(Date.now());
      // O aplicativo fechou com um carro em andamento: o que estava guardado volta para a tela.
      const fresh = resumableDraft(saved);
      const resumed: Draft | null = fresh ? { ...emptyDraft(), ...fresh } : null;
      if (resumed) {
        draftAt.current = saved!.at!;
        resumed.liters = draftLiters(resumed.pumpStart, resumed.pumpEnd);
        setDraft(resumed);
      }
      // Só volta sozinho para o passo quando a leitura do início já foi feita (o carro está na
      // bomba). Antes disso, abre na tela inicial, que oferece "Continuar o carro". Sem pessoa
      // escolhida, a retomada espera a escolha em "Quem vai abastecer?".
      if (me && resumed && resumed.pumpStart != null) {
        setView(draftView(resumed));
        notify(`Continuando o ônibus ${carLabel(resumed.vehicle!)}`, undefined, 'info');
      } else home(me, list);
      await startSync();
      if (me) void refreshSetup(me).then((s) => s && setSetup(s)).catch(() => undefined);
    })();
    return onQueue(setQueue);
  }, [home, notify]);

  // Saída da abertura em dois tempos, cada um no seu efeito: a troca de tela no meio da saída
  // não cancela a retirada da camada.
  useEffect(() => {
    if (view !== 'boot') setBoot((b) => (b === 'on' ? 'leaving' : b));
  }, [view]);
  useEffect(() => {
    if (boot !== 'leaving') return;
    // As barras do Android passam da abertura para as das telas (no claro: barra de status grafite).
    showAppBars();
    const t = setTimeout(() => setBoot('off'), 260);
    return () => clearTimeout(t);
  }, [boot]);

  // A faixa de aviso é da tela em que apareceu: mudou de tela, ela sai (o erro fica até o fim).
  const flashOn = useRef<{ message: FlashMessage; view: View } | null>(null);
  useEffect(() => {
    if (!flash) return void (flashOn.current = null);
    if (flashOn.current?.message !== flash) flashOn.current = { message: flash, view };
    else if (flashOn.current.view !== view && flash.tone !== 'error') setFlash(null);
  }, [flash, view]);

  // A lista de carros se renova sozinha a cada meia hora, quando há sinal.
  useEffect(() => {
    if (!current) return;
    const t = setInterval(() => void refreshSetup(current).then((s) => s && setSetup(s)).catch(() => undefined), 30 * 60_000);
    return () => clearInterval(t);
  }, [current]);

  // Relógio da tela. Na tela inicial, o carro em andamento há mais de 2 horas deixa de ser
  // oferecido: ele já saiu da bomba. No meio de um passo, nada some debaixo do dedo.
  useEffect(() => {
    const tick = () => setNow(Date.now());
    const t = setInterval(tick, 30_000);
    document.addEventListener('visibilitychange', tick);
    return () => {
      clearInterval(t);
      document.removeEventListener('visibilitychange', tick);
    };
  }, []);
  useEffect(() => {
    if (view !== 'home' || !draft.vehicle || !draftAt.current) return;
    if (Math.abs(now - draftAt.current) < DRAFT_MAX_AGE_MS) return;
    setDraft(emptyDraft());
    draftAt.current = 0;
    void draftStore.clear();
  }, [now, view, draft.vehicle]);

  // Registro que o servidor recusou: a marca fica gravada na lista do dia, para a linha continuar
  // "recusado" (e fora da soma) depois que o envio sai da fila em "Tirar da lista".
  const rejected = queue?.rejected;
  useEffect(() => {
    if (!rejected?.length) return;
    const ids = new Set(rejected.map((r) => r.id));
    if (!records.some((r) => ids.has(r.clientId) && r.status !== 'recusado')) return;
    void markRefused([...ids]).then(setRecords).catch(() => undefined);
  }, [rejected, records]);

  // Botão voltar do Android: fecha a folha do PIN, volta um passo do fluxo ou da entrada;
  // na tela inicial, fecha a confirmação de descarte se estiver aberta e, senão, sai do app.
  const loginBack = useRef<(() => boolean) | null>(null);
  const homeBack = useRef<(() => boolean) | null>(null);
  const back = useRef<() => void>(() => undefined);
  back.current = () => {
    if (pin) {
      // Com a assinatura em andamento, o registro está sendo guardado: a folha não fecha no meio.
      if (!pinBusy) setPin(null);
      return;
    }
    // O diagnóstico está por cima: voltar fecha só ele.
    if (diagnosing) return setDiagnosing(false);
    if (view === 'boot') return;
    if (view === 'login') {
      // Dentro da entrada (criar a senha, PIN): volta para o e-mail e a senha.
      if (loginBack.current?.()) return;
      if (users.length) return home(current, users);
      return void CapApp.exitApp();
    }
    // "Trocar pessoa" com alguém já escolhido: volta para a tela inicial dela.
    if (view === 'who' && current) return setView('home');
    const prev: Partial<Record<View, View>> = {
      car: 'home',
      odo: 'car',
      pumpStart: 'odo',
      pumpEnd: 'pumpStart',
      review: 'pumpEnd',
      settings: settingsBack.current,
    };
    const to = prev[view];
    if (to) setView(to);
    else if (!homeBack.current?.()) void CapApp.exitApp();
  };
  useEffect(() => {
    const sub = CapApp.addListener('backButton', () => back.current()).catch(() => null);
    return () => void sub.then((s) => s?.remove());
  }, []);

  const askPin = (req: PinRequest) => {
    setPinError(null);
    setPinNote(null);
    setPinAttempt(0);
    setPin(req);
  };

  const submitPin = async (value: string) => {
    if (!pin || !current) return;
    setPinBusy(true);
    // A mensagem da tentativa anterior sai: se o erro se repetir igual, ele aparece de novo.
    setPinError(null);
    setPinNote(null);
    try {
      const res = await signWithPin(current, value, pin.text());
      if (res.ok) {
        await pin.after(res.signature, current);
        setPin(null);
        return;
      }
      if (res.removed) {
        const list = await loadUsers();
        setUsers(list);
        setCurrent(null);
        setPin(null);
        notify('PIN incorreto 5 vezes', `${current.name.split(/\s+/)[0]} saiu deste celular. Para continuar, entre com o e-mail e a senha.`, 'error');
        setView('login');
        return;
      }
      const user = (await loadUsers()).find((u) => u.userId === current.userId) ?? current;
      setCurrent(user);
      setPinError(PIN_WRONG);
      setPinNote(res.left === 1 ? 'Resta 1 tentativa.' : `Restam ${res.left} tentativas.`);
      setPinAttempt((n) => n + 1);
    } catch {
      setPinError('Não foi possível guardar o registro. Tente novamente.');
      setPinAttempt((n) => n + 1);
    } finally {
      setPinBusy(false);
    }
  };

  const vehicles = useMemo(() => setup?.data.vehicles ?? [], [setup]);
  const q: QueueState = queue ?? { pending: 0, pendingIds: [], rejected: [], link: 'online', online: true, checked: false, syncing: false, lastSyncAt: null, lastError: null, stuck: null };
  const queuedIds = useMemo(() => new Set(q.pendingIds), [q.pendingIds]);
  const today = useMemo(() => recordsOfDay(records, now), [records, now]);

  const openSettings = (focus: 'connection' | null = null) => {
    settingsBack.current = view === 'settings' ? 'home' : view;
    setSettingsFocus(focus);
    setView('settings');
  };
  /** O toque no selo do cabeçalho. Sem estar "Online", os Ajustes abrem na Conexão: o diagnóstico fica a um toque. */
  const fromPill = () => openSettings(q.link !== 'online' || q.stuck ? 'connection' : null);
  const diagnose = () => setDiagnosing(true);

  const mainTop = (
    <TopBar
      eyebrow="Abastecimento"
      title={current ? `Olá, ${current.name.split(/\s+/)[0]}` : 'Abastecimento'}
      right={<StatusPill q={q} onClick={fromPill} />}
    />
  );

  // -------------------------------------------------------------------------
  // Ações assinadas com o PIN

  /** Guarda o abastecimento em andamento na tela e no celular. */
  const keepDraft = (next: Draft) => {
    setDraft(next);
    draftAt.current = Date.now();
    void draftStore.save({ at: draftAt.current, draft: next } satisfies SavedDraft<Draft>);
  };

  const dropDraft = () => {
    setDraft(emptyDraft());
    draftAt.current = 0;
    void draftStore.clear();
  };

  const register = () => {
    if (!draft.vehicle || draft.liters == null || draft.pumpStart == null || draft.pumpEnd == null) return;
    const d = draft;
    const v = d.vehicle!;
    const pumpStart = d.pumpStart!;
    const pumpEnd = d.pumpEnd!;
    const clientId = uuid();
    // Cada abastecimento vale sozinho: vai sem turno, e o texto assinado leva essa posição vazia.
    // A hora do registro é a da confirmação com o PIN, não a de quando a folha abriu: quem confirma
    // depois da meia-noite registra no dia em que confirmou, e a linha entra na lista desse dia.
    let base: RecordBase = { clientId, vehicleId: v.id, recordedAt: new Date().toISOString(), odometerKm: d.km, liters: d.liters!, pumpStart, pumpEnd };
    askPin({
      title: 'Registrar abastecimento',
      detail: `${fmtL(d.liters)} L no ônibus ${carLabel(v)}`,
      text: () => {
        base = { ...base, recordedAt: new Date().toISOString() };
        return recordText(base);
      },
      after: async (signature, user) => {
        const recordedAt = base.recordedAt;
        await enqueue({
          id: clientId,
          kind: 'record',
          path: '/fuel/sync/records',
          label: `Ônibus ${carLabel(v)} · ${fmtL(d.liters)} L`,
          body: {
            ...recordBody(
              base,
              { keyId: user.keyId, signature },
              {
                ocr: { vehicle: d.ocrVehicle, odometer: d.ocrOdometer, liters: d.ocrLiters, pumpStart: d.ocrPumpStart },
                photos: { bus: d.busPhoto, odometer: d.odoPhoto, pumpStart: d.pumpStartPhoto, pump: d.pumpPhoto },
              },
            ),
          },
        });
        setRecords(
          await addRecord({ clientId, vehicleId: v.id, vehicleLabel: carLabel(v), vehicleCode: v.code, liters: d.liters!, pumpEnd, odometerKm: d.km, at: recordedAt, by: user.name.split(/\s+/)[0]! }),
        );
        setNow(Date.now());
        // O km e a data deste abastecimento valem como "último" para o próximo do mesmo carro.
        if (setup && d.km != null) {
          const next: CachedSetup = {
            ...setup,
            data: { ...setup.data, vehicles: setup.data.vehicles.map((x) => (x.id === v.id ? { ...x, lastKm: d.km, lastKmAt: recordedAt } : x)) },
          };
          setSetup(next);
          await saveSetup(next);
        }
        dropDraft();
        setView('home');
        notify('Registrado', `Ônibus ${carLabel(v)} · ${fmtL(d.liters)} L`);
      },
    });
  };

  // -------------------------------------------------------------------------

  let screen: React.ReactNode = null;
  if (view === 'boot') screen = null;
  else if (view === 'login')
    screen = (
      <LoginFlow
        hasUsers={users.length > 0}
        onCancel={() => home(current, users)}
        onSettings={() => openSettings()}
        onDiagnose={diagnose}
        backRef={loginBack}
        onReady={async (u) => {
          const list = await upsertUser(u);
          await saveCurrent(u.userId);
          setUsers(list);
          setCurrent(u);
          setView('home');
          notify(`Pronto, ${u.name.split(/\s+/)[0]}`, 'O seu PIN confirma cada registro.');
          const s = await refreshSetup(u).catch(() => null);
          if (s) setSetup(s);
        }}
      />
    );
  else if (view === 'who' || (view === 'home' && !current))
    screen = (
      <WhoScreen
        users={users}
        right={<StatusPill q={q} onClick={fromPill} />}
        // "Trocar pessoa" com alguém já escolhido: dá para desistir e voltar à tela inicial dela.
        onBack={current && view === 'who' ? () => setView('home') : undefined}
        onPick={async (u) => {
          await saveCurrent(u.userId);
          setCurrent(u);
          // Havia um carro na bomba quando o aplicativo fechou: a pessoa escolhida continua dele.
          if (!current && draft.vehicle && draft.pumpStart != null) {
            setView(draftView(draft));
            notify(`Continuando o ônibus ${carLabel(draft.vehicle)}`, undefined, 'info');
          } else setView('home');
        }}
        onNew={() => setView('login')}
      />
    );
  else if (view === 'settings')
    screen = (
      <Settings
        queue={q}
        setup={setup}
        users={users}
        canEditServer={Capacitor.isNativePlatform() && q.pending === 0}
        focus={settingsFocus}
        onDiagnose={diagnose}
        onBack={() => setView(settingsBack.current === 'settings' ? 'home' : settingsBack.current)}
        onRefreshSetup={async () => {
          const s = await refreshSetup(current ?? users[0] ?? null);
          if (!s) throw new Error('sem sessão');
          setSetup(s);
        }}
        onRemoveUser={async (u) => {
          const list = await removeUser(u.userId);
          setUsers(list);
          if (current?.userId === u.userId) setCurrent(null);
        }}
        onSaveServer={async (url) => {
          await saveServer(url);
          notify('Endereço salvo');
        }}
      />
    );
  else if (view === 'car')
    screen = (
      <CarStep
        draft={draft}
        vehicles={vehicles}
        onBack={() => setView('home')}
        onNext={(d) => {
          // Trocou o carro: o hodômetro é de outro painel. As leituras da bomba continuam
          // valendo (o diesel já saiu, e o visor do início não tem como ser fotografado de novo).
          const changed = d.vehicle?.id !== draft.vehicle?.id;
          const next: Draft = { ...draft, ...d, ...(changed ? { km: null, noKm: false, odoPhoto: null, ocrOdometer: null } : {}) };
          keepDraft(next);
          setView(!changed && next.liters != null ? 'review' : 'odo');
        }}
      />
    );
  else if (view === 'odo')
    screen = (
      <OdometerStep
        draft={draft}
        onBack={() => setView('car')}
        onNext={(d) => {
          const next: Draft = { ...draft, ...d };
          keepDraft(next);
          setView(next.liters != null ? 'review' : 'pumpStart');
        }}
      />
    );
  else if (view === 'pumpStart')
    screen = (
      <PumpStartStep
        draft={draft}
        // Pista para a leitura da foto: o fim do último abastecimento de hoje neste celular.
        lastEnd={today[today.length - 1]?.pumpEnd ?? null}
        onBack={() => setView('odo')}
        onNext={(d) => {
          // Corrigir o início refaz a conta; se ela deixa de fechar, a tela do fim mostra o porquê.
          const next: Draft = { ...draft, ...d };
          next.liters = draftLiters(next.pumpStart, next.pumpEnd);
          keepDraft(next);
          setView(next.liters != null ? 'review' : 'pumpEnd');
        }}
      />
    );
  else if (view === 'pumpEnd')
    screen = (
      <PumpEndStep
        draft={draft}
        onBack={() => setView('pumpStart')}
        onNext={(d) => {
          keepDraft({ ...draft, ...d });
          setView('review');
        }}
      />
    );
  else if (view === 'review')
    screen = (
      <ReviewStep
        draft={draft}
        link={q.link}
        onBack={() => setView('pumpEnd')}
        onEdit={setView}
        onConfirm={register}
      />
    );
  else
    screen = (
      <HomeScreen
        top={mainTop}
        records={today}
        queuedIds={queuedIds}
        queue={q}
        // Registro recusado ou envio parado: a fila fica no topo dos Ajustes. Sem sinal: a Conexão.
        onQueue={() => openSettings(q.rejected.length === 0 && q.link !== 'online' ? 'connection' : null)}
        // Carro em andamento (o aplicativo fechou ou a pessoa voltou até aqui): a tela oferece
        // continuar dele, e só descarta as leituras com a confirmação de quem está abastecendo.
        resume={draft.vehicle ? { car: carLabel(draft.vehicle), pumpStart: draft.pumpStart, next: draftView(draft), onContinue: () => setView(draftView(draft)) } : null}
        onFuel={() => {
          dropDraft();
          setView('car');
        }}
        onSwitch={() => setView('who')}
        backRef={homeBack}
      />
    );

  return (
    <>
      {/* Com a folha do PIN aberta, a tela de trás fica inerte: nem o toque nem o leitor de tela chegam nela. */}
      <div className="stage" inert={pin || diagnosing ? true : undefined}>
        <FlashContext.Provider value={<Flash message={flash} onDone={clearFlash} />}>{screen}</FlashContext.Provider>
      </div>
      {diagnosing && (
        <div className="stage stage--over">
          <Diagnostics onClose={() => setDiagnosing(false)} />
        </div>
      )}
      {pin && (
        <PinSheet
          title={pin.title}
          detail={`${pin.detail} · ${current?.name ?? ''}`}
          error={pinError}
          errorNote={pinNote}
          attempt={pinAttempt}
          busy={pinBusy}
          onSubmit={(v) => void submitPin(v)}
          onCancel={() => setPin(null)}
        />
      )}
      {boot !== 'off' && <Boot leaving={boot === 'leaving'} />}
    </>
  );
}
