import { Router } from 'express';
import { z } from 'zod';

import { requireDevice } from '../auth/deviceAuth.js';
import type { Db } from '../db.js';
import {
  findKioskLink,
  ensureKioskLink,
  kioskLinkState,
  newKioskLinkToken,
} from '../kioskLink.js';
import { requireBranchAdmin } from './branch.js';

const setBody = z.object({ enabled: z.boolean() });

/// Enlace público del kiosco, administrado desde Ajustes. Lo usa un admin
/// (`manageUsers`) de la sucursal del token; lo monta `app.ts` antes de
/// `/v1/branch`, que exige `manageDevices`.
export function kioskLinkAdminRouter(
  db: Db,
  { publicLinkBaseUrl }: { publicLinkBaseUrl: string },
): Router {
  const router = Router();

  router.use(async (req, _res, next) => {
    await requireBranchAdmin(
      db,
      requireDevice(req.device),
      req.header('x-boba-user'),
      'manageUsers',
    );
    next();
  });

  router.get('/', async (req, res) => {
    const device = requireDevice(req.device);
    const link = await findKioskLink(db, device.branchId);
    res.json(kioskLinkState(link, publicLinkBaseUrl));
  });

  router.put('/', async (req, res) => {
    const device = requireDevice(req.device);
    const body = setBody.parse(req.body);
    const link = await db.$transaction(async (tx) => {
      const current = await ensureKioskLink(tx, device.organizationId, device.branchId);
      return tx.kioskLink.update({
        where: { id: current.id },
        data: { enabled: body.enabled },
      });
    });
    res.json(kioskLinkState(link, publicLinkBaseUrl));
  });

  router.post('/rotate', async (req, res) => {
    const device = requireDevice(req.device);
    const link = await db.$transaction(async (tx) => {
      const current = await ensureKioskLink(tx, device.organizationId, device.branchId);
      return tx.kioskLink.update({
        where: { id: current.id },
        data: { token: newKioskLinkToken(), rotatedAt: new Date() },
      });
    });
    res.json(kioskLinkState(link, publicLinkBaseUrl));
  });

  return router;
}
