// Rutas públicas nuevas: ajustes visibles, trabajos entregados, formulario de pedido y estadísticas.
import express, { Router } from 'express'
import rateLimit from 'express-rate-limit'
import multer from 'multer'
import { pool } from '../db.js'
import { conCache } from '../cache.js'
import { subidaActiva, subirFoto, ErrorFoto } from '../fotos.js'

const router = Router()

const limite = (windowMs, limit, error) =>
  rateLimit({ windowMs, limit, standardHeaders: true, legacyHeaders: false, message: { error } })

const cachePublica = (_req, res, next) => {
  res.set('Cache-Control', 'public, max-age=60, stale-while-revalidate=300')
  next()
}

// ---------- Ajustes visibles: aviso y materiales con sus colores ----------
router.get('/config', limite(60_000, 120, 'Demasiadas solicitudes'), cachePublica, async (_req, res) => {
  try {
    const datos = await conCache('config', async () => {
      const { rows } = await pool.query("SELECT clave, valor FROM configuracion WHERE clave IN ('aviso', 'colores', 'materiales', 'vitrina')")
      const c = Object.fromEntries(rows.map((r) => [r.clave, r.valor]))
      return {
        aviso: c.aviso?.activo && c.aviso?.texto ? { texto: c.aviso.texto, enlace: c.aviso.enlace || null } : null,
        materiales: Array.isArray(c.materiales) ? c.materiales : [],
        colores: Array.isArray(c.colores) ? c.colores : [], // paleta anterior (respaldo)
        vitrina: c.vitrina?.activo ? c.vitrina : null,
      }
    })
    res.json(datos)
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'No se pudo cargar la configuración' })
  }
})

// ---------- Trabajos entregados ----------
router.get('/trabajos', limite(60_000, 120, 'Demasiadas solicitudes'), cachePublica, async (_req, res) => {
  try {
    res.json(
      await conCache('trabajos', async () =>
        (await pool.query('SELECT id, titulo, descripcion, foto, fotos FROM trabajos WHERE visible ORDER BY orden, id DESC')).rows
      )
    )
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'No se pudieron cargar los trabajos' })
  }
})

// ---------- Formulario de pedido personalizado ----------
// Máximo 5 envíos por hora por persona y 3 fotos de 8 MB, para evitar abusos.
const MAX_FOTOS_PEDIDO = 3
const recibir = multer({
  storage: multer.memoryStorage(),
  defParamCharset: 'utf8',
  limits: { fileSize: 8 * 1024 * 1024, files: MAX_FOTOS_PEDIDO, fields: 20, fieldSize: 4000 },
  fileFilter: (_req, a, cb) => cb(null, a.mimetype.startsWith('image/')),
}).array('fotos', MAX_FOTOS_PEDIDO)

const texto = (v, max) => String(v ?? '').trim().slice(0, max)

router.post('/pedidos', limite(60 * 60_000, 5, 'Ya enviaste varias solicitudes. Escríbenos por WhatsApp.'), (req, res) => {
  recibir(req, res, async (err) => {
    if (err) {
      const msg = err.code === 'LIMIT_FILE_SIZE' ? 'Cada foto puede pesar máximo 8 MB' : `Máximo ${MAX_FOTOS_PEDIDO} fotos`
      return res.status(400).json({ error: msg })
    }
    const b = req.body ?? {}
    // Campo trampa: las personas no lo ven; los robots lo llenan
    if (b.sitio_web) return res.status(201).json({ ok: true })

    const cliente = texto(b.nombre, 80)
    const contacto = texto(b.contacto, 80)
    const descripcion = texto(b.descripcion, 2000)
    const medidas = texto(b.medidas, 120) || null
    const cantidad = b.cantidad ? Math.round(Number(b.cantidad)) : null
    const enlace = texto(b.enlace_modelo, 300) || null
    const errores = []
    if (enlace && !/^https:\/\/\S+$/.test(enlace)) errores.push('El enlace del modelo debe empezar con https://')
    if (!cliente) errores.push('Escribe tu nombre')
    if (!contacto || contacto.replace(/\D/g, '').length < 8) errores.push('Escribe un número de WhatsApp o teléfono válido')
    // Con enlace a un modelo, la descripción puede ser corta
    if (descripcion.length < (enlace ? 2 : 10)) errores.push('Cuéntanos un poco más de lo que necesitas')
    if (cantidad !== null && (!Number.isInteger(cantidad) || cantidad < 1 || cantidad > 10000)) errores.push('Cantidad inválida')
    if (errores.length) return res.status(400).json({ error: errores.join('. ') })

    try {
      const fotos = []
      if (req.files?.length) {
        if (!subidaActiva) return res.status(400).json({ error: 'Por ahora no podemos recibir fotos aquí. Envíalas por WhatsApp.' })
        for (const a of req.files) fotos.push((await subirFoto(a, 'pedidos')).url)
      }
      const { rows } = await pool.query(
        `INSERT INTO pedidos (origen, cliente, contacto, descripcion, medidas, cantidad, fotos, enlace_modelo)
         VALUES ('web', $1, $2, $3, $4, $5, $6, $7) RETURNING id`,
        [cliente, contacto, descripcion, medidas, cantidad, fotos, enlace]
      )
      res.status(201).json({ ok: true, id: rows[0].id })
    } catch (e) {
      if (e instanceof ErrorFoto) return res.status(e.estado).json({ error: e.message })
      console.error(e)
      res.status(500).json({ error: 'No se pudo enviar la solicitud. Intenta de nuevo o escríbenos por WhatsApp.' })
    }
  })
})

// ---------- Estadísticas anónimas ----------
// El navegador manda { tipo, producto_id } con sendBeacon (texto plano). No se guarda nada de la persona.
const TIPOS = new Set([
  'visita', 'vista', 'whatsapp', 'instagram', 'cotizacion',
  'wa_general', 'pedido_abrir', 'pedido_enviar', 'filtro', 'busqueda', 'busqueda_vacia', 'compartir', 'aviso',
  'externo_busqueda', 'externo_clic',
])
// Texto corto y limpio: minúsculas en búsquedas, sin saltos de línea, máximo 40 caracteres
const limpiarDetalle = (tipo, d) => {
  const t = String(d ?? '').replace(/\s+/g, ' ').trim().slice(0, 40)
  return ['busqueda', 'busqueda_vacia', 'externo_busqueda'].includes(tipo) ? t.toLowerCase() : t
}

router.post('/eventos', limite(60_000, 60, 'Demasiados eventos'), express.text({ type: '*/*', limit: '2kb' }), async (req, res) => {
  let datos
  try {
    datos = typeof req.body === 'string' ? JSON.parse(req.body) : req.body
  } catch {
    return res.status(400).end()
  }
  const lista = (Array.isArray(datos) ? datos : [datos]).slice(0, 30)
  const validos = lista.filter(
    (e) => e && TIPOS.has(e.tipo) && Number.isInteger(e.producto_id ?? 0) && (e.producto_id ?? 0) >= 0
  )
  if (!validos.length) return res.status(204).end()
  try {
    // Fecha de Guatemala para que "hoy" coincida con tu día
    await pool.query(
      `INSERT INTO estadisticas (dia, producto_id, tipo, detalle, cantidad)
       SELECT (now() AT TIME ZONE 'America/Guatemala')::date, x.pid, x.tipo, x.detalle, COUNT(*)
         FROM unnest($1::int[], $2::text[], $3::text[]) AS x(pid, tipo, detalle)
        GROUP BY x.pid, x.tipo, x.detalle
       ON CONFLICT (dia, producto_id, tipo, detalle) DO UPDATE SET cantidad = estadisticas.cantidad + EXCLUDED.cantidad`,
      [validos.map((e) => e.producto_id ?? 0), validos.map((e) => e.tipo), validos.map((e) => limpiarDetalle(e.tipo, e.detalle))]
    )
    res.status(204).end()
  } catch (err) {
    console.error(err)
    res.status(204).end() // las estadísticas nunca deben molestar al cliente
  }
})

export default router
