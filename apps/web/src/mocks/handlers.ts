import { http, HttpResponse } from 'msw';
import {
  AVAILABLE_STATUSES,
  classifyOdometerDelta,
  KM_DEGRADATION_DAYS,
  KmSource,
  OdometerStatus,
  VehicleStatus,
  createVehicleSchema,
  loginSchema,
  odometerBatchSchema,
  type ApiErrorBody,
  type FleetPanelRow,
  type FleetPanelSummary,
  type OdometerBatchResultItem,
  type ReasonCodeList,
  type Vehicle,
} from '@app/shared';
import { avgDailyKm, baseMockUser, catalogItems, newId, reasonCodes, users, vehicles, type MockUser } from './fixtures';
import { dashboardHandlers } from './dashboard.mock';
import { r1Handlers } from './r1.mock';
import { r2Handlers } from './r2.mock';
import { consumptionHandlers } from './consumption.mock';
import { iaHandlers } from './ia.mock';
import { replenishmentHandlers } from './replenishment.mock';

/**
 * Handlers do modo mock.
 *
 * Reimplementam apenas o transporte: a validação de entrada usa os mesmos
 * schemas Zod de @app/shared que a API usa, e a classificação de delta de km
 * chama a mesma `classifyOdometerDelta`. O que se exercita aqui é o front e o
 * contrato compartilhado — a lógica de persistência da API não é coberta.
 */

const DAY_MS = 86_400_000;

/** Token opaco de brincadeira: no mock não há assinatura para verificar. */
const tokenFor = (userId: string) => `mock.${userId}`;
const userIdFromToken = (token: string | null) =>
  token?.startsWith('Bearer mock.') ? token.slice('Bearer mock.'.length) : null;

function apiError(status: number, code: string, message: string, path: string, fields?: Record<string, string[]>) {
  const body: ApiErrorBody = {
    statusCode: status,
    code,
    message,
    ...(fields ? { fields } : {}),
    timestamp: new Date().toISOString(),
    path,
  };
  return HttpResponse.json(body, { status });
}

function requireAuth(request: Request, path: string) {
  const userId = userIdFromToken(request.headers.get('Authorization'));
  const user = users.find((u) => u.id === userId);
  if (!user) return { error: apiError(401, 'UNAUTHORIZED', 'Sessão inválida', path) } as const;
  return { user } as const;
}

/** Latência artificial para o front exercitar os estados de carregamento. */
const delay = () => new Promise((r) => setTimeout(r, 120 + Math.random() * 180));

export const handlers = [
  ...dashboardHandlers,
  // Antes das rotas de materiais do r1: a agenda de reposição e as compras têm caminho próprio.
  ...replenishmentHandlers,
  ...r1Handlers,
  ...r2Handlers,
  ...consumptionHandlers,
  ...iaHandlers,
  // --- Autenticação --------------------------------------------------------

  http.post('*/api/auth/login', async ({ request }) => {
    await delay();
    const parsed = loginSchema.safeParse(await request.json());
    if (!parsed.success) {
      return apiError(422, 'VALIDATION_ERROR', 'Dados inválidos', '/api/auth/login', parsed.error.flatten().fieldErrors as Record<string, string[]>);
    }

    const user = users.find((u) => u.email === parsed.data.email);
    if (!user || user.password !== parsed.data.password) {
      return apiError(401, 'UNAUTHORIZED', 'E-mail ou senha inválidos', '/api/auth/login');
    }

    const { password: _password, ...publicUser } = user;
    return HttpResponse.json({
      user: publicUser,
      tokens: { accessToken: tokenFor(user.id), refreshToken: `refresh.${user.id}`, expiresIn: 900 },
    });
  }),

  http.get('*/api/auth/me', async ({ request }) => {
    await delay();
    const auth = requireAuth(request, '/api/auth/me');
    if ('error' in auth) return auth.error;
    const { password: _password, ...publicUser } = auth.user;
    return HttpResponse.json(publicUser);
  }),

  // --- Administração de usuários (RF-36) ----------------------------------
  http.get('*/api/users', async ({ request }) => {
    await delay();
    const auth = requireAuth(request, '/api/users');
    if ('error' in auth) return auth.error;
    const rows = users.map(({ password: _p, ...u }) => u);
    return HttpResponse.json({ data: rows, meta: { page: 1, perPage: 100, total: rows.length, totalPages: 1 } });
  }),

  http.post('*/api/users', async ({ request }) => {
    await delay();
    const auth = requireAuth(request, '/api/users');
    if ('error' in auth) return auth.error;
    const body = (await request.json()) as { name: string; email: string; password: string; role: MockUser['role']; registration?: string };
    if (users.some((u) => u.email === body.email)) return apiError(409, 'CONFLICT', 'Já existe um usuário com este e-mail', '/api/users');
    const created: MockUser = { ...baseMockUser, id: newId(), name: body.name, email: body.email, role: body.role, registration: body.registration ?? null, password: body.password };
    users.push(created);
    const { password: _p, ...publicUser } = created;
    return HttpResponse.json(publicUser, { status: 201 });
  }),

  http.patch('*/api/users/:id', async ({ request, params }) => {
    await delay();
    const auth = requireAuth(request, '/api/users/:id');
    if ('error' in auth) return auth.error;
    const target = users.find((u) => u.id === params.id);
    if (!target) return apiError(404, 'NOT_FOUND', 'Usuário não encontrado', '/api/users/:id');
    const body = (await request.json()) as Partial<MockUser>;
    Object.assign(target, { name: body.name ?? target.name, role: body.role ?? target.role, registration: body.registration ?? target.registration, isActive: body.isActive ?? target.isActive, password: body.password ?? target.password });
    const { password: _p, ...publicUser } = target;
    return HttpResponse.json(publicUser);
  }),

  // --- Perfil da própria pessoa ------------------------------------------
  http.patch('*/api/users/me', async ({ request }) => {
    await delay();
    const auth = requireAuth(request, '/api/users/me');
    if ('error' in auth) return auth.error;
    const body = (await request.json()) as { name?: string; phone?: string | null; avatarUrl?: string | null };
    if (body.name) auth.user.name = body.name;
    auth.user.phone = body.phone ?? null;
    if (body.avatarUrl !== undefined) auth.user.avatarUrl = body.avatarUrl;
    const { password: _password, ...publicUser } = auth.user;
    return HttpResponse.json(publicUser);
  }),

  http.patch('*/api/users/me/preferences', async ({ request }) => {
    await delay();
    const auth = requireAuth(request, '/api/users/me/preferences');
    if ('error' in auth) return auth.error;
    const body = (await request.json()) as Partial<typeof auth.user.preferences>;
    auth.user.preferences = { ...auth.user.preferences, ...body };
    const { password: _password, ...publicUser } = auth.user;
    return HttpResponse.json(publicUser);
  }),

  http.post('*/api/users/me/password', async ({ request }) => {
    await delay();
    const auth = requireAuth(request, '/api/users/me/password');
    if ('error' in auth) return auth.error;
    const body = (await request.json()) as { currentPassword: string; newPassword: string };
    if (body.currentPassword !== auth.user.password) {
      return apiError(400, 'BAD_REQUEST', 'Senha atual incorreta', '/api/users/me/password');
    }
    auth.user.password = body.newPassword;
    return new HttpResponse(null, { status: 204 });
  }),

  http.post('*/api/auth/forgot-password', async () => {
    await delay();
    return new HttpResponse(null, { status: 202 });
  }),
  http.post('*/api/auth/reset-password', async ({ request }) => {
    await delay();
    const body = (await request.json()) as { token: string; newPassword: string };
    if (body.token !== 'mock-reset-token-2026-valid') return apiError(400, 'BAD_REQUEST', 'Este link é inválido ou já expirou. Peça um novo.', '/api/auth/reset-password');
    const admin = users[0]!;
    admin.password = body.newPassword;
    return new HttpResponse(null, { status: 204 });
  }),
  http.post('*/api/users/:id/reset-link', async ({ request }) => {
    await delay();
    const auth = requireAuth(request, '/api/users/:id/reset-link');
    if ('error' in auth) return auth.error;
    return HttpResponse.json({ url: `${location.origin}/redefinir-senha?token=mock-reset-token-2026-valid`, expiresAt: new Date(Date.now() + 3_600_000).toISOString(), emailed: false }, { status: 201 });
  }),

  http.post('*/api/auth/refresh', async () => {
    // No mock o access token nunca expira, então o refresh não deveria ocorrer.
    return apiError(401, 'UNAUTHORIZED', 'Refresh não disponível no modo mock', '/api/auth/refresh');
  }),

  http.post('*/api/auth/logout', () => new HttpResponse(null, { status: 204 })),

  // --- Simulador de demonstração: desligado no mock -------------------------
  // Sem este handler a chamada vaza pelo proxy do Vite para a API real; se ela
  // estiver de pé, responde 401 ao token de mentira e derruba a sessão do mock.
  http.get('*/api/demo', async ({ request }) => {
    const auth = requireAuth(request, '/api/demo');
    if ('error' in auth) return auth.error;
    return HttpResponse.json({ enabled: false, source: 'env', allHours: false, speed: 1, lastPulseAt: null, lastSteps: [], phase: null, phaseError: null });
  }),
  http.patch('*/api/demo', async ({ request }) => {
    const auth = requireAuth(request, '/api/demo');
    if ('error' in auth) return auth.error;
    return apiError(400, 'BAD_REQUEST', 'O simulador não existe no modo mock', '/api/demo');
  }),

  // --- Frota ---------------------------------------------------------------

  http.get('*/api/vehicles/panel', async ({ request }) => {
    await delay();
    const auth = requireAuth(request, '/api/vehicles/panel');
    if ('error' in auth) return auth.error;

    const rows = filterVehicles(new URL(request.url)).map(toPanelRow);

    const byStatus = Object.fromEntries(Object.values(VehicleStatus).map((s) => [s, 0])) as Record<VehicleStatus, number>;
    for (const row of rows) byStatus[row.status] += 1;

    const available = rows.filter((r) => AVAILABLE_STATUSES.includes(r.status)).length;
    const summary: FleetPanelSummary = {
      total: rows.length,
      available,
      availabilityRate: rows.length ? available / rows.length : 0,
      byStatus,
      byClass: rows.reduce<Record<string, number>>((acc, r) => (r.vehicleClass ? { ...acc, [r.vehicleClass]: (acc[r.vehicleClass] ?? 0) + 1 } : acc), {}),
      degradedKmCount: rows.filter((r) => r.isKmDegraded).length,
    };

    return HttpResponse.json({ summary, rows });
  }),

  http.get('*/api/catalog/transppass-codes', async ({ request }) => {
    await delay();
    const auth = requireAuth(request, '/api/catalog/transppass-codes');
    if ('error' in auth) return auth.error;
    return HttpResponse.json([]);
  }),

  http.get('*/api/vehicles/chassis-models', async ({ request }) => {
    await delay();
    const auth = requireAuth(request, '/api/vehicles/chassis-models');
    if ('error' in auth) return auth.error;
    return HttpResponse.json([
      { code: 'MBO500U-AC', description: 'Mercedes O500 U-AC', manufacturer: 'Mercedes-Benz', model: 'O500 U-AC', vehicleClass: 'PADRON_13M', rawClass: 'Padron AC', hasAc: true, isElectric: false },
      { code: 'MBOF 1721', description: 'Mercedes OF 1721', manufacturer: 'Mercedes-Benz', model: 'OF 1721', vehicleClass: 'BASICO_12M', rawClass: 'Básico', hasAc: false, isElectric: false },
      { code: 'SCANIAE-BUS', description: 'e-Bus Scania', manufacturer: 'Scania', model: 'e-Bus', vehicleClass: 'EPADRON_15M', rawClass: 'ePadron 15m AC', hasAc: true, isElectric: true },
    ]);
  }),

  http.get('*/api/vehicles/:id/overview', async ({ request, params }) => {
    await delay();
    const auth = requireAuth(request, '/api/vehicles/overview');
    if ('error' in auth) return auth.error;
    const all = filterVehicles(new URL(request.url)); const v = all.find((x) => x.id === params.id) ?? all[0];
    if (!v) return HttpResponse.json({ statusCode: 404, code: 'NOT_FOUND', message: 'Carro não encontrado', timestamp: new Date().toISOString(), path: '/api/vehicles/overview' }, { status: 404 });
    const today = new Date();
    const kmByDay = Array.from({ length: 30 }, (_, i) => { const d = new Date(today.getFullYear(), today.getMonth(), today.getDate() - (29 - i)); return { date: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`, km: i % 7 === 6 ? 0 : 150 + ((i * 37) % 90) }; });
    return HttpResponse.json({
      vehicle: v, garageName: 'Garagem Jaguaré', projectedKm: v.currentKm + 180, avgDailyKm: 195, isKmDegraded: false, daysSinceLastReading: 0,
      driverToday: { name: 'Carlos Henrique de Souza', registration: '30412' }, lastDailyCheck: { at: today.toISOString(), result: 'OK' },
      nextPackage: { name: 'B', windowKm: v.currentKm + 4_200, kmToWindow: 4_200, progress: 0.72, daysToWindow: 22, situation: null }, openWorkOrder: null, awaitingEntryWorkOrders: [],
      last30: { kmTraveled: kmByDay.reduce((a, b) => a + b.km, 0), returns: 1, workOrders: 2, mkbf: 5_400, downtimeHours: 31, availability: 0.957 },
      kmByDay,
      components: [{ id: 'c1', kind: 'ALTERNADOR', label: 'Alternador', lifePct: 91, remainingKm: 18_000, status: 'NEAR' }, { id: 'c2', kind: 'COMPRESSOR', label: 'Compressor de ar', lifePct: 64, remainingKm: 108_000, status: 'OK' }],
      recentEvents: [{ id: 'e1', code: 'EV-2026-000120', reportedAt: new Date(Date.now() - 5 * 86_400_000).toISOString(), description: 'Cuíca de freio inoperante', failureCode: 'IN-013-002-TD', status: 'CLOSED', isUnscheduledReturn: true }],
      recentWorkOrders: [{ id: 'wo-1', code: 'OS-2026-000120', type: 'CORRECTIVE', status: 'RELEASED', openedAt: new Date(Date.now() - 5 * 86_400_000).toISOString(), releasedAt: new Date(Date.now() - 4 * 86_400_000).toISOString() }],
      records: [], recordsLast30: 0, partsCostLast30: 0, lines30: [],
    });
  }),

  http.get('*/api/vehicles', async ({ request }) => {
    await delay();
    const auth = requireAuth(request, '/api/vehicles');
    if ('error' in auth) return auth.error;

    const url = new URL(request.url);
    const page = Number(url.searchParams.get('page') ?? 1);
    const perPage = Number(url.searchParams.get('perPage') ?? 20);
    const all = filterVehicles(url);

    return HttpResponse.json({
      data: all.slice((page - 1) * perPage, page * perPage),
      meta: { page, perPage, total: all.length, totalPages: Math.max(1, Math.ceil(all.length / perPage)) },
    });
  }),

  http.post('*/api/vehicles', async ({ request }) => {
    await delay();
    const auth = requireAuth(request, '/api/vehicles');
    if ('error' in auth) return auth.error;

    const parsed = createVehicleSchema.safeParse(await request.json());
    if (!parsed.success) {
      return apiError(422, 'VALIDATION_ERROR', 'Dados inválidos', '/api/vehicles', parsed.error.flatten().fieldErrors as Record<string, string[]>);
    }

    const clash = vehicles.find((v) => v.code === parsed.data.code || v.plate === parsed.data.plate);
    if (clash) {
      const conflictOnCode = clash.code === parsed.data.code;
      return apiError(409, 'CONFLICT', conflictOnCode ? `Já existe carro com o prefixo ${parsed.data.code}` : `Já existe carro com a placa ${parsed.data.plate}`, '/api/vehicles');
    }

    const vehicle: Vehicle = {
      id: newId(),
      code: parsed.data.code,
      plate: parsed.data.plate,
      technology: parsed.data.technology,
      kmSource: parsed.data.kmSource,
      odometerOffset: parsed.data.odometerOffset,
      vehicleClass: parsed.data.vehicleClass ?? null,
      lot: parsed.data.lot ?? null,
      fleetRole: parsed.data.fleetRole ?? null,
      manufacturer: parsed.data.manufacturer ?? null,
      model: parsed.data.model ?? null,
      modelYear: parsed.data.modelYear ?? null,
      garageId: parsed.data.garageId ?? null,
      status: VehicleStatus.AVAILABLE,
      currentKm: 0,
      lastReadingAt: null,
      isActive: true,
    };
    vehicles.push(vehicle);
    return HttpResponse.json(vehicle, { status: 201 });
  }),

  // PATCH vehicles — edicao pelo painel lateral
  http.patch('*/api/vehicles/:id', async ({ request, params }) => {
    await delay();
    const auth = requireAuth(request, '/api/vehicles');
    if ('error' in auth) return auth.error;
    const vehicle = vehicles.find((v) => v.id === params.id);
    if (!vehicle) return apiError(404, 'NOT_FOUND', 'Carro não encontrado', '/api/vehicles');
    const body = (await request.json()) as Partial<Vehicle>;
    Object.assign(vehicle, body);
    return HttpResponse.json(vehicle);
  }),

  http.post('*/api/catalog/items', async ({ request }) => {
    await delay();
    const body = (await request.json()) as Record<string, unknown>;
    const item = {
      id: newId(), versionId: catalogItems[0]!.versionId, code: String(body.code ?? ''), description: String(body.description ?? ''),
      system: (body.system as string) ?? null, subsystem: (body.subsystem as string) ?? null,
      isFastTrack: Boolean(body.isFastTrack), isSafety: Boolean(body.isSafety), isDeferrable: Boolean(body.isDeferrable),
      probableCause: (body.probableCause as string) ?? null, estimatedRepairMinutes: (body.estimatedRepairMinutes as number) ?? null,
      fieldResolutionRate: null, fieldResolutionSamples: 0, isActive: true, failureModeCode: (body.failureModeCode as string) ?? null, subsystemCode: (body.subsystemCode as string) ?? null,
    };
    catalogItems.push(item);
    return HttpResponse.json(item, { status: 201 });
  }),

  http.post('*/api/catalog/reason-codes', async ({ request }) => {
    await delay();
    const body = (await request.json()) as Record<string, string>;
    const rc = { id: newId(), list: body.list as ReasonCodeList, code: body.code ?? '', description: body.description ?? '', isActive: true };
    reasonCodes.push(rc);
    return HttpResponse.json(rc, { status: 201 });
  }),

  // --- Quilometragem -------------------------------------------------------

  http.post('*/api/odometer/batch', async ({ request }) => {
    await delay();
    const auth = requireAuth(request, '/api/odometer/batch');
    if ('error' in auth) return auth.error;

    const parsed = odometerBatchSchema.safeParse(await request.json());
    if (!parsed.success) {
      return apiError(422, 'VALIDATION_ERROR', 'Dados inválidos', '/api/odometer/batch', parsed.error.flatten().fieldErrors as Record<string, string[]>);
    }

    const items: OdometerBatchResultItem[] = parsed.data.entries.map((entry) => {
      const vehicle = vehicles.find((v) => v.id === entry.vehicleId);
      if (!vehicle) {
        return { vehicleId: entry.vehicleId, vehicleCode: '—', accepted: false, status: OdometerStatus.REJECTED, deltaKm: null, message: 'Carro não encontrado' };
      }

      const adjustedKm = entry.rawKm + vehicle.odometerOffset;
      const deltaKm = vehicle.currentKm > 0 ? adjustedKm - vehicle.currentKm : null;
      const { status, message } = classifyOdometerDelta(deltaKm);

      if (status !== OdometerStatus.REJECTED && adjustedKm > vehicle.currentKm) {
        vehicle.currentKm = adjustedKm;
        vehicle.lastReadingAt = new Date(entry.readAt).toISOString();
      }

      return {
        vehicleId: vehicle.id,
        vehicleCode: vehicle.code,
        accepted: status !== OdometerStatus.REJECTED,
        status,
        deltaKm,
        message,
      };
    });

    return HttpResponse.json({
      accepted: items.filter((i) => i.accepted).length,
      suspect: items.filter((i) => i.status === OdometerStatus.SUSPECT).length,
      rejected: items.filter((i) => i.status === OdometerStatus.REJECTED).length,
      items,
    });
  }),

  // --- Catálogo ------------------------------------------------------------

  http.get('*/api/catalog/items', async ({ request }) => {
    await delay();
    const auth = requireAuth(request, '/api/catalog/items');
    if ('error' in auth) return auth.error;

    const search = new URL(request.url).searchParams.get('search')?.toLowerCase();
    const data = search
      ? catalogItems.filter((i) => i.code.toLowerCase().includes(search) || i.description.toLowerCase().includes(search))
      : catalogItems;

    return HttpResponse.json({
      data,
      meta: { page: 1, perPage: 100, total: data.length, totalPages: 1 },
    });
  }),

  http.get('*/api/catalog/reason-codes', async ({ request }) => {
    await delay();
    const auth = requireAuth(request, '/api/catalog/reason-codes');
    if ('error' in auth) return auth.error;

    const list = new URL(request.url).searchParams.get('list') as ReasonCodeList | null;
    return HttpResponse.json(list ? reasonCodes.filter((r) => r.list === list) : reasonCodes);
  }),
];

function filterVehicles(url: URL): Vehicle[] {
  const search = url.searchParams.get('search')?.toLowerCase();
  const technology = url.searchParams.get('technology');
  const status = url.searchParams.get('status');
  const onlyActive = url.searchParams.get('onlyActive') !== 'false';

  return vehicles
    .filter((v) => (onlyActive ? v.isActive : true))
    .filter((v) => (technology ? v.technology === technology : true))
    .filter((v) => (status ? v.status === status : true))
    .filter((v) => (search ? v.code.toLowerCase().includes(search) || v.plate.toLowerCase().includes(search) : true))
    .sort((a, b) => a.code.localeCompare(b.code));
}

function toPanelRow(vehicle: Vehicle): FleetPanelRow {
  const avg = avgDailyKm[vehicle.id] ?? null;
  const lastReadingAt = vehicle.lastReadingAt ? new Date(vehicle.lastReadingAt) : null;
  const daysSince = lastReadingAt ? (Date.now() - lastReadingAt.getTime()) / DAY_MS : null;

  return {
    ...vehicle,
    projectedKm: avg !== null && daysSince !== null ? Math.round(vehicle.currentKm + avg * Math.max(0, daysSince)) : null,
    avgDailyKm: avg,
    isKmDegraded: daysSince !== null && daysSince > KM_DEGRADATION_DAYS,
    daysSinceLastReading: daysSince !== null ? Math.floor(daysSince) : null,
    nextPackageName: 'B', kmToNextPackage: 4_200, nextPackageProgress: 0.72, preventive: null, driverName: 'Carlos Henrique de Souza', openWorkOrderCode: null,
  };
}

/** Só carros de lançamento manual entram na tela de km (RF-15). */
export const manualKmVehicles = () => vehicles.filter((v) => v.kmSource === KmSource.MANUAL);
