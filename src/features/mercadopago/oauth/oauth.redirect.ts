export const MP_OAUTH_CALLBACK_PATH='/api/mercadopago/oauth/callback';
export const MP_OAUTH_REDIRECT_URI=`https://agenda-estilista-production.up.railway.app${MP_OAUTH_CALLBACK_PATH}`;
export function isLoopbackHostname(host:string):boolean{return ['localhost','127.0.0.1','[::1]'].includes(host);}
export function isOAuthCallbackUri(value:unknown):value is string{
  if(typeof value!=='string'||value.length>2048||!/^[\x21-\x7e]+$/.test(value)||/[?#]/.test(value))return false;
  try{const url=new URL(value);return url.protocol==='https:'&&!url.username&&!url.password&&!url.port
    &&url.pathname===MP_OAUTH_CALLBACK_PATH&&url.href===value;}catch{return false;}
}
export function isLocalSandboxCallback(value:unknown):value is string{
  if(!isOAuthCallbackUri(value))return false;
  const url=new URL(value);
  return !isLoopbackHostname(url.hostname)&&url.hostname!=='railway.app'&&!url.hostname.endsWith('.railway.app');
}
