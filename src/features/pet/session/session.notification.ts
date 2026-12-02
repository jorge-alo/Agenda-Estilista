import { sendWhatsApp } from "../../notifications/infrastructure/whatsapp.provider";
import { buildPetMagicLink, evolutionNumberFromE164 } from "./session.link";
import { localOAuthDatabaseConfigured } from '../../mercadopago/oauth/oauth.config';

export interface PetAccessDelivery {
  localId: number;
  canonical: string;
  slug: string;
  secret: string;
  frontendBase: string;
}

type Environment = Readonly<Record<string,string|undefined>>;
export type PetAccessDeliveryMode='evolution'|'terminal'|'disabled';

export function petAccessDeliveryMode(env:Environment,localId:number):PetAccessDeliveryMode{
  const mode=env.PET_SESSION_LINK_DELIVERY;
  if(mode===undefined)return'evolution';
  if(mode!=='terminal')return'disabled';
  if(!['development','test'].includes(env.NODE_ENV??'')||!localOAuthDatabaseConfigured(env)
    ||!Number.isSafeInteger(localId)||localId<=0)return'disabled';
  const authorized=(env.PET_SESSION_LINK_TERMINAL_LOCAL_IDS??'').split(',').map(value=>value.trim());
  if(authorized.some(value=>! /^[1-9][0-9]*$/.test(value))||!authorized.includes(String(localId)))return'disabled';
  return'terminal';
}

export async function deliverAccessLink(delivery: PetAccessDelivery, dependencies={
  env:process.env,
  evolution:sendWhatsApp,
  terminal:{isTTY:process.stdout.isTTY===true,write:(line:string)=>process.stdout.write(`${line}\n`)},
}): Promise<void> {
  // Called only after COMMIT. The secret/link/message remain ephemeral in memory.
  const link = buildPetMagicLink(delivery.frontendBase, delivery.slug, delivery.secret);
  const mode=petAccessDeliveryMode(dependencies.env,delivery.localId);
  if(mode==='disabled')throw new Error('PET_ACCESS_DELIVERY_UNAVAILABLE');
  if(mode==='terminal'){
    if(!dependencies.terminal.isTTY)throw new Error('PET_ACCESS_TERMINAL_UNAVAILABLE');
    // Direct local TTY output only: bypass console/application/centralized loggers entirely.
    dependencies.terminal.write(`[PET magic link local-only; one use, expires in 15m] ${link}`);
    return;
  }
  const message = [
    "Acceso a tu agenda de mascotas",
    "",
    link,
    "",
    "Este enlace vence en 15 minutos y se puede usar una sola vez.",
    "Si no lo solicitaste, podés ignorar este mensaje.",
  ].join("\n");
  await dependencies.evolution(evolutionNumberFromE164(delivery.canonical), message, String(delivery.localId));
}

export function startPetAccessDelivery(delivery: PetAccessDelivery): void {
  // The provider already logs allowlisted transport metadata (SEG-012). Do not log
  // the original rejection again, and never leave an unhandled sender promise.
  void deliverAccessLink(delivery).catch(() => {});
}
