import { Router } from 'express';

import { requireDevice } from '../auth/deviceAuth.js';
import type { Db } from '../db.js';
import { HttpError, notFound } from '../errors.js';
import { withRowDefaults } from '../sync/rowDefaults.js';

export const SNAPSHOT_VERSION = 1;

type Row = Record<string, unknown>;

/// Filas de la proyección; con [kind], completas con los booleanos que la
/// app exige (filas guardadas por versiones viejas de la app).
const rowsOf = (values: { row: unknown }[], kind?: string): Row[] => {
  return values.map((value) => {
    const row =
      value.row && typeof value.row === 'object' && !Array.isArray(value.row)
        ? (value.row as Row)
        : {};
    return kind ? withRowDefaults(kind, row) : row;
  });
};

/// Snapshot de arranque para un dispositivo nuevo. No es el log: es el estado
/// vigente de las proyecciones, ya en la forma que entiende la app. El cliente
/// restaura las filas tal cual y sigue con un pull desde `serverSeq`.
export function snapshotRouter(db: Db): Router {
  const router = Router();

  router.get('/:branchId/snapshot', async (req, res) => {
    const device = requireDevice(req.device);
    const branchId = req.params.branchId;
    // La sucursal sale del token. No revelamos si existe otra.
    if (branchId !== device.branchId) throw notFound('Sucursal no encontrada');

    const snapshot = await db.$transaction(
      async (tx) => {
        const max = await tx.event.aggregate({
          where: { branchId },
          _max: { serverSeq: true },
        });
        const serverSeq = max._max.serverSeq ?? 0n;

        const [
          categories,
          products,
          modifierGroups,
          modifierOptions,
          productModifierGroups,
          supplies,
          users,
          shifts,
          sales,
          saleItems,
          saleItemModifiers,
          payments,
          cashMovements,
          supplyMovements,
          incomingOrders,
          partners,
          partnerSettlements,
        ] = await Promise.all([
          tx.branchCategory.findMany({
            where: { branchId },
            select: { row: true },
            orderBy: { id: 'asc' },
          }),
          tx.branchProduct.findMany({
            where: { branchId },
            select: { row: true },
            orderBy: { id: 'asc' },
          }),
          tx.branchModifierGroup.findMany({
            where: { branchId },
            select: { row: true },
            orderBy: { id: 'asc' },
          }),
          tx.branchModifierOption.findMany({
            where: { branchId },
            select: { row: true },
            orderBy: { id: 'asc' },
          }),
          tx.branchProductModifierGroup.findMany({
            where: { branchId },
            select: { row: true },
            orderBy: [{ productId: 'asc' }, { modifierGroupId: 'asc' }],
          }),
          tx.branchSupply.findMany({
            where: { branchId },
            select: { row: true },
            orderBy: { id: 'asc' },
          }),
          tx.branchUser.findMany({
            where: { branchId },
            select: { row: true },
            orderBy: { id: 'asc' },
          }),
          tx.branchShift.findMany({
            where: { branchId },
            select: { row: true },
            orderBy: { id: 'asc' },
          }),
          tx.branchSale.findMany({
            where: { branchId },
            select: { row: true },
            orderBy: { id: 'asc' },
          }),
          tx.branchSaleItem.findMany({
            where: { branchId },
            select: { row: true },
            orderBy: { id: 'asc' },
          }),
          tx.branchSaleItemModifier.findMany({
            where: { branchId },
            select: { row: true },
            orderBy: { id: 'asc' },
          }),
          tx.branchPayment.findMany({
            where: { branchId },
            select: { row: true },
            orderBy: { id: 'asc' },
          }),
          tx.branchCashMovement.findMany({
            where: { branchId },
            select: { row: true },
            orderBy: { id: 'asc' },
          }),
          tx.branchSupplyMovement.findMany({
            where: { branchId },
            select: { row: true },
            orderBy: { id: 'asc' },
          }),
          tx.branchIncomingOrder.findMany({
            where: { branchId },
            select: { row: true },
            orderBy: { id: 'asc' },
          }),
          tx.branchPartner.findMany({
            where: { branchId },
            select: { row: true },
            orderBy: { id: 'asc' },
          }),
          tx.branchPartnerSettlement.findMany({
            where: { branchId },
            select: { row: true },
            orderBy: { id: 'asc' },
          }),
        ]);

        // El tema de la sucursal no es una proyección: es el último
        // `branch.theme_set` (la app se queda con el más reciente).
        const theme = await tx.event.findFirst({
          where: { branchId, type: 'branch.theme_set' },
          orderBy: { serverSeq: 'desc' },
          select: { payload: true },
        });

        // Nombres y contacto: lo vigente (el `branch.details_set` más nuevo
        // por `setAtUtc`, ya aplicado a la sucursal y la empresa).
        const branchRow = await tx.branch.findUnique({
          where: { id: branchId },
          include: { organization: true },
        });
        const details = branchRow?.detailsSetAt
          ? {
              businessName: branchRow.organization.name,
              branchName: branchRow.name,
              address: branchRow.address,
              phone: branchRow.phone,
              whatsapp: branchRow.whatsapp,
              instagram: branchRow.instagram,
              setAtUtc: branchRow.detailsSetAt.toISOString(),
            }
          : null;

        const tables = {
          categories: rowsOf(categories, 'category'),
          products: rowsOf(products, 'product'),
          modifier_groups: rowsOf(modifierGroups, 'modifier_group'),
          modifier_options: rowsOf(modifierOptions, 'modifier_option'),
          product_modifier_groups: rowsOf(productModifierGroups),
          supplies: rowsOf(supplies, 'supply'),
          users: rowsOf(users, 'user'),
          shifts: rowsOf(shifts),
          sales: rowsOf(sales),
          sale_items: rowsOf(saleItems),
          sale_item_modifiers: rowsOf(saleItemModifiers),
          payments: rowsOf(payments),
          cash_movements: rowsOf(cashMovements),
          supply_movements: rowsOf(supplyMovements),
          incoming_orders: rowsOf(incomingOrders),
          partners: rowsOf(partners),
          partner_settlements: rowsOf(partnerSettlements),
        };

        // Si hay eventos pero ninguna proyección, falta el backfill. Mejor
        // que el POS caiga al pull completo a que restaure una sucursal vacía.
        // Solo cuentan eventos que proyectan filas (no tema ni modo).
        const projectable =
          serverSeq > 0n &&
          (await tx.event.count({
            where: { branchId, type: { notIn: ['branch.theme_set', 'branch.details_set', 'device.mode_changed'] } },
          })) > 0;
        if (projectable && Object.values(tables).every((rows) => rows.length === 0)) {
          throw new HttpError(
            409,
            'snapshot_not_ready',
            'Las proyecciones de la sucursal aún no están listas',
          );
        }

        return {
          snapshotVersion: SNAPSHOT_VERSION,
          branchId,
          serverSeq: serverSeq.toString(),
          generatedAt: new Date().toISOString(),
          tables,
          branchTheme: theme?.payload ?? null,
          branchDetails: details,
        };
      },
      { isolationLevel: 'RepeatableRead' },
    );

    res.json(snapshot);
  });

  return router;
}
