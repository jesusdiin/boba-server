import { Router } from 'express';
import type { Request } from 'express';
import { z } from 'zod';

import type { Db } from '../db.js';
import { notFound } from '../errors.js';
import type { Throttle } from '../throttle.js';
import type { BranchNotifier } from '../realtime/branchNotifier.js';
import type { PushSender } from '../push/sender.js';
import { sendBranchNotices } from '../push/branchNotices.js';
import { LinkOrderBody, placeLinkOrder } from '../kioskOrders.js';

const mediaId = z.uuid();

/// Enlace público del kiosco: lo abre el cliente desde el celular. Sin
/// autenticación; solo expone datos de venta (menú y fotos), nunca costos,
/// insumos, usuarios ni ventas. Un token inexistente o apagado responde igual.
export function kioskLinkPublicRouter(
  db: Db,
  {
    throttle,
    orderThrottle,
    notifier,
    push,
  }: {
    throttle: Throttle;
    /// Pedidos por IP (cada intento cuenta).
    orderThrottle: Throttle;
    notifier: BranchNotifier;
    /// Avisos a la caja; sin él, el pedido se guarda igual.
    push?: PushSender;
  },
): Router {
  const router = Router();

  // Cada petición cuenta; `ensureAllowed` corta cuando la IP pasa el límite.
  router.use(async (req, _res, next) => {
    const key = ipOf(req);
    await throttle.ensureAllowed(key);
    await throttle.recordFailure(key);
    next();
  });

  /// Enlace activo por token, o `404` (sin distinguir si existe o está apagado).
  async function activeLink(token: string) {
    const link = await db.kioskLink.findUnique({ where: { token } });
    if (!link || !link.enabled) throw notFound('Enlace no disponible');
    return link;
  }

  router.get('/:token/menu', async (req, res) => {
    const link = await activeLink(req.params.token);
    const branchId = link.branchId;

    const [categories, products, productGroups] = await Promise.all([
      db.branchCategory.findMany({
        where: { branchId, isActive: true },
        orderBy: { sortOrder: 'asc' },
      }),
      db.branchProduct.findMany({
        where: {
          branchId,
          isActive: true,
          // `not: true` dejaría fuera los productos sin el campo (NULL).
          OR: [{ isSoldOut: false }, { isSoldOut: null }],
        },
        orderBy: { sortOrder: 'asc' },
      }),
      db.branchProductModifierGroup.findMany({
        where: { branchId },
        orderBy: { sortOrder: 'asc' },
      }),
    ]);

    const groupIds = [...new Set(productGroups.map((g) => g.modifierGroupId))];
    const [groups, options] = await Promise.all([
      db.branchModifierGroup.findMany({ where: { branchId, id: { in: groupIds } } }),
      db.branchModifierOption.findMany({
        where: { branchId, modifierGroupId: { in: groupIds }, isActive: true },
        orderBy: { sortOrder: 'asc' },
      }),
    ]);

    res.set('cache-control', 'no-store').json({
      categories: categories.map((c) => ({ id: c.id, name: c.name })),
      products: products.map((p) => ({
        id: p.id,
        categoryId: p.categoryId,
        name: p.name,
        priceCents: p.basePriceCents,
        badge: p.badge,
        photoId: mediaIdOf(p.imagePath),
        modifierGroupIds: productGroups
          .filter((g) => g.productId === p.id)
          .map((g) => g.modifierGroupId),
      })),
      modifierGroups: groups.map((g) => ({
        id: g.id,
        name: g.name,
        minSelect: g.minSelect,
        maxSelect: g.maxSelect,
        options: options
          .filter((o) => o.modifierGroupId === g.id)
          .map((o) => ({
            id: o.id,
            name: o.name,
            priceDeltaCents: o.priceDeltaCents,
          })),
      })),
    });
  });

  router.get('/:token/photos/:mediaId', async (req, res) => {
    const link = await activeLink(req.params.token);
    const parsed = mediaId.safeParse(req.params.mediaId);
    if (!parsed.success) throw notFound('Foto no encontrada');
    const id = parsed.data;

    // Solo fotos de productos activos de esta sucursal (no de otra ni sueltas).
    const usedByProduct = await db.branchProduct.findFirst({
      where: { branchId: link.branchId, isActive: true, imagePath: `media:${id}` },
      select: { id: true },
    });
    if (!usedByProduct) throw notFound('Foto no encontrada');

    const media = await db.media.findUnique({ where: { id } });
    if (!media || media.organizationId !== link.organizationId) {
      throw notFound('Foto no encontrada');
    }
    res
      .status(200)
      .set('content-type', media.contentType)
      .set('cache-control', 'public, max-age=86400')
      .send(Buffer.from(media.bytes));
  });

  router.post('/:token/orders', async (req, res) => {
    const link = await activeLink(req.params.token);
    const key = ipOf(req);
    await orderThrottle.ensureAllowed(key);
    await orderThrottle.recordFailure(key);
    const body = LinkOrderBody.parse(req.body);

    const placed = await placeLinkOrder(db, link, body);
    notifier.notify(placed.branchId, placed.serverSeq);
    if (push && placed.notices.length > 0) {
      void sendBranchNotices(
        db,
        push,
        {
          organizationId: placed.organizationId,
          branchId: placed.branchId,
          originDeviceId: link.deviceId,
        },
        placed.notices,
      ).catch((err: unknown) => req.log.error({ err }, 'No se pudieron mandar los avisos'));
    }
    res.status(201).json({
      orderId: placed.orderId,
      folio: placed.folio,
      status: 'pending',
      totalCents: placed.totalCents,
    });
  });

  return router;
}

/// `imagePath` guarda `media:<uuid>` (ver `src/media/cleanup.ts`).
function mediaIdOf(imagePath: string | null): string | null {
  return imagePath?.startsWith('media:') ? imagePath.slice('media:'.length) : null;
}

function ipOf(req: Request): string {
  return req.ip ?? 'unknown';
}
