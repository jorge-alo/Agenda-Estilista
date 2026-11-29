import express from "express";
import cors from "cors";
import { AuthRouter } from "./features/auth/auth.routes";
import { EstilistasRouter } from "./features/estilistas/estilistas.routes";
import { TurnosRouter } from "./features/turnos/turnos.routes";
import { PublicRouter } from "./features/public/public.routes";
import {  ServiciosRouter } from "./features/servicios/servicio.routes";
import { HorariosRouter } from "./features/horarios/horarios.routes";
import routerSuperAdmin from "./features/superAdmin/superadmin.routes";
import { WhatsAppRouter } from "./features/notifications/whatsapp.routes";
import { iniciarCronRecordatorios } from "./features/cron/recordatorios.cron";
import dashboardRouter from "./features/dashboard/dashboard.routes";
import bloqueosRouter from "./features/bloqueos/bloqueos.routes";
import clientesRouter from "./features/clientes/clientes.routes";
import routerConfiguracion from "./features/configuracion/configuracion.routes";
import rateLimit from "express-rate-limit";
import helmet from "helmet";
import pagosRouter from "./features/pagos/pagos.route";
import suscripcionRouter from "./features/suscripcion/suscripcion.routes";
import petRouter from "./features/pet/pet.routes";
import { solicitudesPublicRouter } from "./features/pet/solicitudes/solicitudes.routes";
import publicLocalRouter from "./features/publicLocal/publicLocal.routes";
import { sanitizedErrorMiddleware } from "./middlewares/sanitizedError.middleware";
import { petSessionPublicRouter } from "./features/pet/session/session.routes";
import publicBookingRouter from "./features/pet/publicBooking/publicBooking.routes";
import { mpOAuthRouter } from "./features/mercadopago/oauth/oauth.routes";
import { isPetReminderSchedulerEnabled, startPetReminderScheduler } from "./features/pet/recordatorios/recordatorios.scheduler";
import { startPetRecurrenceScheduler } from "./features/pet/recordatorios/recurrencia.scheduler";
import { startPetHoldExpirationScheduler } from "./features/pet/payments/holds.scheduler";
import { pool } from "./config/db";
import { resolveMpOAuthRuntimeConfig } from "./features/mercadopago/oauth/oauth.service";
import { credentialCipherFromEnvironment } from "./features/mercadopago/oauth/credentialCipher";
import { createMpOAuthProvider } from "./features/mercadopago/oauth/oauth.provider";
import { createFinancialCredentialResolver } from "./features/pet/payments/credentials";
import { createOrdersGateway } from "./features/pet/payments/orders.gateway";
import { createPetOrderDispatcher } from "./features/pet/payments/orders.dispatch";
import { createPetOrderReconciler } from "./features/pet/payments/orders.reconcile";
import { isPetFinancialReconciliationEnabled, startPetFinancialReconciliationScheduler } from "./features/pet/payments/orders.reconcile.scheduler";
import { createPetOrderWebhookQueue } from "./features/pet/payments/webhook.service";
import { createPetOrderWebhookRouter, petOrderWebhookRuntimeFromEnvironment } from "./features/pet/payments/webhook.routes";
import { inspectLocalOAuthConfiguration,shouldReportLocalOAuth } from './features/mercadopago/oauth/oauth.config';

if (!process.env.JWT_SECRET) {
  console.error("❌ FALTA JWT_SECRET en variables de entorno");
  process.exit(1);
}

if (!process.env.CORS_ORIGINS) {
  console.error("❌ FALTA CORS_ORIGINS en variables de entorno");
  process.exit(1);
}

const app = express();
if(shouldReportLocalOAuth(process.env)){
  console.info('MP OAuth local configuration',{source:'backend_process_environment',...inspectLocalOAuthConfiguration(process.env)});
}
app.set('trust proxy', 1);
app.use(helmet());

const allowedOrigins = (process.env.CORS_ORIGINS || "")
  .split(",")
  .map((origin) => origin.trim()); // saca espacios de más, por si acaso

app.use(cors({
  origin: (origin, callback) => {
    // 'origin' es undefined cuando el pedido no viene de un navegador
    // (por ejemplo, Postman, o un curl, o un servidor llamando a otro servidor)
    if (!origin || allowedOrigins.includes(origin)) {
      callback(null, true); // ✅ permitido
    } else {
      callback(new Error("No permitido por CORS")); // ❌ bloqueado
    }
  },
  credentials: true, // si en algún momento usás cookies, esto es necesario
  exposedHeaders: ['Retry-After'],
}));

app.use(express.json({ limit: "1mb" }));

const globalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 300,
});
app.use(globalLimiter);

app.use("/api/auth", AuthRouter);
app.use("/api/estilistas", EstilistasRouter);
app.use("/api/turnos", TurnosRouter);
app.use("/api/public", PublicRouter);
app.use("/api/public/local", publicLocalRouter);
app.use("/api/servicios", ServiciosRouter);
app.use("/api/horarios", HorariosRouter);
app.use("/api/superAdmin", routerSuperAdmin);
app.use("/api/whatsapp", WhatsAppRouter);
app.use("/api/dashboard", dashboardRouter);
app.use("/api/bloqueos", bloqueosRouter);
app.use("/api/clientes", clientesRouter);
app.use("/api/configuracion", routerConfiguracion);
app.use("/api/pagos", pagosRouter);
app.use('/api/suscripcion', suscripcionRouter); 
app.use("/api/pet/admin", petRouter);
app.use("/api/pet/public", solicitudesPublicRouter);
app.use("/api/pet/public", petSessionPublicRouter);
app.use("/api/pet/public", publicBookingRouter);
app.use("/api/mercadopago/oauth", mpOAuthRouter);
app.use("/api/mercadopago/webhooks", createPetOrderWebhookRouter(
  petOrderWebhookRuntimeFromEnvironment(process.env, createPetOrderWebhookQueue(pool))));

// Keep Express' default 404 behavior; sanitize only errors passed through next(err).
app.use(sanitizedErrorMiddleware);

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log("🚀 Server corriendo en puerto", PORT);
   iniciarCronRecordatorios();
   if (isPetReminderSchedulerEnabled(process.env.PET_REMINDERS_ENABLED)) {
     startPetReminderScheduler();
   }
    startPetRecurrenceScheduler();
    startPetHoldExpirationScheduler();
    if (isPetFinancialReconciliationEnabled(process.env)) {
      try {
        const config = resolveMpOAuthRuntimeConfig(process.env);
        const cipher = credentialCipherFromEnvironment(process.env);
        const provider = createMpOAuthProvider();
        const resolver = createFinancialCredentialResolver(pool, cipher, config, provider);
        const gateway = createOrdersGateway(fetch);
        // Periodic reconciliation never admits new checkout Orders. Stage 5 keeps creation readiness closed.
        const dispatcher = createPetOrderDispatcher(pool, resolver, gateway, () => false);
        const reconciler = createPetOrderReconciler({ db: pool, gateway, resolver, dispatcher });
        startPetFinancialReconciliationScheduler(undefined, reconciler.runCycle);
      } catch {
        console.error("PET financial reconciliation unavailable", { class: "RECONCILIATION_CONFIGURATION_UNAVAILABLE" });
      }
    }
});
