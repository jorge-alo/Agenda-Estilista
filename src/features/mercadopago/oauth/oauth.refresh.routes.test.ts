import assert from 'node:assert/strict';
import express from 'express';
import jwt from 'jsonwebtoken';
import { test } from 'node:test';
import { createMpOAuthController } from './oauth.controller';
import { createMpOAuthRouter } from './oauth.routes';
import type { OAuthContext } from './oauth.types';

test('3B HTTP: demand refresh requires admin JWT, derives tenant from JWT and never accepts/returns credentials', async () => {
  const previous = process.env.JWT_SECRET;
  process.env.JWT_SECRET = 'fixture-refresh-route-secret';
  const contexts: OAuthContext[] = [];
  const controller = createMpOAuthController({
    context: { applicationId: '123', environment: 'test' },
    refresh: async (ctx: OAuthContext) => { contexts.push(ctx); return { status: 'ready' }; },
    status: async () => ({ binding: null, credentialStatus: 'not_linked', pendingConfirmation: null,
      authorizationInProgress: false, legacyTokenConfigured: false }),
  } as unknown as Parameters<typeof createMpOAuthController>[0]);
  const app = express();
  app.use(express.json());
  app.use('/api/mercadopago/oauth', createMpOAuthRouter(controller));
  const server = app.listen(0, '127.0.0.1');
  try {
    await new Promise<void>(resolve => server.once('listening', resolve));
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const url = `http://127.0.0.1:${address.port}/api/mercadopago/oauth`;
    const headers = (rol: string) => ({ Authorization: `Bearer ${jwt.sign({ localId: 41, userId: 72, rol },
      process.env.JWT_SECRET!, { expiresIn: '5m' })}`, 'Content-Type': 'application/json' });
    assert.equal((await fetch(`${url}/refresh`, { method: 'POST' })).status, 401);
    assert.equal((await fetch(`${url}/refresh`, { method: 'POST', headers: headers('estilista') })).status, 403);
    for (const body of [{ localId: 99 }, { operationId: 'forged' }, { sellerId: 'other' },
      { accessToken: 'fixture-secret' }, { refreshToken: 'fixture-secret' }, []]) {
      const response = await fetch(`${url}/refresh`, { method: 'POST', headers: headers('admin'), body: JSON.stringify(body) });
      assert.equal(response.status, 400);
      assert.ok(!(await response.text()).includes('fixture-secret'));
    }
    const response = await fetch(`${url}/refresh?local_id=99`, { method: 'POST', headers: headers('admin') });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await response.json(), { status: 'ready' });
    assert.deepEqual(contexts, [{ localId: 41, userId: 72, applicationId: '123', environment: 'test' }]);
    const status = await fetch(`${url}/status`, { headers: headers('admin') });
    assert.equal((await status.json() as { credentialStatus: string }).credentialStatus, 'not_linked');
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    if (previous === undefined) delete process.env.JWT_SECRET; else process.env.JWT_SECRET = previous;
  }
});
