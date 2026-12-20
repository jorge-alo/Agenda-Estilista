import { Router, type Response } from 'express';
import type { AuthRequest } from '../../../middlewares/auth.middleware';
import { authorizeRole } from '../../../middlewares/authorizeRole';
import { acknowledgePaymentOperation,getPaymentOperation,listPaymentOperations,PaymentOperationError,requestPaymentReconciliation,type PaymentActor,type PaymentContinuity } from './operations.service';
import type { PetCommercialAvailability } from '../shared/commercialAvailability';

function actor(req:AuthRequest):PaymentActor{
  const localId=req.user?.localId,userId=req.user?.userId;
  if(typeof localId!=='number'||typeof userId!=='number')throw new PaymentOperationError(401,'UNAUTHORIZED');
  return{localId,userId};
}
function fail(res:Response,error:unknown){
  if(error instanceof PaymentOperationError){res.status(error.status).json({error:error.code,...(error.current?{current:error.current}:{})});return;}
  res.status(500).json({error:'INTERNAL_SERVER_ERROR'});
}
export function createPaymentOperationsRouter(continuity?:PaymentContinuity,access?:PetCommercialAvailability){
  const router=Router();
  router.use('/payments/operations',(_req,res,next)=>{res.set('Cache-Control','no-store');next();},authorizeRole('admin'));
  router.get('/payments/operations',async(req:AuthRequest,res)=>{
    try{res.json(await listPaymentOperations(actor(req),req.query,continuity?.history,access));}catch(error){fail(res,error);}
  });
  router.get('/payments/operations/:operationId',async(req:AuthRequest,res)=>{
    try{res.json(await getPaymentOperation(actor(req),req.params.operationId,continuity,access));}catch(error){fail(res,error);}
  });
  router.post('/payments/operations/:operationId/acknowledge',async(req:AuthRequest,res)=>{
    try{res.json(await acknowledgePaymentOperation(actor(req),req.params.operationId,req.body,continuity?.history,access));}catch(error){fail(res,error);}
  });
  router.post('/payments/operations/:operationId/reconcile',async(req:AuthRequest,res)=>{
    // Existing obligations keep their own authority, even when the commercial UI is hidden.
    try{const result=await requestPaymentReconciliation(actor(req),req.params.operationId,req.body,continuity);
      res.set('Retry-After',String(result.retryAfter)).status(202).json(result.detail);
    }catch(error){fail(res,error);}
  });
  return router;
}
export default createPaymentOperationsRouter();
