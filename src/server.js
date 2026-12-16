import 'dotenv/config'
import express from 'express'
import cors from 'cors'
import rateLimit from 'express-rate-limit'
import { pool } from './db.js'
import { conCache } from './cache.js'
import { SQL_PRODUCTOS, SQL_CATEGORIAS } from './queries.js'
import { adminActivo } from './auth.js'
import adminRouter from './routes/admin.js'
import publicoRouter from './routes/publico.js'

const app = express()
const PORT = process.env.PORT || 3000

// Render está detrás de un proxy: necesario para que el límite de intentos use la IP real
app.set('trust proxy', 1)
app.disable('x-powered-by')

const origenes = (process.env.CORS_ORIGINS || 'https://catalogo-rgx-frontend-v2.onrender.com')
  .split(',')
  .map((o) => o.trim().replace(/\/+$/, '')) // sin / final: el navegador nunca la manda
  .filter(Boolean)

app.use(
  cors({
    origin: origenes,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
    allowedHeaders: ['Content-Type', 'Authorization'],
  })
)
app.use(express.json({ limit: '100kb' }))

// Cabeceras de seguridad básicas (equivalente ligero a helmet, sin dependencias extra)
app.use((_req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Cross-Origin-Resource-Policy': 'cross-origin',
    'Strict-Transport-Security': 'max-age=15552000; includeSubDomains',
  })
  next()
})

// Límite generoso para las rutas públicas: frena abusos sin afectar a clientes normales
const limitePublico = rateLimit({
  windowMs: 60 * 1000,
  limit: 120,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Demasiadas solicitudes, intenta en un momento.' },
})

// El navegador puede reutilizar la respuesta 60 s (igual que la caché del servidor)
const cachePublica = (_req, res, next) => {
  res.set('Cache-Control', 'public, max-age=60, stale-while-revalidate=300')
  next()
}

app.get('/api/health', (_req, res) => res.json({ ok: true }))

app.get('/api/productos', limitePublico, cachePublica, async (_req, res) => {
  try {
    const datos = await conCache('productos', async () => (await pool.query(SQL_PRODUCTOS)).rows)
    // El público no necesita ids de categoría ni el orden interno
    res.json(datos.map(({ categoria_ids, orden, ...p }) => p))
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'No se pudieron cargar los productos' })
  }
})

app.get('/api/categorias', limitePublico, cachePublica, async (_req, res) => {
  try {
    res.json(await conCache('categorias', async () => (await pool.query(SQL_CATEGORIAS)).rows))
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'No se pudieron cargar las categorías' })
  }
})

app.use('/api', publicoRouter)

if (adminActivo) app.use('/api/admin', adminRouter)

app.use((_req, res) => res.status(404).json({ error: 'Ruta no encontrada' }))

// Errores de JSON mal formado u otros
app.use((err, _req, res, _next) => {
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'JSON inválido' })
  console.error(err)
  res.status(500).json({ error: 'Error interno' })
})

app.listen(PORT, () => console.log(`API LEVANTADA EN PUERTO ${PORT}`))
