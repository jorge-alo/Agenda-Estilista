import { inspectLocalOAuthConfiguration } from '../features/mercadopago/oauth/oauth.config';
// Intentionally does not load dotenv or import the application/DB. Values must be inherited.
if(require.main===module){
  const report=inspectLocalOAuthConfiguration(process.env);
  console.info(JSON.stringify({source:'inherited_process_environment_only',...report},null,2));
  if(!report.configurationReady)process.exitCode=1;
}
