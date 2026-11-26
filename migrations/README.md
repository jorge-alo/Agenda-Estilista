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
- `20261125_006_mp_oauth_operations.sql`: etapa 3B, diario/auditoría de canjes y refresh bajo demanda.
  Requiere 005 y workers OAuth detenidos, sin intentos vivos. Preserva generaciones e importa gates
  inciertos como operaciones `uncertain`, sin desbloquearlos. Aplicada solo Docker. No incluye 3C.
- `20261125_007_mp_oauth_affectation.sql`: REVIEW 3B; afectación fail-closed y asociación histórica.
  Requiere 006 con workers detenidos y sin operaciones vivas. No reescribe 006 ni cambia AAD/fences.
  Históricos sin evidencia quedan `legacy_unresolved`, no se inventan vínculos. Solo Docker.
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
- Runner 3B 006: `node --require ts-node/register/transpile-only src/scripts/apply-mp-oauth-3b-local.ts --apply`
  requiere esquema 005, objetos 006 ausentes, ningún intento vivo y gates idle/uncertain. Valida
  restricciones/triggers y preservación de tablas centrales, conteos y fences previos. No reejecutar.
- Runner REVIEW 007: `node --require ts-node/register/transpile-only src/scripts/apply-mp-oauth-affectation-local.ts --apply`
  exige 006 completa y columnas 007 ausentes; compara datos originales y hashes de envelopes/AAD.
  No desbloquea ni elimina incertidumbres. No repetir ante instalación completa/parcial.

## 20261126 — OAuth ordering (posterior a 007)

- `20261126_001_mp_oauth_ordering.sql`: un índice por seller/fence y backfill solo de identidad ya
  conocida desde affected_seller_id. Sin nuevas tablas, cambios de AAD/envelopes o resets de gates.
- Runner Docker-only: `node --require ts-node/register/transpile-only src/scripts/apply-mp-oauth-ordering-local.ts --apply`.
  Exige esquema 007, índice ausente, workers detenidos y ningún intento/operación vivo. Compara
  snapshots centrales, gates/generaciones y hashes/contexto AAD de operaciones. No rerun completo/parcial.
- Aplicada solo Docker. Cambia coordinación en código: el gate es mutex corto de TODOS los token
  POST; unknown es advisory y seller conserva afectación en journal. Ver arquitectura §29.5 y DB §33.
  Los fences no cancelan HTTP ni garantizan exclusión remota frente a procesos pausados antes del envío.
- **Pendiente antes de despliegue:** validar la cadena completa 002–008 desde esquema pre-OAuth limpio
  y aislado, verificando DDL y preservación de datos. Esta aplicación local de 008 no sustituye esa prueba.

Aplicadas solo en `agenda_mysql / agenda_db`. No aplicar en Railway sin aprobación separada.
Detalle, precondiciones, evidencia y rollback no destructivo: `../../docs/database.md` §29.
