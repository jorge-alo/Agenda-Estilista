import { randomBytes, randomUUID } from 'node:crypto';
import { after, afterEach, beforeEach } from 'node:test';
import type { QueryResult, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { pool } from '../../../config/db';
import { CredentialCipher } from '../../mercadopago/oauth/credentialCipher';
import { createMpOAuthStore } from '../../mercadopago/oauth/oauth.store';
import type { ExchangedOAuthGrant, MpEnvironment, OAuthContext } from '../../mercadopago/oauth/oauth.types';
import { buildOrderPayload, orderPayloadHash } from './orders.gateway';

export { pool };
export const cipher = new CredentialCipher('v1', new Map([['v1', randomBytes(32)]]));
export const adminStore = createMpOAuthStore(pool, cipher);
const locals: number[] = [], apps = new Set<string>();
export async function q<T extends QueryResult = RowDataPacket[]>(sql: string, args: unknown[] = []): Promise<T> {
  try { return (await pool.query<T>(sql, args))[0]; }
  catch (error: unknown) {
    const code = error && typeof error === 'object' && 'code' in error ? error.code : '';
    throw new Error(`LOCAL_FINANCIAL_FIXTURE_SQL_FAILED:${typeof code === 'string' && /^ER_[A-Z0-9_]+$/.test(code) ? code : 'UNKNOWN'}`);
  }
}
export function nextGrant(sellerId: string): ExchangedOAuthGrant {
  return { sellerId, accessToken: `fixture-access-${randomUUID()}`, refreshToken: `fixture-refresh-${randomUUID()}`,
    scopes: ['read','write','offline_access'], expiresInSeconds: 3600 };
}
const fixtureApplicationId = () => `6${BigInt(`0x${randomBytes(10).toString('hex')}`).toString()}`;

export async function bindFixtureScope(f: { ctx: Pick<OAuthContext, 'localId' | 'userId'> },
  applicationId = fixtureApplicationId(), environment: MpEnvironment = 'test', sellerId = '7712345') {
  apps.add(applicationId);
  const ctx: OAuthContext = { localId: f.ctx.localId, userId: f.ctx.userId, applicationId, environment };
  const [existing] = await q<RowDataPacket[]>(
    'SELECT credential_revision FROM mp_oauth_accounts WHERE application_id=? AND environment=? AND seller_id=?', [applicationId,environment,sellerId]);
  const grant = nextGrant(sellerId);
  const binding = await adminStore.saveVerifiedGrant(ctx, { ...grant, expectedRevision: Number(existing?.credential_revision ?? 0) });
  return { ctx, accountId: binding.accountId, bindingId: binding.id, grant,
    config: { clientId: applicationId, clientSecret: 'fixture-only', environment, frontendUrl: 'https://fixture.test' } };
}

export async function fixture(applicationId = fixtureApplicationId(), sellerId = '7712345') {
  const slug = `financial4-${randomUUID()}`;
  const local = await q<ResultSetHeader>("INSERT INTO locales(nombre,slug,business_type) VALUES (?,?,'PET_GROOMING')", [slug,slug]);
  locals.push(local.insertId);
  const user = await q<ResultSetHeader>("INSERT INTO usuarios(local_id,email,rol) VALUES (?,?,'admin')", [local.insertId,`${slug}@test.invalid`]);
  const client = await q<ResultSetHeader>("INSERT INTO clientes(local_id,nombre,telefono) VALUES (?,'Fixture','1123452000')", [local.insertId]);
  const pet = await q<ResultSetHeader>("INSERT INTO mascotas(local_id,nombre) VALUES (?,'Fixture')", [local.insertId]);
  const service = await q<ResultSetHeader>("INSERT INTO servicios(local_id,nombre,duracion,precio) VALUES (?,'Fixture',60,1)", [local.insertId]);
  const binding = await bindFixtureScope({ctx:{localId:local.insertId,userId:user.insertId}},applicationId,'test',sellerId);
  return { ...binding, slug, localId: local.insertId, clienteId: client.insertId, mascotaId: pet.insertId, servicioId: service.insertId };
}
export type Fixture = Awaited<ReturnType<typeof fixture>>;
/** Model a historical detach that predates 3C.1; unsafe detach is no longer a production operation. */
export async function seedDetachedHistory(f: Pick<Fixture,'bindingId'|'ctx'>) {
  const result=await q<ResultSetHeader>(`UPDATE mp_oauth_bindings SET disconnected_at=UTC_TIMESTAMP(3)
    WHERE id=? AND local_id=? AND application_id=? AND environment=? AND disconnected_at IS NULL`,
  [f.bindingId,f.ctx.localId,f.ctx.applicationId,f.ctx.environment]);
  if(result.affectedRows!==1)throw new Error('LOCAL_FINANCIAL_FIXTURE_BINDING_NOT_FOUND');
}
export async function operation(f: Fixture, seconds = 900) {
  const [time] = await q<RowDataPacket[]>(`SELECT
    DATE_FORMAT(TIMESTAMPADD(SECOND,?,UTC_TIMESTAMP(3)),'%Y-%m-%d %H:%i:%s.%f') AS created,
    DATE_FORMAT(TIMESTAMPADD(SECOND,?,UTC_TIMESTAMP(3)),'%Y-%m-%d %H:%i:%s.%f') AS expires`, [seconds-900,seconds]);
  const turno = await q<ResultSetHeader>(`INSERT INTO turnos(local_id,cliente_nombre,cliente_telefono,fecha,hora,hora_fin,mascota_id,cliente_id,
    servicio_id,servicio_nombre_snapshot,duracion_servicio_snapshot,alta_exigencia_snapshot,estado,pet_deposit_expires_at)
    VALUES (?,'Fixture','1123452000','2099-10-20','10:00','11:00',?,?,?,'Fixture',60,0,'pendiente_pago',?)`,
    [f.localId, f.mascotaId, f.clienteId, f.servicioId, time.expires]);
  const id = randomUUID(), key = randomUUID();
  const payload = buildOrderPayload({ operationId: id, amount: '1.00', frontendOrigin: f.config.frontendUrl, slug: f.slug });
  await q(`INSERT INTO pet_booking_operations(id,local_id,turno_id,cliente_original_id,request_key,request_payload_hash,
    deposit_required,amount,currency,created_at,updated_at,expires_at,application_id,environment,account_id,binding_id,
    seller_id,external_reference,mp_idempotency_key,order_payload,order_payload_hash,checkout_state)
    VALUES (?,?,?,?,?,?,1,'1.00','ARS',?,?,?,?,?,?,?,?,?,?,?,?,'prepared')`,
    [id,f.localId,turno.insertId,f.clienteId,randomUUID(),Buffer.alloc(32),time.created,time.created,time.expires,
      f.ctx.applicationId,f.ctx.environment,f.accountId,f.bindingId,f.grant.sellerId,id,key,payload,orderPayloadHash(payload)]);
  return { id, turnoId: turno.insertId, payload, key };
}
export type Operation = Awaited<ReturnType<typeof operation>>;
export function response(f: Fixture, op: {id:string}, overrides: Record<string, unknown> = {}) {
  return { id: `ORD_${op.id}`, type: 'online', user_id: f.grant.sellerId,
    integration_data: { application_id: f.ctx.applicationId }, external_reference: op.id,
    currency: 'ARS', total_amount: '1.00', status: 'created', status_detail: 'created',
    expiration_time: 'PT15M', checkout_url: `https://www.mercadopago.com.ar/checkout/v1/redirect?pref_id=${op.id}`,
    ...overrides };
}
export async function state(f: Fixture, op: {id:string}) {
  const [row] = await q<RowDataPacket[]>(`SELECT o.*,t.estado FROM pet_booking_operations o
    JOIN turnos t ON t.id=o.turno_id AND t.local_id=o.local_id WHERE o.id=? AND o.local_id=?`, [op.id,f.localId]);
  return row;
}
export function harness() {
  beforeEach(t => {
    if (!('mock' in t)) throw new Error('FINANCIAL_MOCK_UNAVAILABLE');
    t.mock.method(globalThis, 'fetch', async () => { throw new Error('REAL_NETWORK_FORBIDDEN'); });
  });
  afterEach(async () => {
    for (const app of apps) {
      await q('DELETE FROM mp_oauth_exchange_gates WHERE application_id=?', [app]);
      // Cascades only own append-only events; never disable audit triggers.
      await q('DELETE FROM mp_oauth_operations WHERE application_id=?', [app]);
    }
    for (const local of locals) {
      await q('DELETE FROM pet_booking_operations WHERE local_id=?', [local]);
      await q('DELETE FROM turnos WHERE local_id=?', [local]);
      await q('DELETE FROM servicios WHERE local_id=?', [local]);
      await q('DELETE FROM mascotas WHERE local_id=?', [local]);
      await q('DELETE FROM clientes WHERE local_id=?', [local]);
      await q('DELETE FROM usuarios WHERE local_id=?', [local]);
      await q('DELETE FROM locales WHERE id=?', [local]);
    }
    for (const app of apps) await q('DELETE FROM mp_oauth_accounts WHERE application_id=?', [app]);
    apps.clear(); locals.length = 0;
  });
  after(async () => { await pool.end(); });
}
