import { pool } from '../../../config/db';
import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import { bloquearSesionParaReserva, comprobarVigenciaSesion } from '../session/session.authorization';
import type { PetSessionContext } from '../session/session.types';
import { bookingPayloadHash, BookingOperationError, optionalBookingKey, readBookingOperation } from './bookingOperation';
import { OPERATION_UUID, projectReceipt, readReceiptRow, receiptClock } from './receipt';
import { isPetRolloutLocal } from '../shared/rolloutScope';
import { historicalScopeIncludesLocal, isHistoricalRecoveryScope, type HistoricalRecoveryScope } from './financial.policy';
import type { SeleccionCreacionTurnoPet } from '../turnos/turnos.types';

export async function readOwnBooking<T>(context:PetSessionContext,slug:string,read:(connection:PoolConnection)=>Promise<T>,
  history?:HistoricalRecoveryScope){
  const connection=await pool.getConnection();
  try{
    await connection.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');await connection.beginTransaction();
    const [locals]=await connection.query<RowDataPacket[]>(`SELECT id,slug,business_type FROM locales
      WHERE id=? AND slug=? AND business_type='PET_GROOMING' FOR SHARE`,[context.localId,slug]);
    if(locals.length!==1||(history?!historicalScopeIncludesLocal(history,context.localId)
      :!isPetRolloutLocal(locals[0] as RowDataPacket & {id:number;slug:string;business_type:string})))throw new BookingOperationError(404,'PET_RESERVATION_NOT_FOUND');
    await bloquearSesionParaReserva(connection,context);
    const result=await read(connection);
    await comprobarVigenciaSesion(connection,context);
    await connection.commit();return result;
  }catch(error){try{await connection.rollback();}catch{/* sanitized by HTTP handler */}throw error;}
  finally{connection.release();}
}

export async function getOwnBookingReceipt(context:PetSessionContext,slug:string,id:unknown,history?:HistoricalRecoveryScope){
  if(typeof id!=='string'||!OPERATION_UUID.test(id))throw new BookingOperationError(404,'PET_RESERVATION_NOT_FOUND');
  return readOwnBooking(context,slug,async connection=>{
    const row=await readReceiptRow(connection,context.localId,context.clienteId,{id},history);
    if(!row)throw new BookingOperationError(404,'PET_RESERVATION_NOT_FOUND');
    await comprobarVigenciaSesion(connection,context);
    return projectReceipt(row,await receiptClock(connection));
  },history);
}

/** A continuity-only POST with a key cannot fall through to new or legacy creation on a miss. */
export async function replayOwnBooking(context:PetSessionContext,slug:string,key:unknown,selection:SeleccionCreacionTurnoPet,
  history:HistoricalRecoveryScope){
  const requestKey=optionalBookingKey(key);
  if(!requestKey||!isHistoricalRecoveryScope(history))throw new BookingOperationError(404,'PET_RESERVATION_NOT_FOUND');
  return readOwnBooking(context,slug,async connection=>{
    const receipt=await readBookingOperation(connection,context.localId,context.clienteId,requestKey,bookingPayloadHash(selection),history);
    if(!receipt)throw new BookingOperationError(404,'PET_RESERVATION_NOT_FOUND');
    return receipt;
  },history);
}
