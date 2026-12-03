# Migraciones: excepción OAuth 1A

Las migraciones se aplican por destino autorizado, con preflight; no hay autorización para
ejecutar automáticamente todos los SQL de esta carpeta.

## Estado productivo reportado — 2026-12-01

El operador informó la aplicación manual en Railway de las diez migraciones listadas en
`../../docs/progress/production-pilot-migration-close-2026-12-01.md`, con verificación estructural PASS,
35 tablas/13 triggers y las nueve tablas nuevas vacías. Ese CLOSE posterior supersede, como estado
actual del destino, las notas históricas “solo Docker” de las etapas locales que siguen abajo. OpenCode
no accedió a Railway ni ejecutó SQL. No reejecutar ni usar los runners locales contra Railway. Este
cierre estructural no autoriza despliegue de código, predeploy financiero ni apertura de gates.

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
- **Validación predeploy aislada (2026-11-30):** cadena completa 002–008 más `20261023_001`,
  `20261127_001/002` y `20261129_001` aplicada y verificada desde un baseline pre-OAuth reconstruido
  (26 tablas/7 triggers, sin objetos target) en `agenda_pet_predeploy_verify`, MySQL 8.4.11,
  `--network none`. 11/11 migraciones aplicadas con fixtures de backfill; tablas, columnas, índices,
  FKs, CHECKs y triggers comprobados. Contenedor eliminado. **No sustituye** el inventario ni la
  validación sobre el esquema existente/productivo, y no autoriza Railway. Detalle: DB §39.

Los runners descritos arriba son Docker/local-only y no deben usarse en Railway. El estado productivo
posterior es el reportado en el CLOSE del operador arriba; no inferir de estas instrucciones locales que
falte DDL ni volver a aplicarlo.
Detalle, precondiciones, evidencia y rollback no destructivo: `../../docs/database.md` §29.

## 20261129 — diagnóstico durable de Orders (validado solo en contenedor aislado)

- `20261129_001_pet_financial_diagnostics.sql` crea solo `pet_financial_attempt_events` y dos triggers
  de inmutabilidad. Requiere `20261127_002` y su UNIQUE `(id,local_id)`; no hace ALTER/backfill de
  operaciones ni escribe sus payloads/claves. FK tenant-aware con CASCADE solo desde la operación.
- Un slot generado desde kind/phase impide dos eventos started de creación por operación. No depende
  de columnas de la FK: MySQL 8.4 rechaza CASCADE con esa dependencia de una columna generada.
- Validación: MySQL 8.4.11 en `agenda_pet_diag_verify`, puerto loopback 3308, clonado SOLO DDL de
  `agenda_mysql`. No se aplicó a agenda_mysql/agenda_db ni a Railway. 5 CHECK, 1 FK, unicidad de
  creación, triggers anti-UPDATE/DELETE y limpieza por cascada verificados con fixtures propios.
- `npm run test:pet-financial-diagnostics` requiere ese contenedor aislado con esquema base sin esta
  migración (no datos copiados). El preload verifica nombre/imagen/host/puerto antes de inyectar pool;
  el test valida ese marcador antes de aplicar únicamente este SQL. No usar el preload general.
- No volver a aplicar sobre estado completo/parcial. Aplicada solo a `agenda_mysql / agenda_db` local
  el 2026-11-29 bajo autorización explícita. Instalación completa: tabla, 5 CHECK, 1 FK, 1 UNIQUE y
  2 triggers; sin eventos iniciales ni backfill. Huella de la operación original inalterada.
  Ejecución/consultas financieras y scheduler siguen OFF. No repetir. Ante rollback, conservar el
  journal; no borrar evidencia para reintentar una creación.
  Diseño/evidencia: `../../docs/database.md` §38 y arquitectura §28.19.
