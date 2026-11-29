import { createLocalOAuthCallbackRelay,resolveLocalOAuthRelayConfig } from '../features/mercadopago/oauth/oauth.local-relay';
// No dotenv, credentials/key generation, public tunnel, DB or MP client in this process.
if(require.main===module){
  try{
    const config=resolveLocalOAuthRelayConfig(process.env),server=createLocalOAuthCallbackRelay(config);
    server.on('error',()=>{console.error('Local OAuth callback relay unavailable.');process.exitCode=1;});
    server.listen(config.port,'127.0.0.1',()=>console.info('Local OAuth callback relay listening',{
      host:'127.0.0.1',port:config.port,allowedMethod:'GET',allowedPath:'/api/mercadopago/oauth/callback'}));
  }catch{console.error('Local OAuth callback relay configuration unavailable.');process.exitCode=1;}
}
