import { pool } from '../../../config/db';
import { bloquearSesionParaReserva, comprobarVigenciaSesion } from '../session/session.authorization';
import type { PetSessionContext } from '../session/session.types';
import { BookingOperationError } from './bookingOperation';
import { OPERATION_UUID, projectReceipt, readReceiptRow, receiptClock } from './receipt';
import type { RowDataPacket } from 'mysql2/promise';
import { isPetRolloutLocal } from '../shared/rolloutScope';

export async function getOwnBookingReceipt(context:PetSessionContext,slug:string,id:unknown){
  if(typeof id!=='string'||!OPERATION_UUID.test(id))throw new BookingOperationError(404,'PET_RESERVATION_NOT_FOUND');
  const connection=await pool.getConnection();
  try{
    await connection.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');await connection.beginTransaction();
    const [locals]=await connection.query<RowDataPacket[]>(`SELECT id,slug,business_type FROM locales
      WHERE id=? AND slug=? AND business_type='PET_GROOMING' FOR SHARE`,[context.localId,slug]);
    if(locals.length!==1||!isPetRolloutLocal(locals[0] as RowDataPacket & {id:number;slug:string;business_type:string}))throw new BookingOperationError(404,'PET_RESERVATION_NOT_FOUND');
    await bloquearSesionParaReserva(connection,context);
    const row=await readReceiptRow(connection,context.localId,context.clienteId,{id});
    if(!row)throw new BookingOperationError(404,'PET_RESERVATION_NOT_FOUND');
    await comprobarVigenciaSesion(connection,context);
    const clock=await receiptClock(connection);await comprobarVigenciaSesion(connection,context);
    const result=projectReceipt(row,clock);
    await connection.commit();return result;
  }catch(error){try{await connection.rollback();}catch{/* sanitized by HTTP handler */}throw error;}
  finally{connection.release();}
}
