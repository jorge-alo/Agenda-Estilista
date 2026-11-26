# Migraciones: excepción OAuth 1A

Las migraciones se aplican por destino autorizado, con preflight; no hay autorización para
ejecutar automáticamente todos los SQL de esta carpeta.

## 20261125 — OAuth

- `20261125_002_mp_oauth_complete.sql`: **única migración inicial/canónica** para esquema sin
  objetos OAuth. Preflight obligatorio; cualquier objeto OAuth previo, incluso parcial, requiere
  detenerse e inspeccionar, nunca rerun o `IF NOT EXISTS` silencioso.
- `20261125_003_mp_oauth_confirmation.sql`: extiende únicamente el esquema 1A completo para
  canje callback cifrado y confirmación del mismo admin. No es para esquemas vacíos ni se ejecuta
  antes de 002. Aplicada solo en Docker local; en Railway requiere autorización separada.
- `20261125_004_mp_oauth_pending_integrity.sql`: agrega CHECK de integridad del grant temporal
  stage2 sobre el esquema 003; aplicada solo en Docker local.
- `20261125_005_mp_oauth_exchange_fencing.sql`: correcciones de REVIEW etapa 2; agrega barrera
  durable por aplicación/ambiente, generación y deadlines absolutos. Requiere 002–004 completas y
  ningún intento vivo. No reescribe 002/003/004. Aplicada solo en Docker local.
- El primer borrador `001`, aplicado parcialmente solo en Docker, está archivado fuera de
  `migrations/` en `server/migration-archive/20261125_001_mp_oauth_persistence.sql`; es evidencia,
  no ejecutable. Creó `mp_oauth_accounts` vacío y falló al crear la FK del binding.
- Runner local: `node --require ts-node/register/transpile-only src/scripts/apply-mp-oauth-local.ts --apply`
  desde `server/`. Rechaza cualquier objeto OAuth existente y solo aplica al Docker conocido. No
  lee archivos de entorno ni imprime credenciales. Después de instalar, no volver a ejecutarlo.
- Runner 1A→2: `node --require ts-node/register/transpile-only src/scripts/apply-mp-oauth-stage2-local.ts --apply`
  desde `server/`; requiere 1A completo y ausentes las columnas nuevas. Refusa repetir o reparar
  estado parcial; no lee archivos de entorno ni muestra secretos.
- Runner CHECK 004: `node --require ts-node/register/transpile-only src/scripts/apply-mp-oauth-pending-integrity-local.ts --apply`
  desde `server/`; requiere 003 aplicado y el CHECK todavía ausente.
- Runner REVIEW 005: `node --require ts-node/register/transpile-only src/scripts/apply-mp-oauth-review-local.ts --apply`
  desde `server/`; revisa precondiciones, aplica solo 005 y preserva DDL/conteos de tablas existentes.
  Nunca repetir una aplicación completa/parcial ni limpiar una barrera incierta para permitir reintentos.

Aplicadas solo en `agenda_mysql / agenda_db`. No aplicar en Railway sin aprobación separada.
Detalle, precondiciones, evidencia y rollback no destructivo: `../../docs/database.md` §29.
