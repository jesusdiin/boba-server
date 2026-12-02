import { Router, type RequestHandler } from 'express';
import type { Logger } from 'pino';
import { z } from 'zod';

import type { Db } from '../db.js';
import { HttpError } from '../errors.js';
import type { Mailer } from '../mail/mailer.js';
import { MemoryThrottle, type Throttle } from '../throttle.js';

export const ACCESS_DEVICES = ['android', 'ipad', 'iphone'] as const;
export const ACCESS_STATUSES = ['new', 'invited', 'discarded'] as const;

const text = (max: number) => z.string().trim().min(1).max(max);

const NewRequest = z.object({
  name: text(80),
  email: z.string().trim().toLowerCase().email().max(160),
  whatsapp: z
    .string()
    .trim()
    .max(30)
    .regex(/^[+\d\s()-]*$/, 'Solo números')
    .optional()
    .transform((v) => (v ? v : undefined)),
  business: text(80),
  city: text(80),
  device: z.enum(ACCESS_DEVICES),
  /// Campo oculto: solo un bot lo llena.
  website: z.string().max(200).optional(),
});

const deviceLabel: Record<(typeof ACCESS_DEVICES)[number], string> = {
  android: 'Android',
  ipad: 'iPad',
  iphone: 'iPhone',
};

/// CORS sin cookies para la landing: solo sus orígenes pueden mandar el
/// formulario desde el navegador.
export const landingCors =
  (allowed: readonly string[]): RequestHandler =>
  (req, res, next) => {
    const origin = req.header('origin');
    const ok = origin !== undefined && allowed.includes(origin);
    if (ok) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
    }
    if (req.method === 'OPTIONS') {
      if (!ok) throw new HttpError(403, 'origin_forbidden', 'Origen no permitido');
      res.setHeader('Access-Control-Allow-Methods', 'POST,OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'content-type');
      res.setHeader('Access-Control-Max-Age', '600');
      res.status(204).end();
      return;
    }
    if (origin !== undefined && !ok) {
      throw new HttpError(403, 'origin_forbidden', 'Origen no permitido');
    }
    next();
  };

export interface AccessConfig {
  mailer: Mailer;
  logger: Logger;
  /// A quién avisar de cada solicitud.
  notifyEmail: string;
  /// Solicitudes por IP (5 por hora por defecto).
  throttle?: Throttle;
}

/// `POST /v1/access-requests`: solicitud de acceso anticipado (público). Se
/// guarda primero y luego se avisa por correo; si el correo falla, la
/// solicitud ya quedó.
export function accessRouter(
  db: Db,
  { mailer, logger, notifyEmail, throttle = new MemoryThrottle(5, 60 * 60 * 1000) }: AccessConfig,
): Router {
  const router = Router();

  router.post('/', async (req, res) => {
    const ip = req.ip ?? 'unknown';
    await throttle.ensureAllowed(ip);
    const body = NewRequest.parse(req.body);
    if (body.website) {
      res.status(204).end();
      return;
    }
    await throttle.recordFailure(ip);
    const data = {
      name: body.name,
      whatsapp: body.whatsapp ?? null,
      business: body.business,
      city: body.city,
      device: body.device,
      userAgent: req.header('user-agent')?.slice(0, 300) ?? null,
    };
    const existing = await db.accessRequest.findUnique({ where: { email: body.email } });
    const saved = await db.accessRequest.upsert({
      where: { email: body.email },
      create: { email: body.email, ...data },
      update: data,
    });

    try {
      await mailer.send({
        to: notifyEmail,
        subject: `${existing ? 'Solicitud actualizada' : 'Nueva solicitud'} de acceso: ${body.business}`,
        text: [
          `${body.name} pidió acceso a la beta de Boba & Coffee POS.`,
          '',
          `Correo (Google): ${body.email}`,
          `WhatsApp: ${body.whatsapp ?? '—'}`,
          `Cafetería: ${body.business}`,
          `Ciudad: ${body.city}`,
          `Equipo: ${deviceLabel[body.device]}`,
          '',
          body.device === 'android'
            ? 'Para invitarlo, agrega el correo a la lista de testers en Play Console.'
            : 'Usa iPad o iPhone: avísale cuando haya versión para iOS.',
        ].join('\n'),
      });
    } catch (err) {
      logger.warn({ err, requestId: saved.id }, 'aviso de solicitud de acceso sin enviar');
    }

    res.status(existing ? 200 : 201).json({ id: saved.id, device: saved.device });
  });

  return router;
}
