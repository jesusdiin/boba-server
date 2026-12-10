import { z } from 'zod';

const Env = z.object({
  DATABASE_URL: z.string().min(1),
  ADMIN_API_KEY: z.string().min(8, 'ADMIN_API_KEY debe tener al menos 8 caracteres'),
  /// `false` cierra `POST /v1/signup` (alta de negocios desde la app).
  SIGNUP_ENABLED: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
  /// `true` rechaza (`actor_required`) los cambios de usuarios, catálogo e
  /// insumos que no dicen quién los hizo, salvo al arrancar una sucursal.
  /// Encender cuando todos los equipos tengan la app que manda el actor.
  REQUIRE_EVENT_ACTOR: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  /// Cobro en la app: llave secreta de la API de RevenueCat y el valor del
  /// header `Authorization` de su webhook. Sin ellas, `/v1/billing/*` → 503.
  REVENUECAT_SECRET_KEY: z.string().min(1).optional(),
  REVENUECAT_WEBHOOK_SECRET: z.string().min(16).optional(),
  /// Orígenes del panel del operador (boba_admin), separados por comas;
  /// CORS con cookies solo para ellos en `/v1/ops`.
  ADMIN_PANEL_ORIGIN: z
    .string()
    .default('')
    .transform((v) =>
      v
        .split(',')
        .map((o) => o.trim())
        .filter(Boolean),
    ),
  /// Orígenes de la landing (separados por comas) que pueden mandar el
  /// formulario de acceso anticipado (`POST /v1/access-requests`).
  LANDING_ORIGIN: z
    .string()
    .default('https://boba.diino.mx')
    .transform((v) =>
      v
        .split(',')
        .map((o) => o.trim())
        .filter(Boolean),
    ),
  /// Origen de la landing donde vive la vista del cliente (`/pedir/<token>`).
  /// Con él se arma la URL del enlace del kiosco que ve el admin en Ajustes.
  PUBLIC_LINK_BASE_URL: z
    .string()
    .url()
    .default('https://boba.diino.mx')
    .transform((v) => v.replace(/\/+$/, '')),
  /// A quién llega el aviso de cada solicitud de acceso.
  ACCESS_NOTIFY_EMAIL: z.string().email().default('bobapos@diino.mx'),
  /// Precio mensual por plan (centavos MXN) para el MRR estimado del panel.
  PLAN_PRICE_PRO_CENTS: z.coerce.number().int().min(0).default(14900),
  PLAN_PRICE_MAX_CENTS: z.coerce.number().int().min(0).default(34900),
  /// Correo saliente (códigos de la cuenta del Dueño). Sin `SMTP_HOST`, los
  /// correos van al log: solo para desarrollo.
  SMTP_HOST: z.string().min(1).optional(),
  SMTP_PORT: z.coerce.number().int().min(1).default(587),
  SMTP_USER: z.string().min(1).optional(),
  SMTP_PASS: z.string().optional(),
  MAIL_FROM: z.string().min(3).default('Boba POS <no-reply@diino.mx>'),
  /// Proxy del que se confía `X-Forwarded-For` (lo que acepta Express:
  /// `loopback`, un número de saltos, IPs, o `false`). Con nginx en el mismo
  /// equipo, `loopback`: así `req.ip` es la IP real del cliente.
  TRUST_PROXY: z
    .string()
    .default('loopback')
    .transform((v): string | number | boolean =>
      v === 'false' ? false : v === 'true' ? true : /^\d+$/.test(v) ? Number(v) : v,
    ),
  /// Avisos en tiempo real: `postgres` (LISTEN/NOTIFY, sirve con una o varias
  /// instancias) o `memory` (solo una instancia).
  REALTIME_BACKEND: z.enum(['postgres', 'memory']).default('postgres'),
  /// JSON de la cuenta de servicio de Firebase (notificaciones push). Sin él,
  /// el panel no puede mandar avisos (las instalaciones sí se registran).
  FIREBASE_SERVICE_ACCOUNT_FILE: z.string().min(1).optional(),
  PORT: z.coerce.number().int().min(0).default(4000),
  LOG_LEVEL: z
    .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
    .default('info'),
});

export type Env = z.infer<typeof Env>;

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  return Env.parse(source);
}
