# Artefactos de migración archivados

Los SQL de esta carpeta están fuera del catálogo ejecutable `server/migrations/`.
Se conservan para trazabilidad del incidente; no deben aplicarse en ningún destino.

- `20261125_001_mp_oauth_persistence.sql`: borrador aplicado parcialmente solo en
  `agenda_mysql / agenda_db`; creó `mp_oauth_accounts` vacío y falló en la FK de bindings.
  La migración canónica para instalaciones nuevas es `../migrations/20261125_002_mp_oauth_complete.sql`.
