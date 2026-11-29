import { credentialCipherFromEnvironment } from './credentialCipher';
import { validMpId,type MpEnvironment } from './oauth.types';
import { isLocalSandboxCallback,isLoopbackHostname,MP_OAUTH_REDIRECT_URI } from './oauth.redirect';
type Environment=Readonly<Record<string,string|undefined>>;
export class MpOAuthConfigurationError extends Error{
  constructor(){super('MP_OAUTH_CONFIGURATION_UNAVAILABLE');this.name='MpOAuthConfigurationError';}
}
export interface MpOAuthRuntimeConfig{
  clientId:string;clientSecret:string;environment:MpEnvironment;frontendUrl:string;
  redirectUri?:string;localSandbox?:boolean;
}
const secretValid=(value:unknown):value is string=>typeof value==='string'&&value.length>=1&&value.length<=4096&&!/[\s\x00-\x1f\x7f]/.test(value);
export function localOAuthDatabaseConfigured(env:Environment):boolean{
  return ['development','test'].includes(env.NODE_ENV??'')&&['localhost','127.0.0.1','::1'].includes(env.DB_HOST??'')
    &&env.DB_PORT==='3307'&&env.DB_NAME==='agenda_db';
}
/** Runs before creating the real pool. A local sandbox profile must never open a remote DB. */
export function assertLocalOAuthDatabase(env:Environment):void{
  if(env.MP_DEPOSITS_LOCAL_SANDBOX==='true'&&!localOAuthDatabaseConfigured(env))throw new MpOAuthConfigurationError();
}
export function resolveMpOAuthRuntimeConfig(env:Environment):MpOAuthRuntimeConfig{
  try{
    const clientId=env.MP_DEPOSITS_CLIENT_ID,clientSecret=env.MP_DEPOSITS_CLIENT_SECRET,environment=env.MP_DEPOSITS_ENVIRONMENT;
    if(!validMpId(clientId)||!secretValid(clientSecret)||(environment!=='test'&&environment!=='production')
      ||!env.FRONTEND_URL||env.FRONTEND_URL.length>2048)throw new MpOAuthConfigurationError();
    const frontend=new URL(env.FRONTEND_URL),production=env.NODE_ENV==='production';
    if((production?frontend.protocol!=='https:':!['http:','https:'].includes(frontend.protocol))
      ||frontend.username||frontend.password||frontend.search||frontend.hash)throw new MpOAuthConfigurationError();
    const flag=env.MP_DEPOSITS_LOCAL_SANDBOX;
    if(flag!==undefined&&!['true','false'].includes(flag))throw new MpOAuthConfigurationError();
    const localSandbox=flag==='true',redirectUri=env.MP_DEPOSITS_REDIRECT_URI??MP_OAUTH_REDIRECT_URI;
    if(localSandbox){
      if(production||!localOAuthDatabaseConfigured(env)||!isLoopbackHostname(frontend.hostname)
        ||environment!=='production'||!isLocalSandboxCallback(redirectUri)
        ||env.PET_FINANCIAL_RECONCILIATION_ENABLED==='true')throw new MpOAuthConfigurationError();
    }else if(redirectUri!==MP_OAUTH_REDIRECT_URI||isLoopbackHostname(frontend.hostname))throw new MpOAuthConfigurationError();
    return{clientId,clientSecret,environment,frontendUrl:frontend.origin,redirectUri,localSandbox};
  }catch{throw new MpOAuthConfigurationError();}
}

export interface LocalOAuthCheck{variable:string;status:'missing'|'invalid'|'ok'}
/** Pure presence/format report; no file reads, secret values, HTTP, decryption or key generation. */
export function inspectLocalOAuthConfiguration(env:Environment){
  const checks:LocalOAuthCheck[]=[];
  const check=(variable:string,valid:boolean)=>checks.push({variable,status:!env[variable]?'missing':valid?'ok':'invalid'});
  check('NODE_ENV',['development','test'].includes(env.NODE_ENV??''));
  check('MP_DEPOSITS_LOCAL_SANDBOX',env.MP_DEPOSITS_LOCAL_SANDBOX==='true');
  check('MP_DEPOSITS_CLIENT_ID',validMpId(env.MP_DEPOSITS_CLIENT_ID));
  check('MP_DEPOSITS_CLIENT_SECRET',secretValid(env.MP_DEPOSITS_CLIENT_SECRET));
  check('MP_DEPOSITS_ENVIRONMENT',env.MP_DEPOSITS_ENVIRONMENT==='production');
  let frontendValid=false;
  try{const url=new URL(env.FRONTEND_URL??'');frontendValid=['http:','https:'].includes(url.protocol)
    &&isLoopbackHostname(url.hostname)&&!url.username&&!url.password&&!url.search&&!url.hash;}catch{/* report only */}
  check('FRONTEND_URL',frontendValid);
  check('MP_DEPOSITS_REDIRECT_URI',isLocalSandboxCallback(env.MP_DEPOSITS_REDIRECT_URI));
  check('DB_HOST',['localhost','127.0.0.1','::1'].includes(env.DB_HOST??''));check('DB_PORT',env.DB_PORT==='3307');check('DB_NAME',env.DB_NAME==='agenda_db');
  const active=env.MP_CREDENTIALS_ACTIVE_KEY_ID,activeValid=typeof active==='string'&&/^v[1-9][0-9]{0,2}$/.test(active);
  check('MP_CREDENTIALS_ACTIVE_KEY_ID',activeValid);
  const names=new Set(Object.keys(env).filter(name=>/^MP_CREDENTIALS_ENCRYPTION_KEY_V[1-9][0-9]{0,2}$/.test(name)));
  if(activeValid)names.add(`MP_CREDENTIALS_ENCRYPTION_KEY_${active.toUpperCase()}`);
  for(const name of [...names].sort()){
    const value=env[name];check(name,typeof value==='string'&&/^[A-Za-z0-9+/]{43}=$/.test(value)
      &&Buffer.from(value,'base64').length===32&&Buffer.from(value,'base64').toString('base64')===value);
  }
  if(env.PET_FINANCIAL_RECONCILIATION_ENABLED==='true')checks.push({variable:'PET_FINANCIAL_RECONCILIATION_ENABLED',status:'invalid'});
  let runtimeValid=false,keyringValid=false;
  try{runtimeValid=resolveMpOAuthRuntimeConfig(env).localSandbox===true;}catch{/* no values */}
  try{credentialCipherFromEnvironment(env);keyringValid=true;}catch{/* no values */}
  return{profile:'local-sandbox-only' as const,configurationReady:runtimeValid&&keyringValid&&checks.every(item=>item.status==='ok'),
    runtimeValid,keyringValid,credentialRequest:'test_token=false' as const,
    remoteIdentityRequired:['same_seller_id','test_user','MLA'] as const,remoteCallsPerformed:false,checks};
}
export function shouldReportLocalOAuth(env:Environment):boolean{
  if(env.NODE_ENV==='production')return false;
  if(env.MP_DEPOSITS_LOCAL_SANDBOX!==undefined)return true;
  try{return isLoopbackHostname(new URL(env.FRONTEND_URL??'').hostname);}catch{return false;}
}
