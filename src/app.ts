import express, { type Express } from 'express';
import { pinoHttp } from 'pino-http';
import type { Logger } from 'pino';

import { adminAuth } from './auth/adminAuth.js';
import { deviceAuth, requireActivePlan } from './auth/deviceAuth.js';
import type { Db } from './db.js';
import { errorHandler, notFound } from './errors.js';
import { noopNotifier, type BranchNotifier } from './realtime/branchNotifier.js';
import { ConsoleMailer, type Mailer } from './mail/mailer.js';
import { accountRouter } from './routes/account.js';
import { adminRouter } from './routes/admin.js';
import { couponsRouter } from './routes/coupons.js';
import {
  billingDeviceRouter,
  billingWebhookRouter,
  type BillingConfig,
} from './routes/billing.js';
import { opsCors } from './auth/operatorAuth.js';
import type { Prices } from './ops/stats.js';
import { accessRouter, landingCors } from './routes/access.js';
import { opsRouter } from './routes/ops.js';
import { orgRouter } from './routes/org.js';
import { branchRouter } from './routes/branch.js';
import { kioskLinkAdminRouter } from './routes/kioskLink.js';
import { kioskLinkPublicRouter } from './routes/kioskLinkPublic.js';
import { devicesRouter } from './routes/devices.js';
import { MemoryThrottle, type Throttle } from './throttle.js';
import { mediaRouter } from './routes/media.js';
import type { PushSender } from './push/sender.js';
import { pushRouter } from './routes/push.js';
import { signupRouter } from './routes/signup.js';
import { snapshotRouter } from './routes/snapshot.js';
import { syncRouter } from './routes/sync.js';

export interface AppDeps {
  db: Db;
  adminApiKey: string;
  logger: Logger;
  pairingThrottle?: Throttle;
  /// Avisos de tiempo real tras cada push aceptado (sin él, no-op).
  notifier?: BranchNotifier;
  /// Registro de negocios desde la app (`POST /v1/signup`).
  signupEnabled?: boolean;
  signupThrottle?: Throttle;
  /// Origen público de la API: con él se arma la URL del enlace del kiosco.
  publicLinkBaseUrl?: string;
  /// Freno de peticiones del enlace público del kiosco (por IP).
  kioskLinkThrottle?: Throttle;
  /// Pedidos del enlace por IP: 10 por hora por defecto.
  kioskOrderThrottle?: Throttle;
  /// Cobro en la app (RevenueCat); sin él, `/v1/billing/*` responde 503.
  billing?: BillingConfig;
  /// Rechazar cambios de usuarios/catálogo sin actor (`REQUIRE_EVENT_ACTOR`).
  requireEventActor?: boolean;
  /// Panel del operador: orígenes con CORS y precios para el MRR.
  ops?: { origins?: string[]; prices?: Prices; throttle?: Throttle; push?: PushSender };
  /// Registros de instalaciones para push por IP (`PUT /v1/push/token`).
  pushThrottle?: Throttle;
  /// Correos de la cuenta del Dueño; sin él, van al log (desarrollo).
  mailer?: Mailer;
  /// Envíos de códigos por usuario (pruebas).
  accountThrottle?: Throttle;
  /// Cupones inexistentes por equipo (pruebas).
  couponThrottle?: Throttle;
  /// Formulario de acceso anticipado de la landing: sus orígenes (CORS), a
  /// quién avisar y el freno por IP.
  access?: { origins?: string[]; notifyEmail?: string; throttle?: Throttle };
  /// `app.set('trust proxy', …)`: de quién se cree `X-Forwarded-For`.
  trustProxy?: string | number | boolean;
}

/// Headers con credenciales: se registran como `[Redacted]`.
export const REDACTED_HEADERS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["x-admin-key"]',
  'res.headers["set-cookie"]',
];

/// App Express sin `listen` (los tests la usan con supertest).
export function createApp({
  db,
  adminApiKey,
  logger,
  pairingThrottle,
  notifier = noopNotifier,
  signupEnabled = true,
  signupThrottle,
  publicLinkBaseUrl = 'https://boba.diino.mx',
  kioskLinkThrottle = new MemoryThrottle(300, 15 * 60 * 1000),
  kioskOrderThrottle = new MemoryThrottle(10, 60 * 60 * 1000),
  billing = {},
  requireEventActor = false,
  ops = {},
  mailer,
  accountThrottle,
  couponThrottle,
  trustProxy = false,
  pushThrottle,
  access = {},
}: AppDeps): Express {
  const app = express();
  // Detrás de nginx: la IP real del cliente (frenos por IP).
  app.set('trust proxy', trustProxy);
  app.disable('x-powered-by');
  // Nunca al log: tokens de equipo, cookie del panel ni la llave admin.
  app.use(pinoHttp({ logger: logger.child({}, { redact: REDACTED_HEADERS }) }));
  app.use(express.json({ limit: '5mb' }));

  app.get('/healthz', async (_req, res) => {
    await db.$queryRaw`SELECT 1`;
    res.json({ ok: true });
  });

  app.use('/v1/admin', adminAuth(adminApiKey), adminRouter(db, notifier));
  // Panel del operador (boba_admin, otro origen): CORS con cookie de sesión.
  app.use(
    '/v1/ops',
    opsCors(ops.origins ?? []),
    opsRouter(db, notifier, {
      prices: ops.prices ?? { pro: 14900, max: 34900 },
      throttle: ops.throttle,
      push: ops.push,
    }),
  );
  app.use('/v1/devices', devicesRouter(db, pairingThrottle));
  // Público: también se registran las instalaciones sin nube.
  app.use('/v1/push', pushRouter(db, pushThrottle));
  // Público: el formulario de acceso anticipado de la landing.
  app.use(
    '/v1/access-requests',
    landingCors(access.origins ?? []),
    accessRouter(db, {
      mailer: mailer ?? new ConsoleMailer(logger),
      logger,
      notifyEmail: access.notifyEmail ?? 'bobapos@diino.mx',
      throttle: access.throttle,
    }),
  );
  app.use(
    '/v1/signup',
    signupRouter(db, { enabled: signupEnabled, throttle: signupThrottle }),
  );
  // Plan vencido: la nube se pausa (402), pero `/v1/branch` sigue abierto
  // para poder revocar equipos y ajustarse al límite.
  app.use(
    '/v1/sync',
    deviceAuth(db),
    requireActivePlan,
    syncRouter(db, notifier, { requireActor: requireEventActor }, ops.push),
  );
  // Antes de `/v1/branch`: aquí basta `manageUsers`, no `manageDevices`.
  app.use(
    '/v1/branch/kiosk-link',
    deviceAuth(db),
    kioskLinkAdminRouter(db, { publicLinkBaseUrl }),
  );
  app.use('/v1/branch', deviceAuth(db), branchRouter(db, notifier));
  // La vista del cliente vive en la landing: solo su origen puede llamar.
  app.use(
    '/v1/kiosk-link',
    landingCors(access.origins ?? []),
    kioskLinkPublicRouter(db, {
      throttle: kioskLinkThrottle,
      orderThrottle: kioskOrderThrottle,
      notifier,
      push: ops?.push,
    }),
  );
  // Sin `requireActivePlan`: un plan vencido se reactiva con un código.
  app.use('/v1/coupons', deviceAuth(db), couponsRouter(db, couponThrottle, notifier));
  // Sin `requireActivePlan`: recuperar el PIN no depende del plan.
  app.use(
    '/v1/account',
    deviceAuth(db),
    accountRouter(db, {
      mailer: mailer ?? new ConsoleMailer(logger),
      sendThrottle: accountThrottle,
    }),
  );
  app.use('/v1/org', deviceAuth(db), requireActivePlan, orgRouter(db, notifier));
  app.use('/v1/billing', billingWebhookRouter(db, { ...billing, notifier }));
  app.use(
    '/v1/billing',
    deviceAuth(db),
    billingDeviceRouter(db, { ...billing, notifier }),
  );
  app.use('/v1/branches', deviceAuth(db), requireActivePlan, snapshotRouter(db));
  app.use('/v1/media', deviceAuth(db), requireActivePlan, mediaRouter(db));

  app.use(() => {
    throw notFound('Ruta no encontrada');
  });
  app.use(errorHandler);
  return app;
}
