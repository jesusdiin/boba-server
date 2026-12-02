import { randomUUID } from 'node:crypto';

import request from 'supertest';
import { describe, expect, it } from 'vitest';

import { envelope, setupTestApp, userCreated } from './helpers.js';

/// Productos de terceros (consignación): el tercero, sus pagos y el dueño
/// del producto.
const t = setupTestApp();

const at = '2026-12-02T18:00:00.000Z';

function partner(
  actor: string | null,
  { id = 'pt1', version = 1, name = 'Doña Mary' } = {},
) {
  return envelope('partner.upserted', 'partner', id, {
    id,
    name,
    phone: null,
    note: null,
    settleMode: 'shift',
    isActive: true,
    createdAtUtc: at,
    updatedAtUtc: at,
    version,
    actorUserId: actor,
  });
}

function settlement(
  userId: string | null,
  { id = randomUUID(), amountCents = 7000 } = {},
) {
  return envelope('partner_settlement.created', 'partner_settlement', id, {
    id,
    partnerId: 'pt1',
    amountCents,
    method: 'transfer',
    shiftId: null,
    cashMovementId: null,
    userId,
    deviceId: 'd1',
    businessDate: '2026-12-02',
    note: null,
    createdAtUtc: at,
  });
}

/// Producto; `partner: undefined` = una app anterior (sin las claves).
function product(
  actor: string | null,
  version: number,
  partner?: {
    partnerId: string | null;
    partnerShareMode: string | null;
    partnerShareValue: number | null;
  },
) {
  return envelope('product.upserted', 'product', 'p1', {
    id: 'p1',
    name: 'Galleta',
    categoryId: 'c1',
    basePriceCents: version === 1 ? 4500 : 5000,
    isSoldOut: false,
    isActive: true,
    updatedAtUtc: at,
    version,
    actorUserId: actor,
    ...partner,
  });
}

async function branchWithStaff() {
  const device = await t.pairedDevice();
  const admin = userCreated('admin');
  const cashier = userCreated('cashier');
  await t.push(device.token, [admin, cashier]);
  return { ...device, admin: admin.aggregateId, cashier: cashier.aggregateId };
}

const codes = (res: request.Response) => [
  ...(res.body.accepted as unknown[]).map(() => 'ok'),
  ...(res.body.rejected as { code: string }[]).map((r) => r.code),
];

describe('terceros', () => {
  it('un cajero no da de alta terceros pero sí les paga', async () => {
    const b = await branchWithStaff();
    expect(codes(await t.push(b.token, [partner(b.cashier)]))).toEqual(['forbidden']);
    expect(codes(await t.push(b.token, [partner(b.admin)]))).toEqual(['ok']);
    expect(codes(await t.push(b.token, [settlement(b.cashier)]))).toEqual(['ok']);
  });

  it('el tercero es last-write-wins', async () => {
    const b = await branchWithStaff();
    await t.push(b.token, [partner(b.admin, { version: 2, name: 'Mary' })]);
    expect(codes(await t.push(b.token, [partner(b.admin, { version: 1 })]))).toEqual([
      'stale_version',
    ]);
  });

  it('el snapshot y el rebuild traen terceros y pagos', async () => {
    const b = await branchWithStaff();
    await t.push(b.token, [
      partner(b.admin),
      settlement(b.admin, { amountCents: 3500 }),
      settlement(b.admin, { amountCents: 1500 }),
    ]);
    const before = (await t.snapshot(b.token, b.branchId)).body;
    expect(before.tables.partners).toMatchObject([
      { id: 'pt1', name: 'Doña Mary', settleMode: 'shift' },
    ]);
    expect(
      (before.tables.partner_settlements as { amountCents: number }[])
        .map((s) => s.amountCents)
        .sort(),
    ).toEqual([1500, 3500]);

    expect(
      (await t.admin().post('/projections/rebuild', { branchId: b.branchId })).status,
    ).toBe(200);
    const after = (await t.snapshot(b.token, b.branchId)).body;
    expect(after.tables.partners).toEqual(before.tables.partners);
    expect(after.tables.partner_settlements).toEqual(before.tables.partner_settlements);
  });

  it('una app anterior que edita el producto no le borra el tercero', async () => {
    const b = await branchWithStaff();
    const owner = {
      partnerId: 'pt1',
      partnerShareMode: 'fixed',
      partnerShareValue: 3500,
    };
    await t.push(b.token, [partner(b.admin), product(b.admin, 1, owner)]);

    // Sin las claves (app vieja): se conservan.
    expect(codes(await t.push(b.token, [product(b.admin, 2)]))).toEqual(['ok']);
    let rows = (await t.snapshot(b.token, b.branchId)).body.tables.products;
    expect(rows).toMatchObject([{ id: 'p1', basePriceCents: 5000, ...owner }]);
    const pulled = await t.pull(b.token, { after: '0' });
    const last = (
      pulled.body.events as { type: string; payload: Record<string, unknown> }[]
    )
      .filter((e) => e.type === 'product.upserted')
      .at(-1)!;
    expect(last.payload).toMatchObject(owner);

    // Con las claves en null (app nueva): se quita.
    const none = { partnerId: null, partnerShareMode: null, partnerShareValue: null };
    await t.push(b.token, [product(b.admin, 3, none)]);
    rows = (await t.snapshot(b.token, b.branchId)).body.tables.products;
    expect(rows).toMatchObject([{ id: 'p1', ...none }]);
  });

  it('un cajero de una app anterior marca agotado un producto de tercero', async () => {
    const b = await branchWithStaff();
    await t.push(b.token, [
      partner(b.admin),
      product(b.admin, 1, {
        partnerId: 'pt1',
        partnerShareMode: 'percent',
        partnerShareValue: 2000,
      }),
    ]);
    const soldOut = envelope('product.upserted', 'product', 'p1', {
      id: 'p1',
      name: 'Galleta',
      categoryId: 'c1',
      basePriceCents: 4500,
      isSoldOut: true,
      isActive: true,
      updatedAtUtc: at,
      version: 2,
      actorUserId: b.cashier,
    });
    expect(codes(await t.push(b.token, [soldOut]))).toEqual(['ok']);
  });
});
