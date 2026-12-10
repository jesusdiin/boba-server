import { randomUUID } from 'node:crypto';

import request from 'supertest';
import { describe, expect, it } from 'vitest';

import { envelope, orderCreated, setupTestApp, userCreated } from './helpers.js';

const t = setupTestApp();

async function businessWithAdmin() {
  const device = (await t.signup()).body as { deviceId: string; token: string };
  const admin = userCreated('admin');
  await t.push(device.token, [admin]);
  return { ...device, adminId: admin.aggregateId };
}

const enable = (token: string, adminId: string) =>
  request(t.app)
    .put('/v1/branch/kiosk-link')
    .set('authorization', `Bearer ${token}`)
    .set('x-boba-user', adminId)
    .send({ enabled: true });

/// Catálogo: "Taro" ($85, extras: perlas +$10 opcionales, hasta 2) y "Agotada".
function catalog() {
  const perlas = randomUUID();
  const hielo = randomUUID();
  const taro = 'p-taro';
  return {
    ids: { taro, perlas, hielo, agotada: 'p-agotada', inactivo: 'p-inactivo' },
    events: [
      envelope('product.upserted', 'product', taro, {
        id: taro, name: 'Taro milk tea', basePriceCents: 8500, isActive: true,
        isSoldOut: false, categoryId: null, sortOrder: 1, version: 1,
      }),
      envelope('product.upserted', 'product', 'p-agotada', {
        id: 'p-agotada', name: 'Agotada', basePriceCents: 5000, isActive: true,
        isSoldOut: true, categoryId: null, sortOrder: 2, version: 1,
      }),
      envelope('product.upserted', 'product', 'p-inactivo', {
        id: 'p-inactivo', name: 'Inactivo', basePriceCents: 5000, isActive: false,
        isSoldOut: false, categoryId: null, sortOrder: 3, version: 1,
      }),
      envelope('modifier_group.upserted', 'modifier_group', 'g-perlas', {
        id: 'g-perlas', name: 'Extras', minSelect: 0, maxSelect: 2, sortOrder: 1, version: 1,
      }),
      envelope('modifier_option.upserted', 'modifier_option', perlas, {
        id: perlas, modifierGroupId: 'g-perlas', name: 'Perlas', priceDeltaCents: 1000,
        isActive: true, sortOrder: 1, version: 1,
      }),
      envelope('modifier_option.upserted', 'modifier_option', hielo, {
        id: hielo, modifierGroupId: 'g-perlas', name: 'Hielo extra', priceDeltaCents: 0,
        isActive: true, sortOrder: 2, version: 1,
      }),
      envelope('product_modifier_group.upserted', 'product_modifier_group', `${taro}:g-perlas`, {
        productId: taro, modifierGroupId: 'g-perlas', sortOrder: 0,
      }),
    ],
  };
}

/// Pedido del cliente: solo lo que elige, nunca precios.
const order = (productId: string, modifierOptionIds: string[] = [], quantity = 1) => ({
  customerName: 'Ana',
  items: [{ productId, quantity, modifierOptionIds }],
});

async function openLink() {
  const a = await businessWithAdmin();
  const cat = catalog();
  await t.push(a.token, cat.events);
  const on = await enable(a.token, a.adminId);
  const token = (on.body.url as string).split('/pedir/')[1]!;
  return { ...a, ids: cat.ids, linkToken: token };
}

describe('pedidos desde el enlace público (POST /v1/kiosk-link/:token/orders)', () => {
  it('recalcula el precio en el servidor y numera con la letra del enlace', async () => {
    const a = await openLink();
    const first = await request(t.app)
      .post(`/v1/kiosk-link/${a.linkToken}/orders`)
      .send(order(a.ids.taro, [a.ids.perlas], 2));
    expect(first.status).toBe(201);
    // (8500 + 1000) × 2
    expect(first.body).toMatchObject({ status: 'pending', totalCents: 19000 });
    expect(first.body.folio).toMatch(/^[A-Z]+-001$/);

    const second = await request(t.app).post(`/v1/kiosk-link/${a.linkToken}/orders`).send(order(a.ids.taro));
    expect(second.body.folio).toBe(first.body.folio.replace('-001', '-002'));
  });

  it('el pedido llega por sync a la caja con canal link y el dispositivo del enlace', async () => {
    const a = await openLink();
    await request(t.app).post(`/v1/kiosk-link/${a.linkToken}/orders`).send(order(a.ids.taro));

    const pulled = await t.pull(a.token);
    const created = pulled.body.events.find(
      (e: { type: string }) => e.type === 'incoming_order.created',
    );
    expect(created).toBeDefined();
    expect(created.payload).toMatchObject({
      channel: 'link',
      status: 'pending',
      customerName: 'Ana',
      createdByUserId: null,
      shiftId: null,
    });
    const lines = JSON.parse(created.payload.itemsJson);
    expect(lines[0]).toMatchObject({ productName: 'Taro milk tea', unitPriceCents: 8500, quantity: 1 });
    const link = await t.db.kioskLink.findUniqueOrThrow({ where: { token: a.linkToken } });
    expect(created.deviceId).toBe(link.deviceId);
  });

  it('rechaza productos agotados o inactivos (409) y extras fuera de regla (422)', async () => {
    const a = await openLink();
    const agotada = await request(t.app).post(`/v1/kiosk-link/${a.linkToken}/orders`).send(order(a.ids.agotada));
    expect(agotada.status).toBe(409);
    const inactivo = await request(t.app).post(`/v1/kiosk-link/${a.linkToken}/orders`).send(order(a.ids.inactivo));
    expect(inactivo.status).toBe(409);

    // Una opción que no pertenece al producto o no existe.
    const ajena = await request(t.app)
      .post(`/v1/kiosk-link/${a.linkToken}/orders`)
      .send(order(a.ids.taro, ['no-existe']));
    expect(ajena.status).toBe(422);

    // Más de dos extras del grupo (máximo 2): hay que repetir una opción por el límite.
    const demasiados = await request(t.app)
      .post(`/v1/kiosk-link/${a.linkToken}/orders`)
      .send(order(a.ids.taro, [a.ids.perlas, a.ids.hielo, a.ids.perlas]));
    expect(demasiados.status).toBe(422);
  });

  it('rechaza el pedido si el enlace está apagado o rotado (404)', async () => {
    const a = await openLink();
    await request(t.app)
      .put('/v1/branch/kiosk-link')
      .set('authorization', `Bearer ${a.token}`)
      .set('x-boba-user', a.adminId)
      .send({ enabled: false });
    const off = await request(t.app).post(`/v1/kiosk-link/${a.linkToken}/orders`).send(order(a.ids.taro));
    expect(off.status).toBe(404);
  });

  it('valida el cuerpo del pedido', async () => {
    const a = await openLink();
    const vacio = await request(t.app).post(`/v1/kiosk-link/${a.linkToken}/orders`).send({ customerName: '', items: [] });
    expect(vacio.status).toBe(400);
  });

  it('el folio vuelve a 001 en un día nuevo de negocio', async () => {
    const a = await openLink();
    await t.db.kioskLink.update({
      where: { token: a.linkToken },
      data: { folioDate: '2000-01-01', folioLast: 50 },
    });
    const res = await request(t.app).post(`/v1/kiosk-link/${a.linkToken}/orders`).send(order(a.ids.taro));
    expect(res.body.folio).toMatch(/-001$/);
  });

  it('tope diario de pedidos por enlace (429)', async () => {
    const a = await openLink();
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Mexico_City' }).format(new Date());
    await t.db.kioskLink.update({
      where: { token: a.linkToken },
      data: { folioDate: today, folioLast: 300 },
    });
    const res = await request(t.app).post(`/v1/kiosk-link/${a.linkToken}/orders`).send(order(a.ids.taro));
    expect(res.status).toBe(429);
    expect(res.body.error.code).toBe('kiosk_day_limit');
  });

  it('freno por IP de pedidos (429)', async () => {
    const limited = setupTestApp({ kioskOrderRequests: 1 });
    const device = (await limited.signup()).body as { deviceId: string; token: string };
    const admin = userCreated('admin');
    await limited.push(device.token, [admin, ...catalog().events]);
    const on = await request(limited.app)
      .put('/v1/branch/kiosk-link')
      .set('authorization', `Bearer ${device.token}`)
      .set('x-boba-user', admin.aggregateId)
      .send({ enabled: true });
    const token = (on.body.url as string).split('/pedir/')[1]!;
    const first = await request(limited.app).post(`/v1/kiosk-link/${token}/orders`).send(order('p-taro'));
    expect(first.status).toBe(201);
    const second = await request(limited.app).post(`/v1/kiosk-link/${token}/orders`).send(order('p-taro'));
    expect(second.status).toBe(429);
  });

  it('un kiosco no puede mandar pedidos de canal link', async () => {
    const a = await businessWithAdmin();
    await t.push(a.token, [
      envelope('device.mode_changed', 'device', a.deviceId, { deviceId: a.deviceId, mode: 'kiosk' }),
    ]);
    const res = await t.push(a.token, [
      orderCreated(randomUUID(), { channel: 'link', status: 'pending', createdByUserId: null }),
    ]);
    expect(res.body.rejected).toHaveLength(1);
  });
});
