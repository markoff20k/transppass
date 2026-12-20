import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { App as CapApp } from '@capacitor/app';
import { Capacitor } from '@capacitor/core';
import { fuelRecordText, fuelShiftCloseText, fuelShiftOpenText } from '@app/shared';
import { loadServer, saveServer } from './lib/api';
import type { Photo } from './lib/camera';
import {
  loadCurrent,
  loadSetup,
  loadShift,
  loadUsers,
  refreshSetup,
  removeUser,
  saveCurrent,
  saveSetup,
  saveShift,
  signWithPin,
  upsertUser,
  type CachedSetup,
  type DeviceUser,
  type LocalShift,
} from './lib/device';
import { uuid } from './lib/pin-crypto';
import { enqueue, onQueue, startSync, type QueueState } from './lib/sync';
import { LoginFlow, WhoScreen } from './screens/auth';
import { CarStep, OdometerStep, PumpStep, ReviewStep, emptyDraft, type Draft } from './screens/fueling';
import { CloseShift, OpenShift, ShiftHome } from './screens/shift';
import { Settings } from './screens/settings';
import { PinSheet, StatusPill, Toast, TopBar, carLabel, fmtL } from './ui';

type View = 'boot' | 'login' | 'who' | 'home' | 'car' | 'odo' | 'pump' | 'review' | 'close' | 'settings';

interface PinRequest {
  title: string;
  detail: string;
  text: string;
  after: (signature: string, user: DeviceUser) => Promise<void>;
}

export function App() {
  const [view, setView] = useState<View>('boot');
  const [users, setUsers] = useState<DeviceUser[]>([]);
  const [current, setCurrent] = useState<DeviceUser | null>(null);
  const [setup, setSetup] = useState<CachedSetup | null>(null);
  const [shift, setShift] = useState<LocalShift | null>(null);
  const [queue, setQueue] = useState<QueueState | null>(null);
  const [draft, setDraft] = useState<Draft>(emptyDraft);
  const [pin, setPin] = useState<PinRequest | null>(null);
  const [pinError, setPinError] = useState<string | null>(null);
  const [pinBusy, setPinBusy] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [lastPump, setLastPump] = useState<string | null>(null);
  const settingsBack = useRef<View>('home');

  const home = useCallback((u: DeviceUser | null, list: DeviceUser[]) => setView(u ? 'home' : list.length ? 'who' : 'login'), []);

  useEffect(() => {
    void (async () => {
      await loadServer();
      const [list, currentId, cached, open] = await Promise.all([loadUsers(), loadCurrent(), loadSetup(), loadShift()]);
      const me = list.find((u) => u.userId === currentId) ?? null;
      setUsers(list);
      setCurrent(me);
      setSetup(cached);
      setShift(open);
      setLastPump(open?.pump ?? null);
      home(me, list);
      await startSync();
      if (me) void refreshSetup(me).then((s) => s && setSetup(s)).catch(() => undefined);
    })();
    return onQueue(setQueue);
  }, [home]);

  // A lista de carros e os encerrantes se renovam sozinhos a cada meia hora, quando há sinal.
  useEffect(() => {
    if (!current) return;
    const t = setInterval(() => void refreshSetup(current).then((s) => s && setSetup(s)).catch(() => undefined), 30 * 60_000);
    return () => clearInterval(t);
  }, [current]);

  // Botão voltar do Android: volta um passo do fluxo; na tela inicial, sai do app.
  const back = useRef<() => void>(() => undefined);
  back.current = () => {
    if (pin) return setPin(null);
    const prev: Partial<Record<View, View>> = { car: 'home', odo: 'car', pump: 'odo', review: 'pump', close: 'home', settings: settingsBack.current };
    const to = prev[view];
    if (to) setView(to);
    else void CapApp.exitApp();
  };
  useEffect(() => {
    const sub = CapApp.addListener('backButton', () => back.current()).catch(() => null);
    return () => void sub.then((s) => s?.remove());
  }, []);

  const askPin = (req: PinRequest) => {
    setPinError(null);
    setPin(req);
  };

  const submitPin = async (value: string) => {
    if (!pin || !current) return;
    setPinBusy(true);
    try {
      const res = await signWithPin(current, value, pin.text);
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
        setToast('5 PINs errados: entre de novo com a senha.');
        setView('login');
        return;
      }
      const user = (await loadUsers()).find((u) => u.userId === current.userId) ?? current;
      setCurrent(user);
      setPinError(`PIN incorreto. ${res.left === 1 ? 'Resta 1 tentativa' : `Restam ${res.left} tentativas`}.`);
    } catch {
      setPinError('Não foi possível guardar o registro. Tente de novo.');
    } finally {
      setPinBusy(false);
    }
  };

  const vehicles = useMemo(() => setup?.data.vehicles ?? [], [setup]);
  const pumps = setup?.data.pumps ?? [{ pump: '1', lastCloseMeter: null, lastClosedAt: null, openShift: null }];
  const q = queue ?? { pending: 0, pendingIds: [], rejected: [], online: true, syncing: false, lastSyncAt: null, lastError: null };
  const queuedIds = useMemo(() => new Set(q.pendingIds), [q.pendingIds]);

  const openSettings = () => {
    settingsBack.current = view === 'settings' ? 'home' : view;
    setView('settings');
  };

  const mainTop = (eyebrow: string) => (
    <TopBar
      eyebrow={eyebrow}
      title={current ? `Olá, ${current.name.split(/\s+/)[0]}` : 'Abastecimento'}
      right={<StatusPill q={q} onClick={openSettings} />}
    />
  );

  // -------------------------------------------------------------------------
  // Ações assinadas com o PIN

  const openShift = (pumpNo: string, meter: number, photo: Photo | null) => {
    const clientId = uuid();
    const openedAt = new Date().toISOString();
    askPin({
      title: 'Abrir o turno',
      detail: `Bomba ${pumpNo} · encerrante ${fmtL(meter)} L`,
      text: fuelShiftOpenText({ clientId, pump: pumpNo, openedAt, openMeter: meter }),
      after: async (signature, user) => {
        await enqueue({
          id: clientId,
          kind: 'open',
          path: '/fuel/sync/shifts',
          shift: clientId,
          label: `Abertura da bomba ${pumpNo}`,
          body: { clientId, keyId: user.keyId, signature, pump: pumpNo, openedAt, openMeter: meter, ...(photo ? { openPhoto: photo.base64 } : {}) },
        });
        const s: LocalShift = { clientId, pump: pumpNo, openedAt, openMeter: meter, openedBy: user.name, records: [] };
        await saveShift(s);
        setShift(s);
        setLastPump(pumpNo);
        setToast('Turno aberto');
      },
    });
  };

  const register = () => {
    if (!shift || !draft.vehicle || draft.liters == null) return;
    const d = draft;
    const v = d.vehicle!;
    const clientId = uuid();
    const recordedAt = new Date().toISOString();
    const base = { clientId, shiftClientId: shift.clientId, vehicleId: v.id, recordedAt, odometerKm: d.km, liters: d.liters! };
    askPin({
      title: 'Registrar abastecimento',
      detail: `${fmtL(d.liters)} L no carro ${carLabel(v)}`,
      text: fuelRecordText(base),
      after: async (signature, user) => {
        await enqueue({
          id: clientId,
          kind: 'record',
          path: '/fuel/sync/records',
          shift: shift.clientId,
          label: `Carro ${carLabel(v)} · ${fmtL(d.liters)} L`,
          body: {
            ...base,
            keyId: user.keyId,
            signature,
            ocr: { vehicle: d.ocrVehicle, odometer: d.ocrOdometer, liters: d.ocrLiters },
            photos: {
              ...(d.busPhoto ? { bus: d.busPhoto.base64 } : {}),
              ...(d.odoPhoto ? { odometer: d.odoPhoto.base64 } : {}),
              ...(d.pumpPhoto ? { pump: d.pumpPhoto.base64 } : {}),
            },
          },
        });
        const s: LocalShift = {
          ...shift,
          records: [...shift.records, { clientId, vehicleId: v.id, vehicleLabel: carLabel(v), vehicleCode: v.code, liters: d.liters!, odometerKm: d.km, at: recordedAt, by: user.name.split(/\s+/)[0]! }],
        };
        await saveShift(s);
        setShift(s);
        // O km e a data deste abastecimento valem como "último" para o próximo do mesmo carro.
        if (setup && d.km != null) {
          const next: CachedSetup = {
            ...setup,
            data: { ...setup.data, vehicles: setup.data.vehicles.map((x) => (x.id === v.id ? { ...x, lastKm: d.km, lastKmAt: recordedAt } : x)) },
          };
          setSetup(next);
          await saveSetup(next);
        }
        setDraft(emptyDraft());
        setView('home');
        setToast(`Registrado: carro ${carLabel(v)} · ${fmtL(d.liters)} L`);
      },
    });
  };

  const closeShift = (meter: number, photo: Photo | null) => {
    if (!shift) return;
    const closedAt = new Date().toISOString();
    askPin({
      title: 'Fechar o turno',
      detail: `Bomba ${shift.pump} · encerrante ${fmtL(meter)} L`,
      text: fuelShiftCloseText({ clientId: shift.clientId, closedAt, closeMeter: meter }),
      after: async (signature, user) => {
        await enqueue({
          id: `${shift.clientId}-close`,
          kind: 'close',
          path: '/fuel/sync/shifts/close',
          shift: shift.clientId,
          label: `Fechamento da bomba ${shift.pump}`,
          body: { clientId: shift.clientId, keyId: user.keyId, signature, closedAt, closeMeter: meter, ...(photo ? { closePhoto: photo.base64 } : {}) },
        });
        if (setup) {
          const next: CachedSetup = {
            ...setup,
            data: {
              ...setup.data,
              pumps: setup.data.pumps.map((p) => (p.pump === shift.pump ? { ...p, lastCloseMeter: meter, lastClosedAt: closedAt, openShift: null } : p)),
            },
          };
          setSetup(next);
          await saveSetup(next);
        }
        await saveShift(null);
        setShift(null);
        setView('home');
        setToast('Turno fechado');
      },
    });
  };

  // -------------------------------------------------------------------------

  let screen: React.ReactNode = null;
  if (view === 'boot') screen = <div className="boot" />;
  else if (view === 'login')
    screen = (
      <LoginFlow
        hasUsers={users.length > 0}
        onCancel={() => home(current, users)}
        onSettings={openSettings}
        onReady={async (u) => {
          const list = await upsertUser(u);
          await saveCurrent(u.userId);
          setUsers(list);
          setCurrent(u);
          setView('home');
          setToast(`Pronto, ${u.name.split(/\s+/)[0]}`);
          const s = await refreshSetup(u).catch(() => null);
          if (s) setSetup(s);
        }}
      />
    );
  else if (view === 'who' || (view === 'home' && !current))
    screen = (
      <WhoScreen
        users={users}
        onPick={async (u) => {
          await saveCurrent(u.userId);
          setCurrent(u);
          setView('home');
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
        canEditServer={Capacitor.isNativePlatform() && q.pending === 0 && !shift}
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
          setToast('Endereço salvo');
        }}
      />
    );
  else if (!shift)
    screen = (
      <OpenShift
        key={setup?.at ?? 'x'}
        top={mainTop('Abastecimento')}
        pumps={pumps}
        defaultPump={lastPump}
        onOpen={openShift}
      />
    );
  else if (view === 'car')
    screen = (
      <CarStep
        draft={draft}
        vehicles={vehicles}
        onBack={() => setView('home')}
        onNext={(d) => {
          setDraft((x) => ({ ...x, ...d, ...(d.vehicle?.id !== x.vehicle?.id ? { km: null, odoPhoto: null, ocrOdometer: null, liters: null, pumpPhoto: null, ocrLiters: null } : {}) }));
          setView(draft.liters != null && d.vehicle?.id === draft.vehicle?.id ? 'review' : 'odo');
        }}
      />
    );
  else if (view === 'odo')
    screen = (
      <OdometerStep
        draft={draft}
        onBack={() => setView('car')}
        onNext={(d) => {
          setDraft((x) => ({ ...x, ...d }));
          setView(draft.liters != null ? 'review' : 'pump');
        }}
      />
    );
  else if (view === 'pump')
    screen = (
      <PumpStep
        draft={draft}
        pump={shift.pump}
        onBack={() => setView('odo')}
        onNext={(d) => {
          setDraft((x) => ({ ...x, ...d }));
          setView('review');
        }}
      />
    );
  else if (view === 'review')
    screen = (
      <ReviewStep
        draft={draft}
        online={q.online}
        onBack={() => setView('pump')}
        onEdit={(s) => setView(s === 0 ? 'car' : s === 1 ? 'odo' : 'pump')}
        onConfirm={register}
      />
    );
  else if (view === 'close')
    screen = <CloseShift top={<TopBar eyebrow={`Bomba ${shift.pump}`} title="Fechar o turno" onBack={() => setView('home')} />} shift={shift} queue={q} onClose={closeShift} />;
  else
    screen = (
      <ShiftHome
        top={mainTop(`Abastecimento · Bomba ${shift.pump}`)}
        shift={shift}
        queuedIds={queuedIds}
        onFuel={() => {
          setDraft(emptyDraft());
          setView('car');
        }}
        onClose={() => setView('close')}
        onSwitch={() => setView('who')}
      />
    );

  return (
    <>
      {screen}
      {pin && (
        <PinSheet
          title={pin.title}
          detail={`${pin.detail} · ${current?.name ?? ''}`}
          error={pinError}
          busy={pinBusy}
          onSubmit={(v) => void submitPin(v)}
          onCancel={() => setPin(null)}
        />
      )}
      <Toast text={toast} onDone={() => setToast(null)} />
    </>
  );
}
