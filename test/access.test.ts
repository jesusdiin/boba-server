import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';

import { LANDING_ORIGIN, PANEL_ORIGIN, setupTestApp } from './helpers.js';

const form = (extra: Record<string, unknown> = {}) => ({
  name: 'Sofía Ruiz',
  email: 'Sofia.Ruiz@Gmail.com',
  whatsapp: '+52 954 000 0000',
  business: 'Café Lunar',
  city: 'Oaxaca',
  device: 'android',
  ...extra,
});

const send = (app: Parameters<typeof request>[0], body: object, origin = LANDING_ORIGIN) =>
  request(app).post('/v1/access-requests').set('origin', origin).send(body);

async function signedIn(t: ReturnType<typeof setupTestApp>) {
  const op = await t.admin().post('/operators', { email: 'ops@boba.test', name: 'Jesús' });
  const agent = request.agent(t.app);
  await agent
    .post('/v1/ops/login')
    .set('origin', PANEL_ORIGIN)
    .send({ email: 'ops@boba.test', password: op.body.password });
  return agent;
}

describe('solicitudes de acceso anticipado (/v1/access-requests)', () => {
  const t = setupTestApp();

  it('guarda la solicitud y avisa por correo', async () => {
    const res = await send(t.app, form());
    expect(res.status).toBe(201);
    expect(res.headers['access-control-allow-origin']).toBe(LANDING_ORIGIN);

    const row = await t.db.accessRequest.findUniqueOrThrow({
      where: { email: 'sofia.ruiz@gmail.com' },
    });
    expect(row).toMatchObject({ business: 'Café Lunar', device: 'android', status: 'new' });

    expect(t.mailer.sent).toHaveLength(1);
    expect(t.mailer.sent[0]!.to).toBe('avisos@boba.test');
    expect(t.mailer.sent[0]!.subject).toContain('Nueva solicitud');
    expect(t.mailer.sent[0]!.text).toContain('sofia.ruiz@gmail.com');
    expect(t.mailer.sent[0]!.text).toContain('Play Console');
  });

  it('el mismo correo actualiza en lugar de duplicar', async () => {
    await send(t.app, form());
    const again = await send(t.app, form({ city: 'CDMX', whatsapp: '' }));
    expect(again.status).toBe(200);
    const rows = await t.db.accessRequest.findMany();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ city: 'CDMX', whatsapp: null });
    expect(t.mailer.sent[1]!.subject).toContain('actualizada');
  });

  it('valida los campos', async () => {
    for (const bad of [
      form({ email: 'no-es-correo' }),
      form({ name: '  ' }),
      form({ device: 'windows' }),
      form({ whatsapp: 'llámame' }),
      form({ business: 'x'.repeat(81) }),
    ]) {
      expect((await send(t.app, bad)).status).toBe(400);
    }
    expect(await t.db.accessRequest.count()).toBe(0);
  });

  it('un bot que llena el campo oculto no se guarda', async () => {
    const res = await send(t.app, form({ website: 'http://spam.test' }));
    expect(res.status).toBe(204);
    expect(await t.db.accessRequest.count()).toBe(0);
    expect(t.mailer.sent).toHaveLength(0);
  });

  it('si el correo falla, la solicitud queda guardada', async () => {
    vi.spyOn(t.mailer, 'send').mockRejectedValueOnce(new Error('smtp caído'));
    const res = await send(t.app, form());
    expect(res.status).toBe(201);
    expect(await t.db.accessRequest.count()).toBe(1);
  });

  it('otro origen no puede mandar el formulario desde el navegador', async () => {
    const res = await send(t.app, form(), 'https://otro.test');
    expect(res.status).toBe(403);
    const preflight = await request(t.app)
      .options('/v1/access-requests')
      .set('origin', LANDING_ORIGIN);
    expect(preflight.status).toBe(204);
    expect(preflight.headers['access-control-allow-methods']).toContain('POST');
  });

  it('el panel lista las solicitudes y marca quién ya fue invitado', async () => {
    await send(t.app, form());
    await send(t.app, form({ email: 'luis@gmail.com', device: 'ipad' }));
    const agent = await signedIn(t);

    const list = await agent.get('/v1/ops/access-requests').set('origin', PANEL_ORIGIN);
    expect(list.status).toBe(200);
    expect(list.body.requests.map((r: { email: string }) => r.email)).toEqual([
      'luis@gmail.com',
      'sofia.ruiz@gmail.com',
    ]);

    const id = list.body.requests[1].id as string;
    const patched = await agent
      .patch(`/v1/ops/access-requests/${id}`)
      .set('origin', PANEL_ORIGIN)
      .send({ status: 'invited' });
    expect(patched.status).toBe(200);
    expect(patched.body.status).toBe('invited');

    const fresh = await agent
      .get('/v1/ops/access-requests?status=new')
      .set('origin', PANEL_ORIGIN);
    expect(fresh.body.requests).toHaveLength(1);

    // Sin sesión del panel, no.
    expect((await request(t.app).get('/v1/ops/access-requests')).status).toBe(401);
  });
});

describe('freno de solicitudes de acceso', () => {
  const t = setupTestApp({ accessRequests: 2 });

  it('después del límite por IP responde 429', async () => {
    expect((await send(t.app, form({ email: 'a@gmail.com' }))).status).toBe(201);
    expect((await send(t.app, form({ email: 'b@gmail.com' }))).status).toBe(201);
    expect((await send(t.app, form({ email: 'c@gmail.com' }))).status).toBe(429);
  });
});
