import { randomUUID } from 'node:crypto';

import { z } from 'zod';

import type { DeviceContext } from './auth/deviceAuth.js';
import type { Db } from './db.js';
import { HttpError } from './errors.js';
import type { KioskLink } from '../generated/prisma/client.js';
import { noticesFor, type BranchNotice } from './push/branchNotices.js';
import { entitlementsOf } from './plans.js';
import { insertEvent } from './sync/events.js';
import { applyRules, type Tx } from './sync/rules.js';

/// Pedido que manda el cliente desde el enlace. Los precios NO vienen del
/// cliente: el servidor los recalcula desde la base.
export const LinkOrderBody = z.object({
  customerName: z.string().trim().min(1).max(40),
  note: z.string().trim().max(200).optional(),
  items: z
    .array(
      z.object({
        productId: z.string().min(1).max(64),
        quantity: z.number().int().min(1).max(10),
        modifierOptionIds: z.array(z.string().min(1).max(64)).max(10).default([]),
      }),
    )
    .min(1)
    .max(20),
});
export type LinkOrderBody = z.infer<typeof LinkOrderBody>;

/// Máximo de pedidos por enlace y día de negocio (tope de seguridad).
export const DAILY_LINK_ORDER_LIMIT = 300;

/// Línea del pedido con la forma de `OrderLine` en la app (`itemsJson`).
interface OrderLineJson {
  cartLineId: string;
  productId: string;
  productName: string;
  unitPriceCents: number;
  quantity: number;
  modifiers: {
    modifierOptionId: string;
    groupName: string;
    optionName: string;
    priceDeltaCents: number;
    isAddOn: boolean;
  }[];
}

export interface PricedOrder {
  lines: OrderLineJson[];
  totalCents: number;
}

const unavailable = (message: string) => new HttpError(409, 'unavailable', message);
const invalidModifiers = (message: string) =>
  new HttpError(422, 'invalid_modifiers', message);

/// Recalcula cada línea con los datos vigentes de la sucursal. Rechaza
/// productos agotados o inactivos y selecciones que no cumplen el grupo.
export async function priceLinkOrder(
  tx: Tx,
  branchId: string,
  body: LinkOrderBody,
): Promise<PricedOrder> {
  const productIds = [...new Set(body.items.map((i) => i.productId))];
  const optionIds = [...new Set(body.items.flatMap((i) => i.modifierOptionIds))];

  const [products, productGroups, options] = await Promise.all([
    tx.branchProduct.findMany({ where: { branchId, id: { in: productIds } } }),
    tx.branchProductModifierGroup.findMany({
      where: { branchId, productId: { in: productIds } },
    }),
    optionIds.length
      ? tx.branchModifierOption.findMany({ where: { branchId, id: { in: optionIds } } })
      : Promise.resolve([]),
  ]);
  const groupIds = [...new Set(productGroups.map((g) => g.modifierGroupId))];
  const groups = groupIds.length
    ? await tx.branchModifierGroup.findMany({ where: { branchId, id: { in: groupIds } } })
    : [];

  const productById = new Map(products.map((p) => [p.id, p]));
  const optionById = new Map(options.map((o) => [o.id, o]));
  const groupById = new Map(groups.map((g) => [g.id, g]));

  const lines: OrderLineJson[] = [];
  let totalCents = 0;

  for (const item of body.items) {
    const product = productById.get(item.productId);
    if (!product || product.isActive !== true) {
      throw unavailable('Un producto ya no está disponible');
    }
    if (product.isSoldOut === true) {
      throw unavailable(`${product.name ?? 'Un producto'} está agotado`);
    }
    const linked = productGroups.filter((g) => g.productId === item.productId);
    const linkedIds = new Set(linked.map((g) => g.modifierGroupId));

    const selected = item.modifierOptionIds.map((id) => {
      const option = optionById.get(id);
      if (!option || option.isActive !== true || !linkedIds.has(option.modifierGroupId ?? '')) {
        throw invalidModifiers('Una opción no corresponde a este producto');
      }
      return option;
    });

    // Cada grupo del producto debe cumplir su mínimo y su máximo.
    for (const link of linked) {
      const group = groupById.get(link.modifierGroupId);
      const count = selected.filter((o) => o.modifierGroupId === link.modifierGroupId).length;
      const min = group?.minSelect ?? 0;
      const max = group?.maxSelect ?? null;
      if (count < min || (max !== null && count > max)) {
        throw invalidModifiers(`Revisa las opciones de ${group?.name ?? 'un grupo'}`);
      }
    }

    const unitPriceCents = product.basePriceCents ?? 0;
    const deltaCents = selected.reduce((sum, o) => sum + (o.priceDeltaCents ?? 0), 0);
    totalCents += (unitPriceCents + deltaCents) * item.quantity;

    lines.push({
      cartLineId: randomUUID(),
      productId: product.id,
      productName: product.name ?? '',
      unitPriceCents,
      quantity: item.quantity,
      modifiers: selected.map((o) => ({
        modifierOptionId: o.id,
        groupName: groupById.get(o.modifierGroupId ?? '')?.name ?? '',
        optionName: o.name ?? '',
        priceDeltaCents: o.priceDeltaCents ?? 0,
        isAddOn: false,
      })),
    });
  }

  return { lines, totalCents };
}

/// `YYYY-MM-DD` en el calendario de la sucursal (sin hora de corte).
export function businessDateIn(timeZone: string, at: Date): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(at);
}

/// Número de folio del día: bloquea la fila del enlace para que dos pedidos
/// simultáneos no repitan número. Lanza `429` al pasar el tope diario.
export async function nextLinkFolio(
  tx: Tx,
  link: KioskLink,
  businessDate: string,
): Promise<number> {
  await tx.$queryRaw`SELECT id FROM kiosk_links WHERE id = ${link.id}::uuid FOR UPDATE`;
  const current = await tx.kioskLink.findUniqueOrThrow({ where: { id: link.id } });
  const number = current.folioDate === businessDate ? current.folioLast + 1 : 1;
  if (number > DAILY_LINK_ORDER_LIMIT) {
    throw new HttpError(
      429,
      'kiosk_day_limit',
      'Este negocio ya recibió muchos pedidos hoy; inténtalo mañana',
    );
  }
  await tx.kioskLink.update({
    where: { id: link.id },
    data: { folioDate: businessDate, folioLast: number },
  });
  return number;
}

export const formatFolio = (prefix: string, number: number) =>
  `${prefix}-${String(number).padStart(3, '0')}`;

export interface PlacedOrder {
  orderId: string;
  folio: string;
  totalCents: number;
  serverSeq: bigint;
  notices: BranchNotice[];
  branch: { name: string; currencyCode: string };
  organizationId: string;
  branchId: string;
}

/// Crea el pedido del enlace dentro de una transacción: precios, folio y el
/// evento `incoming_order.created` pasan por las mismas reglas que un push.
export async function placeLinkOrder(
  db: Db,
  link: KioskLink,
  body: LinkOrderBody,
  now: Date = new Date(),
): Promise<PlacedOrder> {
  return db.$transaction(
    async (tx) => {
      const branch = await tx.branch.findUniqueOrThrow({ where: { id: link.branchId } });
      const org = await tx.organization.findUniqueOrThrow({
        where: { id: link.organizationId },
      });
      const device = await tx.device.findUniqueOrThrow({ where: { id: link.deviceId } });

      const priced = await priceLinkOrder(tx, link.branchId, body);
      const number = await nextLinkFolio(
        tx,
        link,
        businessDateIn(branch.timezoneId, now),
      );
      const folio = formatFolio(device.folioPrefix, number);
      const orderId = randomUUID();
      const at = now.toISOString();
      const payload = {
        v: 2,
        id: orderId,
        channel: 'link',
        customerName: body.customerName,
        pickupAtUtc: null,
        note: body.note ?? null,
        status: 'pending',
        prepStatus: 'queued',
        itemsJson: JSON.stringify(priced.lines),
        saleId: null,
        createdByUserId: null,
        cancelledByUserId: null,
        deviceId: device.id,
        shiftId: null,
        createdAtUtc: at,
        updatedAtUtc: at,
        folio,
        version: 1,
      };

      const context: DeviceContext = {
        id: device.id,
        organizationId: device.organizationId,
        branchId: device.branchId,
        mode: 'staff',
        folioPrefix: device.folioPrefix,
        entitlements: entitlementsOf(org, now),
      };
      const eventId = randomUUID();
      const event = {
        eventId,
        type: 'incoming_order.created',
        aggregateType: 'incoming_order',
        aggregateId: orderId,
        createdAtUtc: at,
        payload,
      };
      const verdict = await applyRules(tx, context, event);
      if (!verdict.ok) throw new HttpError(409, verdict.code, verdict.message);

      const serverSeq = await insertEvent(tx, {
        eventId,
        organizationId: device.organizationId,
        branchId: device.branchId,
        deviceId: device.id,
        type: event.type,
        aggregateType: event.aggregateType,
        aggregateId: orderId,
        payload: verdict.payload as typeof payload,
        createdAt: now,
      });
      const notices = await noticesFor(
        tx,
        device.branchId,
        { name: branch.name, currencyCode: branch.currencyCode },
        { type: event.type, createdAtUtc: at, payload },
        now,
      );

      return {
        orderId,
        folio,
        totalCents: priced.totalCents,
        serverSeq,
        notices,
        branch: { name: branch.name, currencyCode: branch.currencyCode },
        organizationId: device.organizationId,
        branchId: device.branchId,
      };
    },
    { timeout: 30_000 },
  );
}
