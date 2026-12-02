import { credentialCipherFromEnvironment } from '../../mercadopago/oauth/credentialCipher';
import { localOAuthDatabaseConfigured, resolveMpOAuthRuntimeConfig } from '../../mercadopago/oauth/oauth.config';
import { validId, validMpId } from '../../mercadopago/oauth/oauth.types';

type Environment = Readonly<Record<string, string | undefined>>;
function configuredId(value: string | undefined) { return !!value && /^[1-9][0-9]*$/.test(value) && validId(Number(value)); }

/** Process environment only: no files, DB, stored-credential decryption or network. Output has no input values. */
export function inspectLocalFinancialConfiguration(env: Environment) {
  let oauth = false, keyring = false, https = false, cors = false;
  try { oauth = resolveMpOAuthRuntimeConfig(env).localSandbox === true; } catch { /* status only */ }
  try { credentialCipherFromEnvironment(env); keyring = true; } catch { /* status only */ }
  try {
    const url = new URL(env.FRONTEND_URL ?? '');
    https = url.protocol === 'https:' && url.origin === env.FRONTEND_URL && ['localhost','127.0.0.1','[::1]'].includes(url.hostname);
    cors = !!env.CORS_ORIGINS?.split(',').map(origin => origin.trim()).includes(url.origin);
  } catch { /* status only */ }
  const checks = {
    profile: env.PET_FINANCIAL_PROFILE === 'local_test',
    localDatabase: localOAuthDatabaseConfigured(env), oauthConfiguration: oauth, keyring,
    httpsReturnOrigin: https, corsOrigin: cors,
    authorizedScope: configuredId(env.PET_FINANCIAL_LOCAL_ID) && configuredId(env.PET_FINANCIAL_LOCAL_BINDING_ID)
      && validMpId(env.PET_FINANCIAL_LOCAL_SELLER_ID),
    bookingMode: env.PET_BOOKING_MODE === undefined || ['required','pilot_compatible'].includes(env.PET_BOOKING_MODE),
    globalSchedulerOff: env.PET_FINANCIAL_RECONCILIATION_ENABLED === undefined || env.PET_FINANCIAL_RECONCILIATION_ENABLED === 'false',
    executionFlag: env.PET_FINANCIAL_LOCAL_EXECUTION_ENABLED === undefined || ['true','false'].includes(env.PET_FINANCIAL_LOCAL_EXECUTION_ENABLED),
  };
  const configurationReady = Object.values(checks).every(Boolean);
  const executionAuthorized = configurationReady && env.PET_FINANCIAL_LOCAL_EXECUTION_ENABLED === 'true';
  return { profile: 'local-test-only' as const, source: 'backend_process_environment' as const, configurationReady,
    executionAuthorized, creationAuthorized: executionAuthorized && env.PET_BOOKING_MODE === 'required',
    reconciliationMode: 'local_operation_on_demand' as const, checks,
    remoteCallsPerformed: false, providerCertification: 'pending' as const };
}
