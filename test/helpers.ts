import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { pino } from 'pino';
import request from 'supertest';
import { afterAll, beforeEach } from 'vitest';

import { createApp } from '../src/app.js';
import { createDb } from '../src/db.js';
import { FakePushSender, type PushSender } from '../src/push/sender.js';
import { InProcessBranchNotifier } from '../src/realtime/branchNotifier.js';
import { attachRealtime } from '../src/realtime/wsServer.js';
import type { BillingConfig } from '../src/routes/billing.js';
import { RecordingMailer } from '../src/mail/mailer.js';
import { MemoryThrottle } from '../src/throttle.js';

export const ADMIN_KEY = process.env.ADMIN_API_KEY ?? '';
/// Origen del panel del operador en los tests (CORS de `/v1/ops`).
export const PANEL_ORIGIN = 'http://panel.test';
/// Origen de la landing en los tests (CORS de `/v1/access-requests`).
export const LANDING_ORIGIN = 'http://landing.test';

/// App + DB de pruebas; las tablas se vacían antes de cada test.
export function setupTestApp({
  billing,
  requireEventActor,
  accountSends = 1000,
  couponFailures = 1000,
  pushSender = new FakePushSender(),
  pushRegistrations = 1000,
  accessRequests = 1000,
  kioskLinkRequests = 1000,
  kioskOrderRequests = 1000,
}: {
  billing?: BillingConfig;
  requireEventActor?: boolean;
  accountSends?: number;
  couponFailures?: number;
  /// `null`: sin Firebase configurado.
  pushSender?: PushSender | null;
  pushRegistrations?: number;
  /// Solicitudes de acceso por IP antes del freno.
  accessRequests?: number;
  /// Peticiones del enlace público del kiosco por IP antes del freno.
  kioskLinkRequests?: number;
  /// Pedidos del enlace por IP antes del freno.
  kioskOrderRequests?: number;
} = {}) {
  const db = createDb(process.env.DATABASE_URL ?? '');
  const logger = pino({ level: 'silent' });
  const notifier = new InProcessBranchNotifier();
  const mailer = new RecordingMailer();
  const app = createApp({
    db,
    adminApiKey: ADMIN_KEY,
    logger,
    pairingThrottle: new MemoryThrottle(1000),
    signupThrottle: new MemoryThrottle(1000),
    notifier,
    billing,
    requireEventActor,
    mailer,
    accountThrottle: new MemoryThrottle(accountSends),
    couponThrottle: new MemoryThrottle(couponFailures),
    ops: {
      origins: [PANEL_ORIGIN],
      prices: { pro: 14900, max: 34900 },
      throttle: new MemoryThrottle(1000),
      push: pushSender ?? undefined,
    },
    pushThrottle: new MemoryThrottle(pushRegistrations),
    kioskLinkThrottle: new MemoryThrottle(kioskLinkRequests),
    kioskOrderThrottle: new MemoryThrottle(kioskOrderRequests),
    access: {
      origins: [LANDING_ORIGIN],
      notifyEmail: 'avisos@boba.test',
      throttle: new MemoryThrottle(accessRequests),
    },
  });

  // Servidor HTTP real (puerto efímero) solo para los tests de WebSocket.
  let server: Server | undefined;
  let realtime: { close: () => void } | undefined;
  async function listen(heartbeatMs = 30_000): Promise<string> {
    if (!server) {
      const s = app.listen(0);
      await new Promise<void>((resolve) => s.once('listening', () => resolve()));
      server = s;
      realtime = attachRealtime(s, { db, notifier, logger, heartbeatMs });
    }
    const { port } = server.address() as AddressInfo;
    return `ws://127.0.0.1:${port}/v1/ws`;
  }

  beforeEach(async () => {
    mailer.sent.length = 0;
    await db.$executeRawUnsafe(
      'TRUNCATE branch_sale_item_modifiers, branch_sale_items, branch_payments, ' +
        'branch_sales, branch_cash_movements, branch_supply_movements, branch_shifts, ' +
        'branch_incoming_orders, branch_products, branch_product_modifier_groups, ' +
        'branch_modifier_options, branch_modifier_groups, branch_categories, ' +
        'branch_supplies, branch_users, events, media, device_pairing_codes, kiosk_links, devices, ' +
        'branches, billing_events, owner_accounts, email_codes, coupon_redemptions, coupons, rate_limits, push_tokens, push_campaigns, access_requests, organizations, operator_audit, operator_sessions, ' +
        'operators RESTART IDENTITY CASCADE',
    );
  });
  afterAll(async () => {
    realtime?.close();
    await new Promise<void>((resolve) =>
      server ? server.close(() => resolve()) : resolve(),
    );
    await db.$disconnect();
  });

  const admin = () => ({
    post: (path: string, body?: object) =>
      request(app).post(`/v1/admin${path}`).set('x-admin-key', ADMIN_KEY).send(body),
    get: (path: string) =>
      request(app).get(`/v1/admin${path}`).set('x-admin-key', ADMIN_KEY),
    patch: (path: string, body?: object) =>
      request(app).patch(`/v1/admin${path}`).set('x-admin-key', ADMIN_KEY).send(body),
  });

  /// Organización + sucursal + dispositivo emparejado; devuelve su token. Las
  /// organizaciones de prueba son Max (varias sucursales y equipos) salvo
  /// que se pida otro plan.
  async function pairedDevice(
    opts: { orgId?: string; deviceName?: string; plan?: 'pro' | 'max' } = {},
  ) {
    const orgId =
      opts.orgId ??
      (
        await admin().post('/organizations', {
          name: 'Boba & Co.',
          plan: opts.plan ?? 'max',
        })
      ).body.id;
    const branch = (
      await admin().post(`/organizations/${orgId}/branches`, { name: 'Centro' })
    ).body;
    const { code } = (await admin().post(`/branches/${branch.id}/pairing-codes`)).body;
    const paired = await request(app)
      .post('/v1/devices/pair')
      .send({ code, deviceName: opts.deviceName ?? 'iPad caja' });
    return {
      orgId: orgId as string,
      branchId: branch.id as string,
      deviceId: paired.body.deviceId as string,
      token: paired.body.token as string,
    };
  }

  /// Otro dispositivo en una sucursal existente.
  async function pairAnother(branchId: string, deviceName = 'iPad kiosco') {
    const { code } = (await admin().post(`/branches/${branchId}/pairing-codes`)).body;
    const paired = await request(app).post('/v1/devices/pair').send({ code, deviceName });
    return {
      deviceId: paired.body.deviceId as string,
      token: paired.body.token as string,
    };
  }

  const push = (token: string, events: unknown[]) =>
    request(app)
      .post('/v1/sync/push')
      .set('authorization', `Bearer ${token}`)
      .send({ events });

  const pull = (token: string, query: Record<string, string | number> = {}) =>
    request(app)
      .get('/v1/sync/pull')
      .set('authorization', `Bearer ${token}`)
      .query(query);

  const snapshot = (token: string, branchId: string) =>
    request(app)
      .get(`/v1/branches/${branchId}/snapshot`)
      .set('authorization', `Bearer ${token}`);

  /// Negocio nuevo desde la app (`POST /v1/signup`).
  const signup = (body: Record<string, unknown> = {}) =>
    request(app)
      .post('/v1/signup')
      .send({
        organizationName: 'Boba & Co.',
        branchName: 'Principal',
        deviceName: 'iPad caja',
        ...body,
      });

  /// Rutas `/v1/branch` como el dispositivo `token` con la sesión `userId`.
  const branch = (token: string, userId?: string) => {
    const auth = (r: request.Test) => {
      r.set('authorization', `Bearer ${token}`);
      return userId ? r.set('x-boba-user', userId) : r;
    };
    return {
      post: (path: string) => auth(request(app).post(`/v1/branch${path}`)),
      get: (path: string) => auth(request(app).get(`/v1/branch${path}`)),
    };
  };

  return {
    app,
    db,
    mailer,
    notifier,
    listen,
    admin,
    pairedDevice,
    pushSender,
    pairAnother,
    push,
    pull,
    snapshot,
    signup,
    branch,
  };
}

/// Evento con la forma del outbox de la app (docs/EVENTOS.md).
export function userUpdatedEvent(
  overrides: Partial<{ eventId: string; v: number; type: string }> = {},
) {
  const userId = randomUUID();
  return {
    eventId: overrides.eventId ?? randomUUID(),
    type: overrides.type ?? 'user.updated',
    aggregateType: 'user',
    aggregateId: userId,
    createdAtUtc: '2026-08-20T15:10:00.000Z',
    payload: {
      v: overrides.v ?? 1,
      id: userId,
      displayName: 'Ana G.',
      role: 'waiter',
      pinHash: '+lEXSvEITlOgOg+4hDhHUvaiQtnauPo/81jW0blzLzM=',
      pinSalt: 'Oh91XOMtDojTatazWVmulg==',
      isActive: true,
      createdAtUtc: '2026-08-20T12:00:00.000Z',
      updatedAtUtc: '2026-08-20T15:10:00.000Z',
      version: 2,
    },
  };
}

export function saleCreatedEvent() {
  const saleId = randomUUID();
  const shiftId = randomUUID();
  const itemId = randomUUID();
  const at = '2026-08-20T18:00:00.000Z';
  return {
    eventId: randomUUID(),
    type: 'sale.created',
    aggregateType: 'sale',
    aggregateId: saleId,
    createdAtUtc: at,
    payload: {
      v: 1,
      sale: {
        id: saleId,
        shiftId,
        deviceId: randomUUID(),
        branchId: randomUUID(),
        businessDate: '2026-08-20',
        subtotalCents: 13000,
        discountCents: 0,
        taxCents: 0,
        totalCents: 13000,
        currencyCode: 'MXN',
        channel: 'instagram',
        userId: null,
        createdAtUtc: at,
        updatedAtUtc: at,
      },
      items: [
        {
          id: itemId,
          saleId,
          productId: randomUUID(),
          productNameSnapshot: 'Brown Sugar Boba',
          unitPriceCentsSnapshot: 6500,
          quantity: 2,
          lineTotalCents: 13000,
          createdAtUtc: at,
        },
      ],
      modifiers: [
        {
          id: randomUUID(),
          saleItemId: itemId,
          modifierOptionId: randomUUID(),
          modifierGroupNameSnapshot: 'Sabor',
          modifierOptionNameSnapshot: 'Moka',
          priceDeltaCentsSnapshot: 1000,
          createdAtUtc: at,
        },
      ],
      payments: [
        {
          id: randomUUID(),
          saleId,
          method: 'card',
          amountCents: 13000,
          tenderedCents: 13000,
          changeCents: 0,
          createdAtUtc: at,
        },
      ],
      incomingOrder: null,
    },
  };
}

// --- Fábricas para las reglas del árbitro (Fase 4) -------------------------

const at = '2026-08-20T15:00:00.000Z';

/// Sobre de evento con la forma del outbox.
export function envelope(
  type: string,
  aggregateType: string,
  aggregateId: string,
  row: Record<string, unknown>,
) {
  return {
    eventId: randomUUID(),
    type,
    aggregateType,
    aggregateId,
    createdAtUtc: at,
    payload: { v: 1, ...row },
  };
}

export function userCreated(role: string, id = randomUUID(), isActive = true) {
  return envelope('user.created', 'user', id, {
    id,
    displayName: role,
    role,
    pinHash: 'h',
    pinSalt: 's',
    isActive,
    createdAtUtc: at,
    updatedAtUtc: at,
    version: 1,
  });
}

export function shiftRow(id: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    deviceId: 'd',
    branchId: 'b',
    openedAtUtc: at,
    openedBusinessDate: '2026-08-20',
    startingCashCents: 100000,
    status: 'open',
    openedByUserId: null,
    closedByUserId: null,
    version: 1,
    ...extra,
  };
}

export const shiftOpened = (id: string, extra: Record<string, unknown> = {}) =>
  envelope('shift.opened', 'shift', id, shiftRow(id, extra));

export const shiftClosed = (id: string, extra: Record<string, unknown> = {}) =>
  envelope(
    'shift.closed',
    'shift',
    id,
    shiftRow(id, { status: 'closed', closingCountedCashCents: 0, version: 2, ...extra }),
  );

export function orderRow(id: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    channel: 'instagram',
    customerName: 'Sofía',
    status: 'pending',
    itemsJson: '[]',
    saleId: null,
    createdByUserId: null,
    deviceId: 'd',
    shiftId: null,
    createdAtUtc: at,
    updatedAtUtc: at,
    version: 1,
    ...extra,
  };
}

export const orderCreated = (id: string, extra: Record<string, unknown> = {}) =>
  envelope('incoming_order.created', 'incoming_order', id, orderRow(id, extra));

export const orderCancelled = (id: string, extra: Record<string, unknown> = {}) =>
  envelope(
    'incoming_order.cancelled',
    'incoming_order',
    id,
    orderRow(id, { status: 'cancelled', version: 2, ...extra }),
  );

/// Venta en `shiftId`; con `orderId`, cumple ese pedido.
export function sale(
  shiftId: string,
  opts: { userId?: string | null; orderId?: string; orderVersion?: number } = {},
) {
  const id = randomUUID();
  return envelope('sale.created', 'sale', id, {
    sale: {
      id,
      shiftId,
      deviceId: 'd',
      branchId: 'b',
      businessDate: '2026-08-20',
      subtotalCents: 5000,
      discountCents: 0,
      taxCents: 0,
      totalCents: 5000,
      currencyCode: 'MXN',
      channel: 'instagram',
      userId: opts.userId ?? null,
      createdAtUtc: at,
      updatedAtUtc: at,
    },
    items: [],
    modifiers: [],
    payments: [],
    incomingOrder: opts.orderId
      ? orderRow(opts.orderId, {
          status: 'fulfilled',
          saleId: id,
          shiftId,
          version: opts.orderVersion ?? 2,
        })
      : null,
  });
}

export const productUpserted = (id: string, version: number, name: string) =>
  envelope('product.upserted', 'product', id, {
    id,
    name,
    basePriceCents: 5000,
    version,
  });
