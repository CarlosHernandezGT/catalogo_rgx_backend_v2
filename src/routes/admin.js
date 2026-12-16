import { Router } from 'express'
import rateLimit from 'express-rate-limit'
import multer from 'multer'
import { pool } from '../db.js'
import { limpiarCache } from '../cache.js'
import { SQL_PRODUCTOS, SQL_CATEGORIAS } from '../queries.js'
import { credencialesValidas, crearToken, requireAdmin } from '../auth.js'
import { subidaActiva, subirFoto, ErrorFoto, LIMITE_BYTES, MAX_FOTOS } from '../fotos.js'
import gestion from './gestion.js'
import finanzas from './finanzas.js'

const router = Router()

// ---------- Login (máx. 10 intentos cada 15 minutos por IP) ----------
const limiteLogin = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Demasiados intentos. Espera unos minutos.' },
})

router.post('/login', limiteLogin, async (req, res) => {
  const { usuario, clave } = req.body ?? {}
  if (await credencialesValidas(usuario, clave)) {
    return res.json({ token: crearToken() })
  }
  res.status(401).json({ error: 'Usuario o contraseña incorrectos' })
})

// Todo lo que sigue exige sesión y nunca se guarda en caché
router.use(requireAdmin)
router.use((_req, res, next) => {
  res.set('Cache-Control', 'no-store')
  next()
})

// ---------- Configuración que el panel necesita saber ----------
router.get('/config', (_req, res) => {
  res.json({ subidaFotos: subidaActiva, maxFotos: MAX_FOTOS, limiteMB: LIMITE_BYTES / 1024 / 1024 })
})

// ---------- Subida de fotos ----------
// Las fotos se reciben en memoria (no se escriben en el disco de Render) y se mandan a Supabase
const recibirFotos = multer({
  storage: multer.memoryStorage(),
  defParamCharset: 'utf8', // nombres con tildes y ñ
  limits: { fileSize: LIMITE_BYTES, files: MAX_FOTOS },
  fileFilter: (_req, archivo, cb) => cb(null, archivo.mimetype.startsWith('image/')),
}).array('fotos', MAX_FOTOS)

const limiteSubidas = rateLimit({
  windowMs: 10 * 60 * 1000,
  limit: 100,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Demasiadas subidas seguidas. Espera unos minutos.' },
})

router.post('/fotos', limiteSubidas, (req, res) => {
  if (!subidaActiva) {
    return res.status(503).json({ error: 'La subida de fotos no está configurada en el servidor (faltan las claves de Supabase).' })
  }
  recibirFotos(req, res, async (err) => {
    if (err) {
      const mensajes = {
        LIMIT_FILE_SIZE: `Cada foto puede pesar máximo ${LIMITE_BYTES / 1024 / 1024} MB`,
        LIMIT_FILE_COUNT: `Máximo ${MAX_FOTOS} fotos a la vez`,
        LIMIT_UNEXPECTED_FILE: `Máximo ${MAX_FOTOS} fotos a la vez`,
      }
      return res.status(400).json({ error: mensajes[err.code] || 'No se pudieron recibir las fotos' })
    }
    if (!req.files?.length) return res.status(400).json({ error: 'No llegó ninguna imagen' })

    try {
      const subidas = []
      for (const archivo of req.files) subidas.push(await subirFoto(archivo))
      res.status(201).json({ fotos: subidas.map((s) => s.url) })
    } catch (e) {
      if (e instanceof ErrorFoto) return res.status(e.estado).json({ error: e.message })
      console.error(e)
      res.status(500).json({ error: 'Error al subir las fotos' })
    }
  })
})

// ---------- Pedidos, trabajos, ajustes, estadísticas y limpieza de fotos ----------
router.use(gestion)
router.use(finanzas)

// ---------- Validación ----------
function validarProducto(b = {}) {
  const errores = []

  const nombre = String(b.nombre ?? '').trim()
  if (!nombre) errores.push('El nombre es obligatorio')
  if (nombre.length > 150) errores.push('El nombre es demasiado largo')

  const precio = Number(b.precio)
  if (!Number.isFinite(precio) || precio < 0 || precio > 1_000_000) errores.push('Precio inválido')

  const descuento = Math.round(Number(b.descuento ?? 0))
  if (!Number.isFinite(descuento) || descuento < 0 || descuento > 100)
    errores.push('El descuento debe estar entre 0 y 100')

  const descuentoMonto = Math.round(Number(b.descuento_monto ?? 0) * 100) / 100
  if (!Number.isFinite(descuentoMonto) || descuentoMonto < 0 || descuentoMonto > 1_000_000)
    errores.push('Descuento en Q inválido')
  if (Number.isFinite(precio) && descuentoMonto > precio) errores.push('El descuento en Q no puede ser mayor que el precio')

  const sinMayoreo = b.precio_mayoreo === null || b.precio_mayoreo === undefined || b.precio_mayoreo === ''
  const precioMayoreo = sinMayoreo ? null : Math.round(Number(b.precio_mayoreo) * 100) / 100
  if (!sinMayoreo && (!Number.isFinite(precioMayoreo) || precioMayoreo < 0 || precioMayoreo > 1_000_000))
    errores.push('Precio por cantidad inválido')
  const cantidadMayoreo = Math.round(Number(b.cantidad_mayoreo ?? 2))
  if (!Number.isInteger(cantidadMayoreo) || cantidadMayoreo < 2 || cantidadMayoreo > 999)
    errores.push('La cantidad para el precio por cantidad debe ser entre 2 y 999')

  // Partes de color: [{ parte: 'Esfera', colores: ['Rojo'] }, { parte: 'Letras', colores: ['Blanco'] }]
  // (si llega la lista simple "colores" de la versión anterior, se toma como una sola parte)
  const partesEntrada = Array.isArray(b.colores_partes)
    ? b.colores_partes
    : Array.isArray(b.colores) && b.colores.length
      ? [{ parte: 'Color', colores: b.colores }]
      : []
  const vistasPartes = new Set()
  const coloresPartes = partesEntrada
    .map((pt) => ({
      parte: String(pt?.parte ?? '').trim().slice(0, 30),
      colores: [...new Set((Array.isArray(pt?.colores) ? pt.colores : []).map((c) => String(c).trim().slice(0, 30)).filter(Boolean))],
    }))
    .filter((pt) => pt.colores.length)
  if (coloresPartes.length > 6) errores.push('Máximo 6 partes de color')
  for (const pt of coloresPartes) {
    if (!pt.parte) errores.push('Cada parte de color necesita un nombre')
    else if (vistasPartes.has(pt.parte.toLowerCase())) errores.push(`La parte "${pt.parte}" está repetida`)
    vistasPartes.add(pt.parte.toLowerCase())
    if (pt.colores.length > 30) errores.push(`Demasiados colores en "${pt.parte}"`)
  }
  // "colores" queda como la suma de todos (para las muestras del catálogo)
  const colores = [...new Set(coloresPartes.flatMap((pt) => pt.colores))]

  const textoEtiqueta = String(b.texto_etiqueta ?? '').trim().slice(0, 60) || null

  const descuentoHasta = b.descuento_hasta ? new Date(b.descuento_hasta) : null
  if (descuentoHasta && Number.isNaN(descuentoHasta.getTime())) errores.push('Fecha de fin del descuento inválida')

  const orden = Math.round(Number(b.orden ?? 0))
  if (!Number.isFinite(orden)) errores.push('Orden inválido')

  const fotos = (Array.isArray(b.fotos) ? b.fotos : [])
    .map((f) => String(f).trim())
    .filter(Boolean)
  if (fotos.length > 12) errores.push('Máximo 12 fotos por producto')
  for (const f of fotos) {
    if (!(f.startsWith('/') || f.startsWith('https://')) || f.length > 500)
      errores.push(`Ruta de foto inválida: ${f.slice(0, 60)} (debe empezar con / o https://)`)
  }

  const categorias = [...new Set((Array.isArray(b.categorias) ? b.categorias : []).map(Number))]
  if (categorias.some((c) => !Number.isInteger(c) || c <= 0)) errores.push('Categorías inválidas')

  return {
    errores,
    datos: {
      nombre,
      material: String(b.material ?? '').trim() || null,
      dimensiones: String(b.dimensiones ?? '').trim() || null,
      descripcion: String(b.descripcion ?? '').trim() || null,
      precio,
      descuento,
      descuento_monto: descuentoMonto,
      precio_mayoreo: precioMayoreo,
      cantidad_mayoreo: cantidadMayoreo,
      colores,
      colores_partes: coloresPartes,
      personalizable: Boolean(b.personalizable),
      texto_etiqueta: textoEtiqueta,
      descuento_hasta: descuentoHasta,
      fotos,
      disponible: b.disponible === undefined ? true : Boolean(b.disponible),
      orden,
      categorias,
    },
  }
}

function errorBD(err, res) {
  if (err.code === '23503') return res.status(400).json({ error: 'Una categoría indicada no existe' })
  if (err.code === '23505') return res.status(409).json({ error: 'Ya existe un registro con ese nombre' })
  console.error(err)
  res.status(500).json({ error: 'Error interno' })
}

function idParam(req, res) {
  const id = Number(req.params.id)
  if (!Number.isInteger(id) || id <= 0) {
    res.status(400).json({ error: 'Id inválido' })
    return null
  }
  return id
}

async function leerProducto(id, cliente = pool) {
  const { rows } = await cliente.query(`SELECT * FROM (${SQL_PRODUCTOS}) t WHERE t.id = $1`, [id])
  return rows[0]
}

// ---------- Productos ----------
router.get('/productos', async (_req, res) => {
  try {
    res.json((await pool.query(SQL_PRODUCTOS)).rows)
  } catch (err) {
    errorBD(err, res)
  }
})

router.post('/productos', async (req, res) => {
  const { errores, datos: d } = validarProducto(req.body)
  if (errores.length) return res.status(400).json({ error: errores.join('. ') })

  const cliente = await pool.connect()
  try {
    await cliente.query('BEGIN')
    const { rows } = await cliente.query(
      `INSERT INTO productos (nombre, material, dimensiones, descripcion, precio, descuento, fotos, disponible, orden,
                             descuento_monto, precio_mayoreo, cantidad_mayoreo,
                             colores, personalizable, texto_etiqueta, descuento_hasta, colores_partes)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) RETURNING id`,
      [d.nombre, d.material, d.dimensiones, d.descripcion, d.precio, d.descuento, d.fotos, d.disponible, d.orden,
       d.descuento_monto, d.precio_mayoreo, d.cantidad_mayoreo,
       d.colores, d.personalizable, d.texto_etiqueta, d.descuento_hasta, JSON.stringify(d.colores_partes)]
    )
    const id = rows[0].id
    if (d.categorias.length) {
      await cliente.query(
        'INSERT INTO producto_categorias (producto_id, categoria_id) SELECT $1, unnest($2::int[])',
        [id, d.categorias]
      )
    }
    await cliente.query('COMMIT')
    limpiarCache()
    res.status(201).json(await leerProducto(id, cliente))
  } catch (err) {
    await cliente.query('ROLLBACK').catch(() => {})
    errorBD(err, res)
  } finally {
    cliente.release()
  }
})

router.put('/productos/:id', async (req, res) => {
  const id = idParam(req, res)
  if (!id) return
  const { errores, datos: d } = validarProducto(req.body)
  if (errores.length) return res.status(400).json({ error: errores.join('. ') })

  const cliente = await pool.connect()
  try {
    await cliente.query('BEGIN')
    const r = await cliente.query(
      `UPDATE productos
          SET nombre=$1, material=$2, dimensiones=$3, descripcion=$4, precio=$5, descuento=$6,
              fotos=$7, disponible=$8, orden=$9,
              descuento_monto=$10, precio_mayoreo=$11, cantidad_mayoreo=$12,
              colores=$13, personalizable=$14, texto_etiqueta=$15, descuento_hasta=$16, colores_partes=$17
        WHERE id=$18`,
      [d.nombre, d.material, d.dimensiones, d.descripcion, d.precio, d.descuento, d.fotos, d.disponible, d.orden,
       d.descuento_monto, d.precio_mayoreo, d.cantidad_mayoreo,
       d.colores, d.personalizable, d.texto_etiqueta, d.descuento_hasta, JSON.stringify(d.colores_partes), id]
    )
    if (r.rowCount === 0) {
      await cliente.query('ROLLBACK')
      return res.status(404).json({ error: 'Producto no encontrado' })
    }
    await cliente.query('DELETE FROM producto_categorias WHERE producto_id = $1', [id])
    if (d.categorias.length) {
      await cliente.query(
        'INSERT INTO producto_categorias (producto_id, categoria_id) SELECT $1, unnest($2::int[])',
        [id, d.categorias]
      )
    }
    await cliente.query('COMMIT')
    limpiarCache()
    res.json(await leerProducto(id, cliente))
  } catch (err) {
    await cliente.query('ROLLBACK').catch(() => {})
    errorBD(err, res)
  } finally {
    cliente.release()
  }
})

// Cambios rápidos: solo disponible y/o descuento
router.patch('/productos/:id', async (req, res) => {
  const id = idParam(req, res)
  if (!id) return
  const sets = []
  const vals = []
  if (req.body?.disponible !== undefined) {
    vals.push(Boolean(req.body.disponible))
    sets.push(`disponible = $${vals.length}`)
  }
  if (req.body?.descuento !== undefined) {
    const d = Math.round(Number(req.body.descuento))
    if (!Number.isFinite(d) || d < 0 || d > 100)
      return res.status(400).json({ error: 'El descuento debe estar entre 0 y 100' })
    vals.push(d)
    sets.push(`descuento = $${vals.length}`)
  }
  if (!sets.length) return res.status(400).json({ error: 'Nada que actualizar' })
  try {
    vals.push(id)
    const r = await pool.query(`UPDATE productos SET ${sets.join(', ')} WHERE id = $${vals.length}`, vals)
    if (r.rowCount === 0) return res.status(404).json({ error: 'Producto no encontrado' })
    limpiarCache()
    res.json(await leerProducto(id))
  } catch (err) {
    errorBD(err, res)
  }
})

router.delete('/productos/:id', async (req, res) => {
  const id = idParam(req, res)
  if (!id) return
  try {
    const r = await pool.query('DELETE FROM productos WHERE id = $1', [id])
    if (r.rowCount === 0) return res.status(404).json({ error: 'Producto no encontrado' })
    limpiarCache()
    res.status(204).end()
  } catch (err) {
    errorBD(err, res)
  }
})

// ---------- Descuento masivo ----------
// body: { porcentaje?: 0-100, monto?: Q, categoria_id?: número, hasta?: fecha ISO }  (sin categoria_id = todos)
// Se usa uno u otro: poner un tipo de descuento quita el otro. Con 0 se quitan ambos.
router.post('/descuentos', async (req, res) => {
  const usarMonto = req.body?.monto !== undefined && req.body?.monto !== null
  const valor = usarMonto ? Math.round(Number(req.body.monto) * 100) / 100 : Math.round(Number(req.body?.porcentaje))
  if (!Number.isFinite(valor) || valor < 0 || (!usarMonto && valor > 100))
    return res.status(400).json({ error: usarMonto ? 'Monto inválido' : 'El porcentaje debe estar entre 0 y 100' })

  const categoriaId = req.body?.categoria_id == null ? null : Number(req.body.categoria_id)
  if (categoriaId !== null && (!Number.isInteger(categoriaId) || categoriaId <= 0))
    return res.status(400).json({ error: 'Categoría inválida' })

  const hasta = req.body?.hasta ? new Date(req.body.hasta) : null
  if (hasta && Number.isNaN(hasta.getTime())) return res.status(400).json({ error: 'Fecha inválida' })

  // Un descuento en Q nunca deja el precio en negativo: se limita al precio del producto
  const sets =
    (usarMonto ? 'descuento = 0, descuento_monto = LEAST($1, precio)' : 'descuento = $1, descuento_monto = 0') +
    ', descuento_hasta = $2'
  const fechaFin = valor === 0 ? null : hasta
  try {
    const r =
      categoriaId === null
        ? await pool.query(`UPDATE productos SET ${sets}`, [valor, fechaFin])
        : await pool.query(
            `UPDATE productos SET ${sets}
              WHERE id IN (SELECT producto_id FROM producto_categorias WHERE categoria_id = $3)`,
            [valor, fechaFin, categoriaId]
          )
    limpiarCache()
    res.json({ actualizados: r.rowCount })
  } catch (err) {
    errorBD(err, res)
  }
})

// ---------- Categorías (secciones / filtros) ----------
router.get('/categorias', async (_req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT c.id, c.nombre, COUNT(pc.producto_id)::int AS productos
         FROM categorias c LEFT JOIN producto_categorias pc ON pc.categoria_id = c.id
        GROUP BY c.id ORDER BY c.id`
    )
    res.json(rows)
  } catch (err) {
    errorBD(err, res)
  }
})

function nombreCategoria(req, res) {
  const nombre = String(req.body?.nombre ?? '').trim()
  if (!nombre || nombre.length > 40) {
    res.status(400).json({ error: 'El nombre debe tener entre 1 y 40 caracteres' })
    return null
  }
  if (nombre.toUpperCase() === 'TODOS') {
    res.status(400).json({ error: '"TODOS" ya existe como botón automático' })
    return null
  }
  return nombre
}

router.post('/categorias', async (req, res) => {
  const nombre = nombreCategoria(req, res)
  if (!nombre) return
  try {
    const { rows } = await pool.query('INSERT INTO categorias (nombre) VALUES ($1) RETURNING id, nombre', [nombre])
    limpiarCache()
    res.status(201).json({ ...rows[0], productos: 0 })
  } catch (err) {
    errorBD(err, res)
  }
})

router.put('/categorias/:id', async (req, res) => {
  const id = idParam(req, res)
  if (!id) return
  const nombre = nombreCategoria(req, res)
  if (!nombre) return
  try {
    const r = await pool.query('UPDATE categorias SET nombre = $1 WHERE id = $2', [nombre, id])
    if (r.rowCount === 0) return res.status(404).json({ error: 'Categoría no encontrada' })
    limpiarCache()
    res.json({ id, nombre })
  } catch (err) {
    errorBD(err, res)
  }
})

// Borrar una categoría no borra productos, solo los desvincula
router.delete('/categorias/:id', async (req, res) => {
  const id = idParam(req, res)
  if (!id) return
  try {
    const r = await pool.query('DELETE FROM categorias WHERE id = $1', [id])
    if (r.rowCount === 0) return res.status(404).json({ error: 'Categoría no encontrada' })
    limpiarCache()
    res.status(204).end()
  } catch (err) {
    errorBD(err, res)
  }
})

export default router
