# Migraciones: excepción OAuth 1A

Las migraciones se aplican por destino autorizado, con preflight; no hay autorización para
ejecutar automáticamente todos los SQL de esta carpeta.

## 20261125 — OAuth

- `20261125_002_mp_oauth_complete.sql`: **única migración ejecutable/canónica** para esquema sin
  objetos OAuth. Preflight obligatorio; cualquier objeto OAuth previo, incluso parcial, requiere
  detenerse e inspeccionar, nunca rerun o `IF NOT EXISTS` silencioso.
- El primer borrador `001`, aplicado parcialmente solo en Docker, está archivado fuera de
  `migrations/` en `server/migration-archive/20261125_001_mp_oauth_persistence.sql`; es evidencia,
  no ejecutable. Creó `mp_oauth_accounts` vacío y falló al crear la FK del binding.
- Runner local: `node --require ts-node/register/transpile-only src/scripts/apply-mp-oauth-local.ts --apply`
  desde `server/`. Rechaza cualquier objeto OAuth existente y solo aplica al Docker conocido. No
  lee archivos de entorno ni imprime credenciales. Después de instalar, no volver a ejecutarlo.

Aplicadas solo en `agenda_mysql / agenda_db`. No aplicar en Railway sin aprobación separada.
Detalle, precondiciones, evidencia y rollback no destructivo: `../../docs/database.md` §29.
