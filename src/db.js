import pg from 'pg'

if (!process.env.DATABASE_URL) {
  console.error('Falta DATABASE_URL. Copia .env.example como .env y complétalo.')
  process.exit(1)
}

// Neon y Supabase exigen SSL. rejectUnauthorized:false evita problemas con el
// certificado del pooler; la conexión sigue cifrada.
export const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL.includes('localhost') ? false : { rejectUnauthorized: false },
  max: Number(process.env.PG_POOL_MAX) || 5,
  idleTimeoutMillis: 30_000,
})

pool.on('error', (err) => console.error('Error inesperado en la base de datos:', err.message))
