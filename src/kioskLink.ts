import { randomBytes } from 'node:crypto';

import type { KioskLink } from '../generated/prisma/client.js';

import type { Db } from './db.js';
import { nextFolioPrefix } from './pairing.js';
import type { Tx } from './sync/rules.js';
import { newDeviceToken, sha256 } from './tokens.js';

/// Nombre del dispositivo que firma los pedidos del enlace (no es un equipo
/// de la sucursal: no cuenta para el límite del plan ni aparece en Dispositivos).
export const KIOSK_LINK_DEVICE_NAME = 'Enlace web';

/// Token público del enlace: 24 bytes aleatorios, base64url (32 caracteres).
export const newKioskLinkToken = (): string => randomBytes(24).toString('base64url');

/// Enlace de la sucursal, creándolo (apagado) con su dispositivo "Enlace web"
/// si todavía no existe. Bloquea la sucursal para no repetir la letra de folio.
export async function ensureKioskLink(
  tx: Tx,
  organizationId: string,
  branchId: string,
): Promise<KioskLink> {
  const existing = await tx.kioskLink.findUnique({ where: { branchId } });
  if (existing) return existing;

  await tx.$queryRaw`SELECT id FROM branches WHERE id = ${branchId}::uuid FOR UPDATE`;
  const again = await tx.kioskLink.findUnique({ where: { branchId } });
  if (again) return again;

  const device = await tx.device.create({
    data: {
      organizationId,
      branchId,
      name: KIOSK_LINK_DEVICE_NAME,
      mode: 'kiosk',
      folioPrefix: await nextFolioPrefix(tx, branchId),
      // Hash de un token que nadie recibe: el dispositivo no se empareja.
      tokenHash: sha256(newDeviceToken()),
    },
  });
  return tx.kioskLink.create({
    data: {
      organizationId,
      branchId,
      token: newKioskLinkToken(),
      enabled: false,
      deviceId: device.id,
    },
  });
}

/// Estado que ve la app: sin el token en claro salvo en la URL.
export function kioskLinkState(
  link: KioskLink | null,
  publicLinkBaseUrl: string,
): { enabled: boolean; url: string | null; rotatedAt: string | null } {
  if (!link) return { enabled: false, url: null, rotatedAt: null };
  return {
    enabled: link.enabled,
    url: `${publicLinkBaseUrl}/pedir/${link.token}`,
    rotatedAt: link.rotatedAt?.toISOString() ?? null,
  };
}

/// Lectura sin crear nada (para el GET de la app).
export const findKioskLink = (db: Db | Tx, branchId: string) =>
  db.kioskLink.findUnique({ where: { branchId } });
