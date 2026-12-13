import 'dotenv/config'
import express from 'express'
import cors from 'cors'
import { pool } from './db.js'
import { conCache } from './cache.js'
import { SQL_PRODUCTOS, SQL_CATEGORIAS } from './queries.js'
import { adminActivo } from './auth.js'
import adminRouter from './routes/admin.js'

const app = express()
const PORT = process.env.PORT || 3000

// Render está detrás de un proxy: necesario para que el límite de intentos use la IP real
app.set('trust proxy', 1)
app.disable('x-powered-by')

const origenes = (process.env.CORS_ORIGINS || 'https://catalogo-rgx-frontend-v2.onrender.com')
  .split(',')
  .map((o) => o.trim())
  .filter(Boolean)

app.use(
  cors({
    origin: origenes,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
    allowedHeaders: ['Content-Type', 'Authorization'],
  })
)
app.use(express.json({ limit: '100kb' }))

app.get('/api/health', (_req, res) => res.json({ ok: true }))

app.get('/api/productos', async (_req, res) => {
  try {
    const datos = await conCache('productos', async () => (await pool.query(SQL_PRODUCTOS)).rows)
    // El público no necesita ids de categoría ni el orden interno
    res.json(datos.map(({ categoria_ids, orden, ...p }) => p))
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'No se pudieron cargar los productos' })
  }
})

app.get('/api/categorias', async (_req, res) => {
  try {
    res.json(await conCache('categorias', async () => (await pool.query(SQL_CATEGORIAS)).rows))
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'No se pudieron cargar las categorías' })
  }
})

if (adminActivo) app.use('/api/admin', adminRouter)

app.use((_req, res) => res.status(404).json({ error: 'Ruta no encontrada' }))

// Errores de JSON mal formado u otros
app.use((err, _req, res, _next) => {
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'JSON inválido' })
  console.error(err)
  res.status(500).json({ error: 'Error interno' })
})

app.listen(PORT, () => console.log(`API LEVANTADA EN PUERTO ${PORT}`))
