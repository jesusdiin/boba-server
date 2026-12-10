import { Router } from 'express';
import { z } from 'zod';

import { requireDevice, type DeviceContext } from '../auth/deviceAuth.js';
import type { Db } from '../db.js';
import { HttpError, notFound } from '../errors.js';
import { createPairingCode, ensureCanAddDevice } from '../pairing.js';
import { noopNotifier, type BranchNotifier } from '../realtime/branchNotifier.js';
import { roleCan, type Permission } from '../sync/permissions.js';
import { stateOf } from '../sync/rules.js';

const conflictSelect = {
  id: true,
  kind: true,
  eventId: true,
  details: true,
  createdAt: true,
  reviewedAt: true,
  reviewedByUserId: true,
} as const;

const forbidden = (code: string, message: string) => new HttpError(403, code, message);

/// Administración de la sucursal desde la app: el dispositivo se autentica
/// con su token y el usuario de la sesión viaja en `X-Boba-User`; tiene que
/// ser admin **de la sucursal del token** (según los usuarios sincronizados).
export async function requireBranchAdmin(
  db: Db,
  device: DeviceContext,
  userId: string | undefined,
  permission: Permission = 'manageDevices',
): Promise<void> {
  if (device.mode === 'kiosk') {
    throw forbidden('kiosk_forbidden', 'Un kiosco no administra la sucursal');
  }
  const user = userId ? await stateOf(db, device.branchId, 'user', userId) : null;
  const row = user?.row as { isActive?: unknown } | null | undefined;
  if (!user || row?.isActive === false) {
    throw forbidden('unknown_user', 'Usuario desconocido o inactivo en la sucursal');
  }
  if (!roleCan(user.status ?? '', permission)) {
    throw forbidden(
      'forbidden',
      permission === 'manageOrganization'
        ? 'Solo el Dueño administra el negocio y sus sucursales'
        : `El rol ${user.status} no administra dispositivos`,
    );
  }
}

export function branchRouter(db: Db, notifier: BranchNotifier = noopNotifier): Router {
  const router = Router();

  router.use(async (req, _res, next) => {
    await requireBranchAdmin(db, requireDevice(req.device), req.header('x-boba-user'));
    next();
  });

  router.post('/pairing-codes', async (req, res) => {
    const device = requireDevice(req.device);
    // Antes de dar el código: que falle aquí y no al canjearlo en el otro equipo.
    await ensureCanAddDevice(db, device.organizationId);
    res.status(201).json(await createPairingCode(db, device.branchId));
  });

  router.get('/devices', async (req, res) => {
    const device = requireDevice(req.device);
    const devices = await db.device.findMany({
      // El "Enlace web" del kiosco no es un equipo que el admin administre.
      where: { branchId: device.branchId, kioskLink: { is: null } },
      orderBy: { createdAt: 'asc' },
      select: {
        id: true,
        name: true,
        mode: true,
        folioPrefix: true,
        lastSeenAt: true,
        revokedAt: true,
        createdAt: true,
      },
    });
    res.json({ devices });
  });

  router.post('/devices/:id/revoke', async (req, res) => {
    const self = requireDevice(req.device);
    const target = await db.device.findUnique({ where: { id: req.params.id } });
    if (!target || target.branchId !== self.branchId) {
      throw notFound('Dispositivo no encontrado');
    }
    if (target.id === self.id) {
      throw new HttpError(409, 'cannot_revoke_self', 'No puedes desconectar este dispositivo');
    }
    const revoked = await db.device.update({
      where: { id: target.id },
      data: { revokedAt: target.revokedAt ?? new Date() },
      select: { id: true, revokedAt: true },
    });
    notifier.disconnectDevice(target.id);
    res.json(revoked);
  });

  /// Conflictos que el servidor aceptó pero conviene revisar (doble cobro,
  /// cierre de turno descartado). Por defecto solo los pendientes.
  router.get('/conflicts', async (req, res) => {
    const device = requireDevice(req.device);
    const all = req.query.all === '1' || req.query.all === 'true';
    const where = { branchId: device.branchId };
    const [conflicts, pending] = await Promise.all([
      db.syncConflict.findMany({
        where: all ? where : { ...where, reviewedAt: null },
        orderBy: { createdAt: 'desc' },
        take: 50,
        select: conflictSelect,
      }),
      db.syncConflict.count({ where: { ...where, reviewedAt: null } }),
    ]);
    res.json({ conflicts, pending });
  });

  router.post('/conflicts/:id/review', async (req, res) => {
    const device = requireDevice(req.device);
    const id = z.uuid().safeParse(req.params.id);
    const target = id.success
      ? await db.syncConflict.findUnique({ where: { id: id.data } })
      : null;
    if (!target || target.branchId !== device.branchId) {
      throw notFound('Conflicto no encontrado');
    }
    const reviewed = target.reviewedAt
      ? target
      : await db.syncConflict.update({
          where: { id: target.id },
          data: { reviewedAt: new Date(), reviewedByUserId: req.header('x-boba-user') ?? null },
        });
    res.json({
      id: reviewed.id,
      reviewedAt: reviewed.reviewedAt,
      reviewedByUserId: reviewed.reviewedByUserId,
    });
  });

  return router;
}
