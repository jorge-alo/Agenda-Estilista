import assert from 'node:assert/strict';
import express from 'express';
import jwt from 'jsonwebtoken';
import { after, test } from 'node:test';
import type { Server } from 'node:http';
import { createMpOAuthController } from './oauth.controller';
import { createMpOAuthRouter } from './oauth.routes';
import type { OAuthContext } from './oauth.types';

const secret = 'oauth-router-test-secret-only';
const sentinels = { state: 'S'.repeat(43), code: 'provider-code-secret-123456' };
let server: Server | undefined;

function token(localId: number, userId: number, rol: string) {
  return jwt.sign({ localId, userId, rol }, secret, { expiresIn: '5m' });
}

test('OAuth HTTP routes: admin JWT owns context; body cannot select another tenant or identity', async t => {
  const previous = process.env.JWT_SECRET;
  process.env.JWT_SECRET = secret;
  t.after(() => { if (previous === undefined) delete process.env.JWT_SECRET; else process.env.JWT_SECRET = previous; });
  const received: Array<{ action: string; context?: OAuthContext; attemptId?: number }> = [];
  const service = {
    context: { applicationId: '123456789', environment: 'test' as const },
    start: async (context: OAuthContext) => { received.push({ action: 'start', context }); return { authorizationUrl: 'https://auth.mercadopago.com.ar/authorization' }; },
    status: async (context: OAuthContext, attemptId?: number) => { received.push({ action: 'status', context, attemptId }); return {
      binding: { id: 4, accountId: 555, applicationId: '123456789', environment: 'test' as const, sellerId: '9812345',
        credentialRevision: 19, connectedAt: '2030-01-01T00:00:00.000Z', disconnectedAt: null, expiresAt: '2030-07-01T00:00:00.000Z' },
      pendingConfirmation: null, authorizationInProgress: attemptId !== 92, legacyTokenConfigured: false,
    }; },
    confirm: async (context: OAuthContext, attemptId: number) => { received.push({ action: 'confirm', context, attemptId }); return {
      status: 'confirmed' as const, binding: { id: 4, accountId: 555, applicationId: '123456789', environment: 'test' as const,
        sellerId: '9812345', credentialRevision: 19, connectedAt: '2030-01-01T00:00:00.000Z', disconnectedAt: null,
        expiresAt: '2030-07-01T00:00:00.000Z' },
    }; },
    disconnect: async (context: OAuthContext) => { received.push({ action: 'disconnect', context }); return {
      id: 4, accountId: 555, applicationId: '123456789', environment: 'test' as const, sellerId: '9812345',
      credentialRevision: 19, connectedAt: '2030-01-01T00:00:00.000Z', disconnectedAt: '2030-02-01T00:00:00.000Z',
      expiresAt: '2030-07-01T00:00:00.000Z',
    }; },
    callback: async (input: { state?: string; code?: string; providerError?: string }) => {
      received.push({ action: 'callback' });
      return { redirectUrl: `https://app.example.test/admin?tab=configuracion&mp_oauth=confirmation&attempt_id=91` };
    },
  } as unknown as Parameters<typeof createMpOAuthController>[0];
  const app = express();
  app.use(express.json());
  app.use('/api/mercadopago/oauth', createMpOAuthRouter(createMpOAuthController(service)));
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server?.once('listening', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const base = `http://127.0.0.1:${address.port}/api/mercadopago/oauth`;

  const unauthorized = await fetch(`${base}/status`);
  assert.equal(unauthorized.status, 401);
  const stylist = await fetch(`${base}/status`, { headers: { Authorization: `Bearer ${token(41, 72, 'estilista')}` } });
  assert.equal(stylist.status, 403);

  const adminToken = token(41, 72, 'admin');
  const started = await fetch(`${base}/start`, { method: 'POST', headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ localId: 99, userId: 999, sellerId: '999', accessToken: 'forged' }) });
  assert.equal(started.status, 200);
  assert.deepEqual(received[0], { action: 'start', context: { localId: 41, userId: 72, applicationId: '123456789', environment: 'test' } });

  const status = await fetch(`${base}/status?attempt_id=91`, { headers: { Authorization: `Bearer ${adminToken}` } });
  assert.equal(status.status, 200);
  const statusBody = await status.json() as { binding: Record<string, unknown>; authorizationInProgress: boolean };
  assert.equal(statusBody.authorizationInProgress, true);
  assert.deepEqual(Object.keys(statusBody.binding).sort(), ['connectedAt', 'environment', 'expiresAt', 'sellerId']);
  assert.ok(!JSON.stringify(statusBody).includes('accountId') && !JSON.stringify(statusBody).includes('credentialRevision'));
  assert.equal(received[1].context?.localId, 41);
  assert.equal(received[1].attemptId, 91);

  const forgedConfirm = await fetch(`${base}/confirm`, { method: 'POST', headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ attemptId: 91, sellerId: '999', accessToken: 'forged' }) });
  assert.equal(forgedConfirm.status, 400);
  const confirmed = await fetch(`${base}/confirm`, { method: 'POST', headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ attemptId: 91 }) });
  assert.equal(confirmed.status, 200);
  const confirmationBody = await confirmed.json() as { binding: Record<string, unknown> };
  assert.deepEqual(Object.keys(confirmationBody.binding).sort(), ['connectedAt', 'environment', 'expiresAt', 'sellerId']);
  assert.ok(!JSON.stringify(confirmationBody).includes('accountId'));
  assert.equal(received[2].context?.userId, 72);
  assert.equal(received[2].attemptId, 91);

  const forgedDisconnect = await fetch(`${base}/binding`, { method: 'DELETE', headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ localId: 99, bindingId: 555 }) });
  assert.equal(forgedDisconnect.status, 400);
  const disconnected = await fetch(`${base}/binding`, { method: 'DELETE', headers: { Authorization: `Bearer ${adminToken}` } });
  assert.equal(disconnected.status, 200);
  assert.deepEqual(await disconnected.json(), { disconnected: true });
  assert.equal(received[3].context?.localId, 41);

  const callback = await fetch(`${base}/callback?code=${encodeURIComponent(sentinels.code)}&state=${sentinels.state}`, { redirect: 'manual' });
  assert.equal(callback.status, 303);
  assert.equal(received[4].action, 'callback');
  const location = callback.headers.get('location') ?? '';
  assert.ok(location.startsWith('https://app.example.test/admin?'));
  assert.ok(!location.includes(sentinels.code) && !location.includes(sentinels.state));
  const duplicated = await fetch(`${base}/callback?code=one&code=two&state=${sentinels.state}`);
  assert.equal(duplicated.status, 400);
  const idle = await fetch(`${base}/status?attempt_id=92`, { headers: { Authorization: `Bearer ${adminToken}` } });
  assert.equal((await idle.json() as { authorizationInProgress: boolean }).authorizationInProgress, false);
});

after(async () => {
  if (server?.listening) await new Promise<void>(resolve => server?.close(() => resolve()));
});
