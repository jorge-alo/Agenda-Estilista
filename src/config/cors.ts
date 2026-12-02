import type { CorsOptions } from 'cors';

/** Exact-origin whitelist. Never echo configuration values in errors. */
export function configuredCors(origins: string): CorsOptions {
  const allowed = origins.split(',').map(origin => origin.trim());
  return {
    origin(origin, callback) {
      if (!origin || allowed.includes(origin)) callback(null, true);
      else callback(new Error('No permitido por CORS'));
    },
    credentials: true,
    exposedHeaders: ['Retry-After'],
  };
}
