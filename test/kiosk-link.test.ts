import { randomUUID } from 'node:crypto';

import request from 'supertest';
import { describe, expect, it } from 'vitest';

import { ensureKioskLink } from '../src/kioskLink.js';
import { envelope, LANDING_ORIGIN, setupTestApp, userCreated } from './helpers.js';

const t = setupTestApp();

/// Negocio registrado desde la app con su admin ya sincronizado.
async function businessWithAdmin() {
  const device = (await t.signup()).body as { deviceId: string; token: string };
  const admin = userCreated('admin');
  await t.push(device.token, [admin]);
  return { ...device, adminId: admin.aggregateId };
}

/// Como la app: el admin de la sesión con `X-Boba-User`.
const adminCall = (token: string, adminId: string | undefined) => ({
  get: (path: string) => {
    const r = request(t.app)
      .get(`/v1/branch/kiosk-link${path}`)
      .set('authorization', `Bearer ${token}`);
    return adminId ? r.set('x-boba-user', adminId) : r;
  },
  put: (path: string, body: object) => {
    const r = request(t.app)
      .put(`/v1/branch/kiosk-link${path}`)
      .set('authorization', `Bearer ${token}`)
      .send(body);
    return adminId ? r.set('x-boba-user', adminId) : r;
  },
  post: (path: string) => {
    const r = request(t.app)
      .post(`/v1/branch/kiosk-link${path}`)
      .set('authorization', `Bearer ${token}`);
    return adminId ? r.set('x-boba-user', adminId) : r;
  },
});

/// Catálogo mínimo: una categoría, productos (activo, agotado, inactivo, con foto).
function catalog(opts: { photoId?: string } = {}) {
  return [
    envelope('category.upserted', 'category', 'c1', {
      id: 'c1',
      name: 'Tés',
      isActive: true,
      sortOrder: 1,
      version: 1,
    }),
    envelope('product.upserted', 'product', 'p-taro', {
      id: 'p-taro',
      categoryId: 'c1',
      name: 'Taro milk tea',
      basePriceCents: 8500,
      isActive: true,
      isSoldOut: false,
      sortOrder: 1,
      imagePath: opts.photoId ? `media:${opts.photoId}` : null,
      costCents: 2100,
      version: 1,
    }),
    envelope('product.upserted', 'product', 'p-agotado', {
      id: 'p-agotado',
      categoryId: 'c1',
      name: 'Fresa agotada',
      basePriceCents: 8500,
      isActive: true,
      isSoldOut: true,
      sortOrder: 2,
      version: 1,
    }),
    envelope('product.upserted', 'product', 'p-inactivo', {
      id: 'p-inactivo',
      categoryId: 'c1',
      name: 'Descontinuado',
      basePriceCents: 6000,
      isActive: false,
      isSoldOut: false,
      sortOrder: 3,
      version: 1,
    }),
  ];
}

describe('enlace público del kiosco (/v1/branch/kiosk-link y /v1/kiosk-link)', () => {
  it('sin enlace, el admin ve que está apagado y sin URL', async () => {
    const a = await businessWithAdmin();
    const res = await adminCall(a.token, a.adminId).get('/');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ enabled: false, url: null, rotatedAt: null });
  });

  it('solo un admin (manageUsers) puede administrarlo', async () => {
    const a = await businessWithAdmin();
    const cashier = userCreated('cashier');
    await t.push(a.token, [cashier]);

    const asCashier = adminCall(a.token, cashier.aggregateId);
    expect((await asCashier.put('/', { enabled: true })).status).toBe(403);
    expect((await asCashier.get('/')).status).toBe(403);
    expect((await adminCall(a.token, undefined).put('/', { enabled: true })).status).toBe(
      403,
    );
  });

  it('activar crea el dispositivo "Enlace web" sin mostrarlo en Dispositivos', async () => {
    const a = await businessWithAdmin();
    const admin = adminCall(a.token, a.adminId);

    const on = await admin.put('/', { enabled: true });
    expect(on.status).toBe(200);
    expect(on.body.enabled).toBe(true);
    expect(on.body.url).toMatch(/\/pedir\/[A-Za-z0-9_-]{32}$/);

    const me = await t.db.device.findUniqueOrThrow({ where: { id: a.deviceId } });
    const link = await t.db.kioskLink.findUniqueOrThrow({
      where: { branchId: me.branchId },
    });
    const device = await t.db.device.findUniqueOrThrow({ where: { id: link.deviceId } });
    expect(device.name).toBe('Enlace web');
    expect(device.mode).toBe('kiosk');

    const list = await admin.get('/');
    expect(list.body.enabled).toBe(true);

    const devices = await request(t.app)
      .get('/v1/branch/devices')
      .set('authorization', `Bearer ${a.token}`)
      .set('x-boba-user', a.adminId);
    expect(devices.body.devices.map((d: { name: string }) => d.name)).toEqual([
      'iPad caja',
    ]);
  });

  it('apagar deja de servir el menú sin borrar el enlace', async () => {
    const a = await businessWithAdmin();
    const admin = adminCall(a.token, a.adminId);
    const { url } = (await admin.put('/', { enabled: true })).body;
    const token = url.split('/pedir/')[1];

    expect((await request(t.app).get(`/v1/kiosk-link/${token}/menu`)).status).toBe(200);

    const off = await admin.put('/', { enabled: false });
    expect(off.body.enabled).toBe(false);
    expect(off.body.url).toBe(url);
    expect((await request(t.app).get(`/v1/kiosk-link/${token}/menu`)).status).toBe(404);
  });

  it('el menú público solo trae productos vendibles, sin costos', async () => {
    const a = await businessWithAdmin();
    await t.push(a.token, catalog());
    const { url } = (await adminCall(a.token, a.adminId).put('/', { enabled: true }))
      .body;
    const token = url.split('/pedir/')[1];

    const res = await request(t.app).get(`/v1/kiosk-link/${token}/menu`);
    expect(res.status).toBe(200);
    expect(res.body.categories).toEqual([{ id: 'c1', name: 'Tés' }]);
    expect(res.body.products.map((p: { name: string }) => p.name)).toEqual([
      'Taro milk tea',
    ]);
    expect(res.body.products[0]).toMatchObject({ priceCents: 8500, categoryId: 'c1' });
    expect(JSON.stringify(res.body)).not.toContain('costCents');
    expect(JSON.stringify(res.body)).not.toContain('2100');
  });

  it('rotar invalida el enlace anterior de inmediato', async () => {
    const a = await businessWithAdmin();
    const admin = adminCall(a.token, a.adminId);
    const first = (await admin.put('/', { enabled: true })).body.url as string;
    const oldToken = first.split('/pedir/')[1]!;

    const rotated = await admin.post('/rotate');
    expect(rotated.status).toBe(200);
    expect(rotated.body.rotatedAt).not.toBeNull();
    const newToken = (rotated.body.url as string).split('/pedir/')[1]!;
    expect(newToken).not.toBe(oldToken);

    expect((await request(t.app).get(`/v1/kiosk-link/${oldToken}/menu`)).status).toBe(
      404,
    );
    expect((await request(t.app).get(`/v1/kiosk-link/${newToken}/menu`)).status).toBe(
      200,
    );
  });

  it('un token que no existe responde 404 igual que uno apagado', async () => {
    const res = await request(t.app).get('/v1/kiosk-link/no-existe/menu');
    expect(res.status).toBe(404);
  });

  it('la foto del menú solo sale si la usa un producto activo de esa sucursal', async () => {
    const a = await businessWithAdmin();
    const photoId = randomUUID();
    const png = Buffer.from('89504e470d0a1a0a', 'hex');
    await request(t.app)
      .put(`/v1/media/${photoId}`)
      .set('authorization', `Bearer ${a.token}`)
      .set('content-type', 'image/png')
      .send(png);
    await t.push(a.token, catalog({ photoId }));
    const { url } = (await adminCall(a.token, a.adminId).put('/', { enabled: true }))
      .body;
    const token = url.split('/pedir/')[1];

    const ok = await request(t.app).get(`/v1/kiosk-link/${token}/photos/${photoId}`);
    expect(ok.status).toBe(200);
    expect(ok.headers['content-type']).toBe('image/png');

    // Una foto que no usa ningún producto de la sucursal no se expone.
    const stray = await request(t.app).get(
      `/v1/kiosk-link/${token}/photos/${randomUUID()}`,
    );
    expect(stray.status).toBe(404);
  });

  it('el freno por IP corta las peticiones públicas al pasar el límite', async () => {
    const limited = setupTestApp({ kioskLinkRequests: 2 });
    const statuses: number[] = [];
    for (let i = 0; i < 3; i++) {
      statuses.push((await request(limited.app).get('/v1/kiosk-link/x/menu')).status);
    }
    expect(statuses).toEqual([404, 404, 429]);
  });

  it('el "Enlace web" no cuenta para el límite de equipos del plan', async () => {
    const a = await t.pairedDevice({ plan: 'pro' });
    await t.pairAnother(a.branchId);
    await t.pairAnother(a.branchId);
    const branch = await t.db.branch.findUniqueOrThrow({ where: { id: a.branchId } });
    await t.db.$transaction((tx) =>
      ensureKioskLink(tx, branch.organizationId, a.branchId),
    );

    // Pro permite 3 equipos: con el enlace creado, el cuarto sigue bloqueado con used = 3.
    const { code } = (await t.admin().post(`/branches/${a.branchId}/pairing-codes`)).body;
    const fourth = await request(t.app)
      .post('/v1/devices/pair')
      .send({ code, deviceName: 'iPad 4' });
    expect(fourth.status).toBe(403);
    expect(fourth.body.error).toMatchObject({
      code: 'plan_limit',
      details: { limit: 'devices', max: 3, used: 3 },
    });
  });

  it('solo el origen de la landing puede llamar a las rutas públicas del enlace', async () => {
    const preflight = await request(t.app)
      .options('/v1/kiosk-link/x/orders')
      .set('origin', LANDING_ORIGIN)
      .set('access-control-request-method', 'POST')
      .set('access-control-request-headers', 'content-type');
    expect(preflight.status).toBe(204);
    expect(preflight.headers['access-control-allow-origin']).toBe(LANDING_ORIGIN);

    const menu = await request(t.app).get('/v1/kiosk-link/x/menu').set('origin', LANDING_ORIGIN);
    expect(menu.headers['access-control-allow-origin']).toBe(LANDING_ORIGIN);

    const other = await request(t.app).get('/v1/kiosk-link/x/menu').set('origin', 'https://evil.test');
    expect(other.status).toBe(403);
  });
});
