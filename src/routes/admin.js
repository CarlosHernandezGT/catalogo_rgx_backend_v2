import { Router } from 'express'
import rateLimit from 'express-rate-limit'
import { pool } from '../db.js'
import { limpiarCache } from '../cache.js'
import { SQL_PRODUCTOS, SQL_CATEGORIAS } from '../queries.js'
import { credencialesValidas, crearToken, requireAdmin } from '../auth.js'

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

// Todo lo que sigue exige sesión
router.use(requireAdmin)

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
      `INSERT INTO productos (nombre, material, dimensiones, descripcion, precio, descuento, fotos, disponible, orden)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
      [d.nombre, d.material, d.dimensiones, d.descripcion, d.precio, d.descuento, d.fotos, d.disponible, d.orden]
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
              fotos=$7, disponible=$8, orden=$9
        WHERE id=$10`,
      [d.nombre, d.material, d.dimensiones, d.descripcion, d.precio, d.descuento, d.fotos, d.disponible, d.orden, id]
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
// body: { porcentaje: 0-100, categoria_id?: número }  (sin categoria_id = todos los productos)
router.post('/descuentos', async (req, res) => {
  const porcentaje = Math.round(Number(req.body?.porcentaje))
  if (!Number.isFinite(porcentaje) || porcentaje < 0 || porcentaje > 100)
    return res.status(400).json({ error: 'El porcentaje debe estar entre 0 y 100' })

  const categoriaId = req.body?.categoria_id == null ? null : Number(req.body.categoria_id)
  if (categoriaId !== null && (!Number.isInteger(categoriaId) || categoriaId <= 0))
    return res.status(400).json({ error: 'Categoría inválida' })

  try {
    const r =
      categoriaId === null
        ? await pool.query('UPDATE productos SET descuento = $1', [porcentaje])
        : await pool.query(
            `UPDATE productos SET descuento = $1
              WHERE id IN (SELECT producto_id FROM producto_categorias WHERE categoria_id = $2)`,
            [porcentaje, categoriaId]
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
