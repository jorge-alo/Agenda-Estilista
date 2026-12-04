/** Opt-in terminal probe. Importing this module does not open files, DB or network. No dotenv. */
import { randomUUID } from 'node:crypto';
import { mkdir, open } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { createPool, type Pool } from 'mysql2/promise';
import { credentialCipherFromEnvironment } from '../features/mercadopago/oauth/credentialCipher';
import { localOAuthDatabaseConfigured } from '../features/mercadopago/oauth/oauth.config';
import { validMpId } from '../features/mercadopago/oauth/oauth.types';
import { AUTHORIZATION_A, AUTHORIZATION_DECLINED_PAYMENT_RECOVERY, AUTHORIZATION_PREVIOUS_ORDER_RECOVERY,
  AUTHORIZATION_BALANCE_PAYMENT_RECOVERY, AUTHORIZATION_NO_RETURN_URLS_RECOVERY, AUTHORIZATION_RECOVERY,
  AUTHORIZATION_TEST_PAYMENT,
  AUTHORIZATION_VISUAL, createOAuthOrderProbe, createOAuthOrderRecovery, BALANCE_PAYMENT_ORDER,
  DECLINED_PAYMENT_ORDER, NO_RETURN_URLS_ORDER, PREVIOUS_ORDER, RECOVERY_ORDER } from './mp-oauth-order-probe.core';
import { readProbeAccess } from './mp-oauth-order-probe.store';

export function probeEnvironmentAllowed(env: Readonly<Record<string, string | undefined>>): boolean {
  return localOAuthDatabaseConfigured(env) && env.MP_DEPOSITS_LOCAL_SANDBOX === 'true'
    && env.MP_DEPOSITS_ENVIRONMENT === 'production' && validMpId(env.MP_DEPOSITS_CLIENT_ID)
    && !!env.DB_USER && env.DB_PASSWORD !== undefined
    && ['PET_FINANCIAL_LOCAL_EXECUTION_ENABLED', 'PET_FINANCIAL_LOCAL_QUERY_ENABLED',
      'PET_FINANCIAL_RECONCILIATION_ENABLED', 'PET_FINANCIAL_PILOT_CREATION_ENABLED']
      .every(key => env[key] === undefined || env[key] === 'false');
}

async function main() {
  const mode = process.argv[2];
  const recovery = mode === '--recover-order';
  const withoutReturnUrls = mode === '--run-paid-test-no-return-urls';
  const paidTest = mode === '--run-paid-test' || withoutReturnUrls;
  const recoveryOrderId = recovery ? process.argv[3] : undefined;
  const recoveryOrder = recoveryOrderId === RECOVERY_ORDER.id ? RECOVERY_ORDER
    : recoveryOrderId === PREVIOUS_ORDER.id ? PREVIOUS_ORDER
      : recoveryOrderId === DECLINED_PAYMENT_ORDER.id ? DECLINED_PAYMENT_ORDER
        : recoveryOrderId === BALANCE_PAYMENT_ORDER.id ? BALANCE_PAYMENT_ORDER
          : recoveryOrderId === NO_RETURN_URLS_ORDER.id ? NO_RETURN_URLS_ORDER : undefined;
  const recoveryAuthorization = recoveryOrderId === PREVIOUS_ORDER.id ? AUTHORIZATION_PREVIOUS_ORDER_RECOVERY
    : recoveryOrderId === DECLINED_PAYMENT_ORDER.id ? AUTHORIZATION_DECLINED_PAYMENT_RECOVERY
      : recoveryOrderId === BALANCE_PAYMENT_ORDER.id ? AUTHORIZATION_BALANCE_PAYMENT_RECOVERY
        : recoveryOrderId === NO_RETURN_URLS_ORDER.id ? AUTHORIZATION_NO_RETURN_URLS_RECOVERY : AUTHORIZATION_RECOVERY;
  if (process.argv.length !== (recovery ? 4 : 3) || (!recovery && mode !== '--run-a' && !paidTest)
    || (recovery && !recoveryOrder) || !process.stdin.isTTY || !process.stdout.isTTY
    || !probeEnvironmentAllowed(process.env)) throw new Error('PROBE_NOT_AUTHORIZED');
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  let pool: Pool | undefined, probe: ReturnType<typeof createOAuthOrderProbe> | undefined,
    recoveryProbe: ReturnType<typeof createOAuthOrderRecovery> | undefined;
  const signal = AbortSignal.timeout(20 * 60_000);
  const abort = () => { probe?.stop(); recoveryProbe?.stop(); };
  signal.addEventListener('abort', abort, { once: true });
  const question = (text: string) => terminal.question(text, { signal });
  const runId = randomUUID();
  try {
    const applicationId = await question('Application ID de AgendaOK-senias (confirmar en el panel): ');
    if (applicationId !== process.env.MP_DEPOSITS_CLIENT_ID) throw new Error('PROBE_APPLICATION_MISMATCH');
    const phrase = recovery ? `${recoveryAuthorization} ${runId}` : `${AUTHORIZATION_A} ${runId}`;
    process.stdout.write(recovery
      ? `Recuperación solo GET de ${recoveryOrder!.id}; identidad 1 GET, Order 1 GET; cero POST/búsqueda/cancelación/refund.\n`
        + `Se escribirá en una carpeta nueva, sin tocar la evidencia original. Gates deben permanecer OFF.\nPara autorizar esta recuperación escribí: ${phrase}\n`
      : `Solo OAuth vinculado; ${withoutReturnUrls ? 'pago de prueba sin URLs de retorno' : paidTest ? 'pago manual de prueba' : 'A visual sin payer.email'}. Máximo: /users/me 1, creación 1, GET de Order ${paidTest ? 1 : 2}, cancelación ${paidTest ? 0 : 1}.\n`
        + `Sin refresh ni refund automático. Vendedor, comprador y tarjeta exclusivamente de prueba. Gates deben permanecer OFF.\nPara autorizar esta ejecución escribí: ${phrase}\n`);
    if (await question('Autorización: ') !== phrase) throw new Error('PROBE_AUTHORIZATION_REQUIRED');
    const cipher = credentialCipherFromEnvironment(process.env);
    // Recovery writes to its own child directory, preserving the original A artifacts byte-for-byte.
    const directory = join('C:\\Users\\hp\\AppData\\Local\\Temp\\opencode',
      `${recovery ? 'mp-oauth-recovery' : 'mp-oauth-a'}-${runId}`);
    await mkdir(directory, { mode: 0o700 });
    let sequence = 0;
    const persist = async (event: Record<string, unknown>) => {
      const file = await open(join(directory, `${String(++sequence).padStart(3, '0')}.json`), 'wx', 0o600);
      try { await file.writeFile(JSON.stringify(event, null, 2), 'utf8'); await file.sync(); }
      finally { await file.close(); }
    };
    pool = createPool({ host: process.env.DB_HOST, port: 3307, database: 'agenda_db', user: process.env.DB_USER,
      password: process.env.DB_PASSWORD, connectionLimit: 2, connectTimeout: 5000, multipleStatements: false, timezone: 'Z' });
    const loadAccess = async () => {
      if (!probeEnvironmentAllowed(process.env)) throw new Error('PROBE_GATES_NOT_OFF');
      return readProbeAccess(pool!, cipher, applicationId);
    };
    process.stdout.write(`Evidencia sanitizada: ${directory}\n`);
    if (recovery) {
      recoveryProbe = createOAuthOrderRecovery({ transport: fetch, persist, loadAccess,
        order: recoveryOrder!, authorization: recoveryAuthorization });
      await recoveryProbe.authorize(recoveryAuthorization);
      process.stdout.write('Vendedor de prueba verificado. Se consultará únicamente el ID fijado mediante GET.\n');
      const outcome = await recoveryProbe.reconcile();
      process.stdout.write(`Conciliación GET-only: ${outcome}. Evidencia nueva en ${directory}\n`);
    } else {
      probe = createOAuthOrderProbe({ transport: fetch, persist, loadAccess,
        scenario: withoutReturnUrls ? 'A_NO_RETURN_URLS' : 'A' });
      await probe.authorize(AUTHORIZATION_A);
      process.stdout.write('Vendedor verificado remotamente: 3879746772 / MLA / test_user.\n');
      if (paidTest && await question('Escribí ORDER ANTERIOR TERMINAL CONFIRMADA solo tras verificar por GET-only un estado terminal de la Order anterior: ')
        !== 'ORDER ANTERIOR TERMINAL CONFIRMADA') {
        process.stdout.write('Sin confirmación terminal de la Order anterior, no se crea otra Order.\n'); return;
      }
      if (await question('Crear la única Order A sin payer.email: escribir CREAR A: ') !== 'CREAR A') return;
      const creation = await probe.create();
      if (!creation.visualAllowed) {
        process.stdout.write(`Checkout no expuesto; revisión manual requerida (${creation.reason}). No reintentar creación.\n`);
        return;
      }
      if (paidTest) {
        const paymentPhrase = `${AUTHORIZATION_TEST_PAYMENT} ${runId} COMPRADOR Y TARJETA TEST`;
        process.stdout.write(`Order creada; evidencia financiera previa: ${creation.financialEvidence}.\n`
          + 'Pago manual en ventana privada como invitado, exclusivamente con comprador y tarjeta de prueba. No ingreses datos reales.\n'
          + `Para autorizar una sola exposición de Checkout escribí: ${paymentPhrase}\n`);
        if (await question('Autorización de pago de prueba: ') !== paymentPhrase) {
          process.stdout.write('Checkout no expuesto; la Order queda pendiente de revisión. No reintentar creación.\n'); return;
        }
        const checkout = await probe.authorizeTestPayment(AUTHORIZATION_TEST_PAYMENT);
        process.stdout.write(`Abrir Checkout para un único pago con datos de prueba:\n${checkout}\n`
          + 'No capturar ni registrar datos de tarjeta, correo o credenciales. No uses datos reales.\n');
        if (await question('Después de que Checkout confirme aprobación, escribí PAGO DE PRUEBA APROBADO: ')
          !== 'PAGO DE PRUEBA APROBADO') {
          process.stdout.write('Sin confirmación de aprobación, no se consulta ni cancela. Revisar la Order por procedimiento GET-only autorizado.\n'); return;
        }
        const outcome = await probe.reconcileApprovedTestPayment();
        process.stdout.write(`Resultado GET-only: ${outcome}. La respuesta sanitizada quedó en ${directory}; no se canceló ni reembolsó.\n`);
      } else {
        const visualPhrase = `${AUTHORIZATION_VISUAL} ${runId} NO PAGAR`;
        process.stdout.write(`Order con identidad validada. Evidencia financiera: ${creation.financialEvidence}; campos ausentes no son cero.\n`
          + 'Inspección solo visual: ventana privada nueva, como invitado y sin autenticación previa. No pagar.\n'
          + `Para autorizar la exposición temporal de la URL escribí: ${visualPhrase}\n`);
        if (await question('Autorización visual: ') === visualPhrase) {
          const checkout = await probe.authorizeVisualInspection(AUTHORIZATION_VISUAL);
          process.stdout.write(`Abrir solo para observar el email preestablecido/editabilidad; no ingresar ni enviar pago:\n${checkout}\n`
            + 'No grabar terminal, URL/barra del navegador, credenciales ni tarjeta. Capturar solo el contenido de Checkout con datos de prueba.\n');
          await question('Cerrar la ventana privada sin pagar. Enter para conciliación estricta: ');
        } else {
          process.stdout.write('URL no expuesta. No se autorizó la inspección visual.\n');
        }
        await probe.reconcileAndClose();
        process.stdout.write('Consultar evidencia: cierre solo si unpaid() completo; campos ausentes permanecen en revisión. B no está implementada.\n');
      }
    }
  } finally {
    signal.removeEventListener('abort', abort); probe?.stop(); recoveryProbe?.stop(); terminal.close(); await pool?.end();
  }
}

if (require.main === module) void main().catch(() => {
  // Never print the exception, SQL, transport details, token, keyring or raw provider profile.
  process.stderr.write('PROBE_STOPPED: evidencia disponible puede ser incompleta; no reintentar creación. Si hubo POST, revisar cierre pendiente.\n');
  process.exitCode = 1;
});
