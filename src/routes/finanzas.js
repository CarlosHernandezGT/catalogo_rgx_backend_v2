// Finanzas del panel (requieren sesión): saldo, ventas, gastos, movimientos y resumen.
import { Router } from 'express'
import { pool } from '../db.js'

const router = Router()

const FECHA = /^\d{4}-\d{2}-\d{2}$/
const METODOS = ['efectivo', 'transferencia', 'deposito', 'tarjeta', 'otro']
const hoyGT = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Guatemala' })

const texto = (v, max) => {
  const t = String(v ?? '').trim().slice(0, max)
  return t || null
}
const dinero = (v) => (v === '' || v == null ? null : Math.round(Number(v) * 100) / 100)

function idParam(req, res) {
  const id = Number(req.params.id)
  if (!Number.isInteger(id) || id <= 0) {
    res.status(400).json({ error: 'Id inválido' })
    return null
  }
  return id
}

function fallo(err, res) {
  if (err.code === '23503') return res.status(400).json({ error: 'El producto o pedido indicado ya no existe' })
  console.error(err)
  res.status(500).json({ error: 'Error interno' })
}

// Rango de fechas del query (?desde=2026-12-01&hasta=2026-12-31). Por defecto: este mes.
function rango(q) {
  const hoy = hoyGT()
  const desde = FECHA.test(q.desde ?? '') ? q.desde : `${hoy.slice(0, 7)}-01`
  const hasta = FECHA.test(q.hasta ?? '') ? q.hasta : hoy
  return desde <= hasta ? [desde, hasta] : [hasta, desde]
}

// ---------- Ventas ----------
function validarVenta(b = {}) {
  const errores = []
  const fecha = FECHA.test(b.fecha ?? '') ? b.fecha : hoyGT()
  const metodo = METODOS.includes(b.metodo_pago) ? b.metodo_pago : 'efectivo'
  const especial = b.tipo_precio === 'especial'
  const pedidoId = b.pedido_id ? Number(b.pedido_id) : null
  if (pedidoId !== null && (!Number.isInteger(pedidoId) || pedidoId <= 0)) errores.push('Pedido inválido')

  const items = (Array.isArray(b.items) ? b.items : []).slice(0, 50).map((it, i) => {
    const descripcion = texto(it?.descripcion, 200)
    const cantidad = Math.round(Number(it?.cantidad))
    const precio = dinero(it?.precio_unitario)
    const lista = dinero(it?.precio_lista)
    const productoId = it?.producto_id ? Number(it.producto_id) : null
    if (!descripcion) errores.push(`Renglón ${i + 1}: falta la descripción`)
    if (!Number.isInteger(cantidad) || cantidad < 1 || cantidad > 100000) errores.push(`Renglón ${i + 1}: cantidad inválida`)
    if (precio === null || !Number.isFinite(precio) || precio < 0) errores.push(`Renglón ${i + 1}: precio inválido`)
    if (lista !== null && (!Number.isFinite(lista) || lista < 0)) errores.push(`Renglón ${i + 1}: precio normal inválido`)
    if (productoId !== null && (!Number.isInteger(productoId) || productoId <= 0)) errores.push(`Renglón ${i + 1}: producto inválido`)
    return { productoId, descripcion, cantidad, precio, lista }
  })
  if (!items.length) errores.push('Agrega al menos un producto o pieza')

  return {
    errores,
    d: {
      fecha, cliente: texto(b.cliente, 80), pedidoId, metodo,
      tipo: especial ? 'especial' : 'normal',
      motivo: especial ? texto(b.motivo_precio, 60) : null,
      notas: texto(b.notas, 1000), items,
    },
  }
}

const SQL_VENTAS = `
  SELECT v.id, to_char(v.fecha, 'YYYY-MM-DD') AS fecha, v.cliente, v.pedido_id, v.metodo_pago,
         v.tipo_precio, v.motivo_precio, v.notas, v.automatica,
         SUM(i.cantidad * i.precio_unitario)::float AS total,
         SUM(i.cantidad * GREATEST(COALESCE(i.precio_lista, i.precio_unitario) - i.precio_unitario, 0))::float AS descuento,
         json_agg(json_build_object(
           'producto_id', i.producto_id, 'descripcion', i.descripcion, 'cantidad', i.cantidad,
           'precio_lista', i.precio_lista::float, 'precio_unitario', i.precio_unitario::float
         ) ORDER BY i.id) AS items
    FROM ventas v JOIN venta_items i ON i.venta_id = v.id`

async function guardarItems(cliente, ventaId, items) {
  await cliente.query(
    `INSERT INTO venta_items (venta_id, producto_id, descripcion, cantidad, precio_lista, precio_unitario)
     SELECT $1, * FROM unnest($2::int[], $3::text[], $4::int[], $5::numeric[], $6::numeric[])`,
    [
      ventaId,
      items.map((x) => x.productoId),
      items.map((x) => x.descripcion),
      items.map((x) => x.cantidad),
      items.map((x) => x.lista),
      items.map((x) => x.precio),
    ]
  )
}

async function leerVenta(id, cliente = pool) {
  const { rows } = await cliente.query(`${SQL_VENTAS} WHERE v.id = $1 GROUP BY v.id`, [id])
  return rows[0]
}

router.get('/ventas', async (req, res) => {
  const [desde, hasta] = rango(req.query)
  try {
    const { rows } = await pool.query(
      `${SQL_VENTAS} WHERE v.fecha BETWEEN $1 AND $2 GROUP BY v.id ORDER BY v.fecha DESC, v.id DESC`,
      [desde, hasta]
    )
    res.json({ desde, hasta, ventas: rows })
  } catch (err) {
    fallo(err, res)
  }
})

router.post('/ventas', async (req, res) => {
  const { errores, d } = validarVenta(req.body)
  if (errores.length) return res.status(400).json({ error: errores.join('. ') })
  const cliente = await pool.connect()
  try {
    await cliente.query('BEGIN')
    const { rows } = await cliente.query(
      `INSERT INTO ventas (fecha, cliente, pedido_id, metodo_pago, tipo_precio, motivo_precio, notas)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
      [d.fecha, d.cliente, d.pedidoId, d.metodo, d.tipo, d.motivo, d.notas]
    )
    await guardarItems(cliente, rows[0].id, d.items)
    await cliente.query('COMMIT')
    res.status(201).json(await leerVenta(rows[0].id))
  } catch (err) {
    await cliente.query('ROLLBACK').catch(() => {})
    fallo(err, res)
  } finally {
    cliente.release()
  }
})

router.put('/ventas/:id', async (req, res) => {
  const id = idParam(req, res)
  if (!id) return
  const { errores, d } = validarVenta(req.body)
  if (errores.length) return res.status(400).json({ error: errores.join('. ') })
  const cliente = await pool.connect()
  try {
    await cliente.query('BEGIN')
    const r = await cliente.query(
      `UPDATE ventas SET fecha=$1, cliente=$2, pedido_id=$3, metodo_pago=$4, tipo_precio=$5, motivo_precio=$6, notas=$7,
              automatica=false
        WHERE id=$8`,
      [d.fecha, d.cliente, d.pedidoId, d.metodo, d.tipo, d.motivo, d.notas, id]
    )
    if (!r.rowCount) {
      await cliente.query('ROLLBACK')
      return res.status(404).json({ error: 'Venta no encontrada' })
    }
    await cliente.query('DELETE FROM venta_items WHERE venta_id = $1', [id])
    await guardarItems(cliente, id, d.items)
    await cliente.query('COMMIT')
    res.json(await leerVenta(id))
  } catch (err) {
    await cliente.query('ROLLBACK').catch(() => {})
    fallo(err, res)
  } finally {
    cliente.release()
  }
})

router.delete('/ventas/:id', async (req, res) => {
  const id = idParam(req, res)
  if (!id) return
  try {
    const r = await pool.query('DELETE FROM ventas WHERE id = $1', [id])
    if (!r.rowCount) return res.status(404).json({ error: 'Venta no encontrada' })
    res.status(204).end()
  } catch (err) {
    fallo(err, res)
  }
})

// ---------- Gastos ----------
function validarGasto(b = {}) {
  const errores = []
  const categoria = texto(b.categoria, 80)
  const descripcion = texto(b.descripcion, 200)
  const monto = dinero(b.monto)
  if (!categoria) errores.push('Elige una categoría')
  if (!descripcion) errores.push('Escribe qué compraste')
  if (monto === null || !Number.isFinite(monto) || monto < 0 || monto > 10_000_000) errores.push('Monto inválido')
  return {
    errores,
    d: {
      fecha: FECHA.test(b.fecha ?? '') ? b.fecha : hoyGT(),
      categoria, descripcion, monto, proveedor: texto(b.proveedor, 80), notas: texto(b.notas, 1000),
    },
  }
}

const COLS_GASTO = `id, to_char(fecha, 'YYYY-MM-DD') AS fecha, categoria, descripcion, monto::float AS monto, proveedor, notas`

router.get('/gastos', async (req, res) => {
  const [desde, hasta] = rango(req.query)
  try {
    const { rows } = await pool.query(
      `SELECT ${COLS_GASTO} FROM gastos WHERE fecha BETWEEN $1 AND $2 ORDER BY fecha DESC, id DESC`,
      [desde, hasta]
    )
    res.json({ desde, hasta, gastos: rows })
  } catch (err) {
    fallo(err, res)
  }
})

router.post('/gastos', async (req, res) => {
  const { errores, d } = validarGasto(req.body)
  if (errores.length) return res.status(400).json({ error: errores.join('. ') })
  try {
    const { rows } = await pool.query(
      `INSERT INTO gastos (fecha, categoria, descripcion, monto, proveedor, notas)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING ${COLS_GASTO}`,
      [d.fecha, d.categoria, d.descripcion, d.monto, d.proveedor, d.notas]
    )
    res.status(201).json(rows[0])
  } catch (err) {
    fallo(err, res)
  }
})

router.put('/gastos/:id', async (req, res) => {
  const id = idParam(req, res)
  if (!id) return
  const { errores, d } = validarGasto(req.body)
  if (errores.length) return res.status(400).json({ error: errores.join('. ') })
  try {
    const { rows } = await pool.query(
      `UPDATE gastos SET fecha=$1, categoria=$2, descripcion=$3, monto=$4, proveedor=$5, notas=$6
        WHERE id=$7 RETURNING ${COLS_GASTO}`,
      [d.fecha, d.categoria, d.descripcion, d.monto, d.proveedor, d.notas, id]
    )
    if (!rows.length) return res.status(404).json({ error: 'Gasto no encontrado' })
    res.json(rows[0])
  } catch (err) {
    fallo(err, res)
  }
})

router.delete('/gastos/:id', async (req, res) => {
  const id = idParam(req, res)
  if (!id) return
  try {
    const r = await pool.query('DELETE FROM gastos WHERE id = $1', [id])
    if (!r.rowCount) return res.status(404).json({ error: 'Gasto no encontrado' })
    res.status(204).end()
  } catch (err) {
    fallo(err, res)
  }
})

// ---------- Resumen ----------
// ---------- Saldo actual ----------
// Saldo = saldo inicial + ventas - gastos + otros ingresos - retiros, desde la fecha del saldo inicial.
// No depende del periodo elegido: es tu dinero de hoy.
async function leerInicial(db = pool) {
  const { rows } = await db.query("SELECT valor FROM configuracion WHERE clave = 'saldo_inicial'")
  const v = rows[0]?.valor ?? {}
  return { monto: Number(v.monto) || 0, fecha: FECHA.test(v.fecha ?? '') ? v.fecha : null }
}

router.get('/finanzas/saldo', async (_req, res) => {
  try {
    const inicial = await leerInicial()
    const desde = inicial.fecha ?? '1900-01-01'
    const [ventas, gastos, movs, hoy, ultimos] = await Promise.all([
      pool.query(
        `SELECT COALESCE(SUM(i.cantidad * i.precio_unitario), 0)::float AS total
           FROM ventas v JOIN venta_items i ON i.venta_id = v.id WHERE v.fecha >= $1`, [desde]),
      pool.query('SELECT COALESCE(SUM(monto), 0)::float AS total FROM gastos WHERE fecha >= $1', [desde]),
      pool.query(
        `SELECT COALESCE(SUM(monto) FILTER (WHERE tipo = 'ingreso'), 0)::float AS ingresos,
                COALESCE(SUM(monto) FILTER (WHERE tipo = 'retiro'), 0)::float AS retiros
           FROM movimientos WHERE fecha >= $1`, [desde]),
      // Lo que entró y salió hoy
      pool.query(
        `SELECT
           COALESCE((SELECT SUM(i.cantidad * i.precio_unitario) FROM ventas v JOIN venta_items i ON i.venta_id = v.id WHERE v.fecha = $1), 0)
         + COALESCE((SELECT SUM(monto) FROM movimientos WHERE tipo = 'ingreso' AND fecha = $1), 0) AS entro,
           COALESCE((SELECT SUM(monto) FROM gastos WHERE fecha = $1), 0)
         + COALESCE((SELECT SUM(monto) FROM movimientos WHERE tipo = 'retiro' AND fecha = $1), 0) AS salio`, [hoyGT()]),
      // Últimos 10 movimientos de todo tipo
      pool.query(
        `SELECT * FROM (
           SELECT 'venta' AS tipo, v.id, to_char(v.fecha, 'YYYY-MM-DD') AS fecha, v.creado_en,
                  COALESCE(NULLIF(v.cliente, ''), 'Venta #' || v.id) AS descripcion,
                  (SELECT SUM(i.cantidad * i.precio_unitario) FROM venta_items i WHERE i.venta_id = v.id)::float AS monto
             FROM ventas v WHERE v.fecha >= $1
           UNION ALL
           SELECT 'gasto', g.id, to_char(g.fecha, 'YYYY-MM-DD'), g.creado_en, g.descripcion, -g.monto::float FROM gastos g WHERE g.fecha >= $1
           UNION ALL
           SELECT m.tipo, m.id, to_char(m.fecha, 'YYYY-MM-DD'), m.creado_en, m.descripcion,
                  CASE WHEN m.tipo = 'retiro' THEN -m.monto ELSE m.monto END::float
             FROM movimientos m WHERE m.fecha >= $1
         ) x ORDER BY fecha DESC, creado_en DESC LIMIT 10`, [desde]),
    ])
    const r = (n) => Math.round(n * 100) / 100
    const v = ventas.rows[0].total, g = gastos.rows[0].total
    const { ingresos, retiros } = movs.rows[0]
    res.json({
      inicial,
      ventas: v, gastos: g, ingresos, retiros,
      saldo: r(inicial.monto + v - g + ingresos - retiros),
      hoy: { entro: r(Number(hoy.rows[0].entro)), salio: r(Number(hoy.rows[0].salio)) },
      ultimos: ultimos.rows.map(({ creado_en, ...m }) => m),
    })
  } catch (err) {
    fallo(err, res)
  }
})

router.put('/finanzas/saldo-inicial', async (req, res) => {
  const monto = dinero(req.body?.monto)
  const fecha = req.body?.fecha || null
  if (monto == null || !Number.isFinite(monto) || Math.abs(monto) > 10_000_000) return res.status(400).json({ error: 'Monto inválido' })
  if (fecha && (!FECHA.test(fecha) || fecha > hoyGT())) return res.status(400).json({ error: 'Fecha inválida (no puede ser futura)' })
  try {
    await pool.query(
      `INSERT INTO configuracion (clave, valor, actualizado) VALUES ('saldo_inicial', $1, now())
       ON CONFLICT (clave) DO UPDATE SET valor = EXCLUDED.valor, actualizado = now()`,
      [JSON.stringify({ monto, fecha })]
    )
    res.json({ monto, fecha })
  } catch (err) {
    fallo(err, res)
  }
})

// ---------- Otros ingresos y retiros ----------
const COLS_MOV = `id, to_char(fecha, 'YYYY-MM-DD') AS fecha, tipo, descripcion, monto::float AS monto, notas`

function validarMovimiento(b = {}) {
  const errores = []
  const fecha = FECHA.test(b.fecha ?? '') ? b.fecha : hoyGT()
  const tipo = b.tipo === 'retiro' ? 'retiro' : b.tipo === 'ingreso' ? 'ingreso' : null
  const descripcion = texto(b.descripcion, 200)
  const monto = dinero(b.monto)
  if (!tipo) errores.push('Tipo inválido')
  if (!descripcion) errores.push('Escribe una descripción')
  if (monto == null || !(monto > 0) || monto > 10_000_000) errores.push('El monto debe ser mayor a 0')
  if (fecha > hoyGT()) errores.push('La fecha no puede ser futura')
  return { errores, d: { fecha, tipo, descripcion, monto, notas: texto(b.notas, 500) } }
}

router.get('/movimientos', async (req, res) => {
  const [desde, hasta] = rango(req.query)
  try {
    const { rows } = await pool.query(
      `SELECT ${COLS_MOV} FROM movimientos WHERE fecha BETWEEN $1 AND $2 ORDER BY fecha DESC, id DESC`, [desde, hasta])
    res.json({ desde, hasta, movimientos: rows })
  } catch (err) {
    fallo(err, res)
  }
})

router.post('/movimientos', async (req, res) => {
  const { errores, d } = validarMovimiento(req.body)
  if (errores.length) return res.status(400).json({ error: errores.join('. ') })
  try {
    const { rows } = await pool.query(
      `INSERT INTO movimientos (fecha, tipo, descripcion, monto, notas) VALUES ($1,$2,$3,$4,$5) RETURNING ${COLS_MOV}`,
      [d.fecha, d.tipo, d.descripcion, d.monto, d.notas])
    res.status(201).json(rows[0])
  } catch (err) {
    fallo(err, res)
  }
})

router.put('/movimientos/:id', async (req, res) => {
  const id = idParam(req, res)
  if (!id) return
  const { errores, d } = validarMovimiento(req.body)
  if (errores.length) return res.status(400).json({ error: errores.join('. ') })
  try {
    const { rows } = await pool.query(
      `UPDATE movimientos SET fecha=$1, tipo=$2, descripcion=$3, monto=$4, notas=$5 WHERE id=$6 RETURNING ${COLS_MOV}`,
      [d.fecha, d.tipo, d.descripcion, d.monto, d.notas, id])
    if (!rows.length) return res.status(404).json({ error: 'Movimiento no encontrado' })
    res.json(rows[0])
  } catch (err) {
    fallo(err, res)
  }
})

router.delete('/movimientos/:id', async (req, res) => {
  const id = idParam(req, res)
  if (!id) return
  try {
    const r = await pool.query('DELETE FROM movimientos WHERE id = $1', [id])
    if (!r.rowCount) return res.status(404).json({ error: 'Movimiento no encontrado' })
    res.status(204).end()
  } catch (err) {
    fallo(err, res)
  }
})

router.get('/finanzas/resumen', async (req, res) => {
  const [desde, hasta] = rango(req.query)
  const p = [desde, hasta]
  try {
    const [totales, gastos, porCategoria, porMetodo, masVendidos, porMes, especiales] = await Promise.all([
      pool.query(
        `SELECT COUNT(DISTINCT v.id)::int AS ventas, COALESCE(SUM(i.cantidad), 0)::int AS piezas,
                COALESCE(SUM(i.cantidad * i.precio_unitario), 0)::float AS ingresos
           FROM ventas v JOIN venta_items i ON i.venta_id = v.id WHERE v.fecha BETWEEN $1 AND $2`, p),
      pool.query(`SELECT COALESCE(SUM(monto), 0)::float AS total, COUNT(*)::int AS n FROM gastos WHERE fecha BETWEEN $1 AND $2`, p),
      pool.query(
        `SELECT categoria, SUM(monto)::float AS total, COUNT(*)::int AS n FROM gastos
          WHERE fecha BETWEEN $1 AND $2 GROUP BY categoria ORDER BY total DESC`, p),
      pool.query(
        `SELECT v.metodo_pago, SUM(i.cantidad * i.precio_unitario)::float AS total
           FROM ventas v JOIN venta_items i ON i.venta_id = v.id
          WHERE v.fecha BETWEEN $1 AND $2 GROUP BY v.metodo_pago ORDER BY total DESC`, p),
      // Más vendidos: por producto del catálogo; las piezas personalizadas se agrupan juntas
      pool.query(
        `SELECT i.producto_id,
                CASE WHEN i.producto_id IS NULL THEN 'Piezas personalizadas' ELSE COALESCE(pr.nombre, MAX(i.descripcion)) END AS nombre,
                pr.fotos[1] AS foto,
                SUM(i.cantidad)::int AS cantidad, SUM(i.cantidad * i.precio_unitario)::float AS total
           FROM venta_items i JOIN ventas v ON v.id = i.venta_id
           LEFT JOIN productos pr ON pr.id = i.producto_id
          WHERE v.fecha BETWEEN $1 AND $2
          GROUP BY i.producto_id, pr.nombre, pr.fotos
          ORDER BY cantidad DESC, total DESC LIMIT 15`, p),
      // Últimos 12 meses hasta la fecha final, para la gráfica
      pool.query(
        `WITH meses AS (
           SELECT to_char(m, 'YYYY-MM') AS mes
             FROM generate_series(date_trunc('month', $1::date) - interval '11 months', date_trunc('month', $1::date), interval '1 month') m)
         SELECT meses.mes,
                COALESCE((SELECT SUM(i.cantidad * i.precio_unitario) FROM ventas v JOIN venta_items i ON i.venta_id = v.id
                           WHERE to_char(v.fecha, 'YYYY-MM') = meses.mes), 0)::float AS ingresos,
                COALESCE((SELECT SUM(g.monto) FROM gastos g WHERE to_char(g.fecha, 'YYYY-MM') = meses.mes), 0)::float AS gastos
           FROM meses ORDER BY meses.mes`, [hasta]),
      pool.query(
        `SELECT COUNT(DISTINCT v.id)::int AS ventas,
                COALESCE(SUM(i.cantidad * GREATEST(COALESCE(i.precio_lista, i.precio_unitario) - i.precio_unitario, 0)), 0)::float AS descuento
           FROM ventas v JOIN venta_items i ON i.venta_id = v.id
          WHERE v.fecha BETWEEN $1 AND $2 AND v.tipo_precio = 'especial'`, p),
    ])
    const t = totales.rows[0]
    res.json({
      desde, hasta,
      ingresos: t.ingresos, ventas: t.ventas, piezas: t.piezas,
      gastos: gastos.rows[0].total, num_gastos: gastos.rows[0].n,
      ganancia: Math.round((t.ingresos - gastos.rows[0].total) * 100) / 100,
      ticket_promedio: t.ventas ? Math.round((t.ingresos / t.ventas) * 100) / 100 : 0,
      especiales: especiales.rows[0],
      por_categoria: porCategoria.rows,
      por_metodo: porMetodo.rows,
      mas_vendidos: masVendidos.rows,
      por_mes: porMes.rows,
    })
  } catch (err) {
    fallo(err, res)
  }
})

export default router
