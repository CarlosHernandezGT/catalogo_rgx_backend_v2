// Rutas del panel (requieren sesión): ajustes, trabajos, pedidos, estadísticas y limpieza de fotos.
import { Router } from 'express'
import { pool } from '../db.js'
import { limpiarCache } from '../cache.js'
import { subidaActiva, listarFotos, borrarFotos, ErrorFoto } from '../fotos.js'

const router = Router()

const texto = (v, max) => {
  const t = String(v ?? '').trim().slice(0, max)
  return t || null
}

function idParam(req, res) {
  const id = Number(req.params.id)
  if (!Number.isInteger(id) || id <= 0) {
    res.status(400).json({ error: 'Id inválido' })
    return null
  }
  return id
}

function fallo(err, res) {
  if (err instanceof ErrorFoto) return res.status(err.estado).json({ error: err.message })
  console.error(err)
  res.status(500).json({ error: 'Error interno' })
}

const esFoto = (f) => typeof f === 'string' && (f.startsWith('/') || f.startsWith('https://') || f.startsWith('http://')) && f.length <= 500

// ---------- Ajustes ----------
const HEX = /^#[0-9a-f]{6}$/i

function listaDeTextos(v, que, max) {
  if (!Array.isArray(v) || v.length > 40) throw new Error(`Máximo 40 ${que}`)
  const vistos = new Set()
  const lista = []
  for (const x of v) {
    const t = texto(x, max)
    if (t && !vistos.has(t.toLowerCase())) {
      vistos.add(t.toLowerCase())
      lista.push(t)
    }
  }
  if (!lista.length) throw new Error(`Deja al menos uno en ${que}`)
  return lista
}

const VALIDAR_CONFIG = {
  aviso(v) {
    const t = texto(v?.texto, 160)
    const enlace = texto(v?.enlace, 300)
    if (enlace && !/^(https:\/\/|#)/.test(enlace)) throw new Error('El enlace del aviso debe empezar con https:// o #')
    return { activo: Boolean(v?.activo) && Boolean(t), texto: t ?? '', enlace }
  },
  colores(v) {
    if (!Array.isArray(v) || v.length > 30) throw new Error('Máximo 30 colores')
    const vistos = new Set()
    return v.map((c) => {
      const nombre = texto(c?.nombre, 30)
      if (!nombre) throw new Error('Cada color necesita un nombre')
      if (!HEX.test(c?.hex ?? '')) throw new Error(`Color inválido para "${nombre}"`)
      if (vistos.has(nombre.toLowerCase())) throw new Error(`"${nombre}" está repetido`)
      vistos.add(nombre.toLowerCase())
      return { nombre, hex: c.hex.toLowerCase() }
    })
  },
  // Vitrina de modelos externos (MakerWorld): buscador, temas y modelos destacados
  vitrina(v) {
    const url = (u) => {
      const t = texto(u, 300)
      if (!t) return null
      if (!/^https:\/\//.test(t)) throw new Error(`El enlace debe empezar con https://: ${t.slice(0, 40)}`)
      return t
    }
    const temas = (Array.isArray(v?.temas) ? v.temas : []).slice(0, 12).map((t) => ({
      nombre: texto(t?.nombre, 30),
      busqueda: texto(t?.busqueda, 60),
    })).filter((t) => t.nombre && t.busqueda)
    const destacados = (Array.isArray(v?.destacados) ? v.destacados : []).slice(0, 12).map((d) => {
      const enlace = url(d?.enlace)
      const titulo = texto(d?.titulo, 80)
      if (!titulo || !enlace) throw new Error('Cada modelo destacado necesita título y enlace')
      const foto = texto(d?.foto, 500)
      if (foto && !esFoto(foto)) throw new Error(`Foto inválida en "${titulo}"`)
      return { titulo, enlace, foto, nota: texto(d?.nota, 120) }
    })
    return {
      activo: Boolean(v?.activo),
      titulo: texto(v?.titulo, 80) ?? '¿No encuentras lo que buscas?',
      texto: texto(v?.texto, 300) ?? '',
      temas,
      destacados,
    }
  },
  categorias_gasto: (v) => listaDeTextos(v, 'categorías', 80),
  motivos_precio: (v) => listaDeTextos(v, 'motivos', 60),
  // [{ nombre: 'PLA', colores: [{ nombre, hex }] }, ...]
  materiales(v) {
    if (!Array.isArray(v) || v.length > 20) throw new Error('Máximo 20 materiales')
    const vistos = new Set()
    return v.map((m) => {
      const nombre = texto(m?.nombre, 30)
      if (!nombre) throw new Error('Cada material necesita un nombre')
      if (vistos.has(nombre.toLowerCase())) throw new Error(`El material "${nombre}" está repetido`)
      vistos.add(nombre.toLowerCase())
      let colores
      try {
        colores = VALIDAR_CONFIG.colores(m?.colores ?? [])
      } catch (e) {
        throw new Error(`${nombre}: ${e.message}`)
      }
      return { nombre, colores }
    })
  },
  calculadora(v) {
    const num = (k, min = 0, max = 1_000_000) => {
      const n = Number(v?.[k])
      if (!Number.isFinite(n) || n < min || n > max) throw new Error(`Valor inválido en "${k}"`)
      return n
    }
    const margenes = (Array.isArray(v?.margenes) ? v.margenes : []).slice(0, 8).map((m) => ({
      hasta: m?.hasta === null || m?.hasta === '' ? null : Number(m.hasta),
      pct: Number(m?.pct),
    }))
    if (!margenes.length || margenes.some((m) => !Number.isFinite(m.pct) || m.pct < 0 || (m.hasta !== null && !Number.isFinite(m.hasta))))
      throw new Error('Revisa los márgenes')
    return {
      precio_rollo: num('precio_rollo'), gramos_rollo: num('gramos_rollo', 1), viaje: num('viaje'),
      rollos_por_viaje: num('rollos_por_viaje', 1), desperdicio_pct: num('desperdicio_pct', 0, 100),
      kw: num('kw', 0, 10), precio_kwh: num('precio_kwh'), desgaste_hora: num('desgaste_hora'),
      valor_hora: num('valor_hora'), horas_una_placa: num('horas_una_placa', 0, 100),
      horas_por_placa_extra: num('horas_por_placa_extra', 0, 100), margenes,
      piso_pct: num('piso_pct', 0, 1000), descuento_conocidos_pct: num('descuento_conocidos_pct', 0, 100),
      redondeo: num('redondeo', 0, 1000),
    }
  },
}

router.get('/ajustes', async (_req, res) => {
  try {
    const { rows } = await pool.query('SELECT clave, valor FROM configuracion')
    res.json(Object.fromEntries(rows.map((r) => [r.clave, r.valor])))
  } catch (err) {
    fallo(err, res)
  }
})

router.put('/ajustes/:clave', async (req, res) => {
  const validar = VALIDAR_CONFIG[req.params.clave]
  if (!validar) return res.status(404).json({ error: 'Ajuste desconocido' })
  let valor
  try {
    valor = validar(req.body)
  } catch (e) {
    return res.status(400).json({ error: e.message })
  }
  try {
    await pool.query(
      `INSERT INTO configuracion (clave, valor, actualizado) VALUES ($1, $2, now())
       ON CONFLICT (clave) DO UPDATE SET valor = EXCLUDED.valor, actualizado = now()`,
      [req.params.clave, JSON.stringify(valor)]
    )
    limpiarCache()
    res.json(valor)
  } catch (err) {
    fallo(err, res)
  }
})

// ---------- Trabajos entregados ----------
const MAX_FOTOS_TRABAJO = 3

function validarTrabajo(b = {}) {
  const titulo = texto(b.titulo, 120)
  // Acepta la lista "fotos" (1 a 3) o, por compatibilidad, una sola "foto"
  const lista = Array.isArray(b.fotos) ? b.fotos : b.foto ? [b.foto] : []
  const fotos = [...new Set(lista.map((x) => String(x ?? '').trim()))].filter(esFoto).slice(0, MAX_FOTOS_TRABAJO)
  const errores = []
  if (!titulo) errores.push('El título es obligatorio')
  if (!fotos.length) errores.push('Sube al menos una foto')
  return {
    errores,
    d: {
      titulo, descripcion: texto(b.descripcion, 500), fotos, foto: fotos[0],
      visible: b.visible !== false, orden: Math.round(Number(b.orden) || 0),
    },
  }
}

router.get('/trabajos', async (_req, res) => {
  try {
    res.json((await pool.query('SELECT * FROM trabajos ORDER BY orden, id DESC')).rows)
  } catch (err) {
    fallo(err, res)
  }
})

router.post('/trabajos', async (req, res) => {
  const { errores, d } = validarTrabajo(req.body)
  if (errores.length) return res.status(400).json({ error: errores.join('. ') })
  try {
    const { rows } = await pool.query(
      'INSERT INTO trabajos (titulo, descripcion, foto, fotos, visible, orden) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *',
      [d.titulo, d.descripcion, d.foto, d.fotos, d.visible, d.orden]
    )
    limpiarCache()
    res.status(201).json(rows[0])
  } catch (err) {
    fallo(err, res)
  }
})

router.put('/trabajos/:id', async (req, res) => {
  const id = idParam(req, res)
  if (!id) return
  const { errores, d } = validarTrabajo(req.body)
  if (errores.length) return res.status(400).json({ error: errores.join('. ') })
  try {
    const { rows } = await pool.query(
      'UPDATE trabajos SET titulo=$1, descripcion=$2, foto=$3, fotos=$4, visible=$5, orden=$6 WHERE id=$7 RETURNING *',
      [d.titulo, d.descripcion, d.foto, d.fotos, d.visible, d.orden, id]
    )
    if (!rows.length) return res.status(404).json({ error: 'Trabajo no encontrado' })
    limpiarCache()
    res.json(rows[0])
  } catch (err) {
    fallo(err, res)
  }
})

router.delete('/trabajos/:id', async (req, res) => {
  const id = idParam(req, res)
  if (!id) return
  try {
    const r = await pool.query('DELETE FROM trabajos WHERE id = $1', [id])
    if (!r.rowCount) return res.status(404).json({ error: 'Trabajo no encontrado' })
    limpiarCache()
    res.status(204).end()
  } catch (err) {
    fallo(err, res)
  }
})

// ---------- Pedidos ----------
const ESTADOS = ['nuevo', 'cotizado', 'imprimiendo', 'listo', 'entregado', 'cancelado']
const hoyGT = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Guatemala' })

const SQL_PEDIDO = `SELECT pedidos.*, total::float AS total,
         (SELECT v.id FROM ventas v WHERE v.pedido_id = pedidos.id ORDER BY v.id LIMIT 1) AS venta_id,
         (SELECT v.automatica FROM ventas v WHERE v.pedido_id = pedidos.id ORDER BY v.id LIMIT 1) AS venta_automatica
    FROM pedidos`

// Mantiene la venta del pedido al día con su estado:
// - Entregado y sin venta (y con total) -> crea la venta automática (1 renglón con el total, efectivo, fecha de hoy).
// - Entregado con venta automática -> actualiza cliente y monto si cambiaron.
// - Cualquier otro estado -> quita la venta automática (las que registraste o editaste a mano no se tocan).
// Devuelve qué hizo: 'creada' | 'quitada' | 'sin_total' | null
async function sincronizarVenta(db, pedido) {
  const { rows: ventas } = await db.query('SELECT id, automatica FROM ventas WHERE pedido_id = $1 ORDER BY id', [pedido.id])
  const auto = ventas.find((v) => v.automatica)

  if (pedido.estado !== 'entregado') {
    if (!auto) return null
    await db.query('DELETE FROM ventas WHERE pedido_id = $1 AND automatica', [pedido.id])
    return 'quitada'
  }

  const descripcion = (
    (pedido.descripcion || `Pedido #${pedido.id}`).split('\n')[0].slice(0, 170) +
    (pedido.cantidad > 1 ? ` (${pedido.cantidad} pzas)` : '')
  ).slice(0, 200)

  if (auto) {
    if (pedido.total == null) return null
    await db.query('UPDATE ventas SET cliente = $1 WHERE id = $2', [pedido.cliente, auto.id])
    await db.query('UPDATE venta_items SET descripcion = $1, precio_unitario = $2 WHERE venta_id = $3', [descripcion, pedido.total, auto.id])
    return null
  }
  if (ventas.length) return null // ya registraste la venta a mano
  if (pedido.total == null) return 'sin_total'

  const { rows } = await db.query(
    `INSERT INTO ventas (fecha, cliente, pedido_id, metodo_pago, tipo_precio, notas, automatica)
     VALUES ($1, $2, $3, 'efectivo', 'normal', 'Registrada al entregar el pedido', true) RETURNING id`,
    [hoyGT(), pedido.cliente, pedido.id]
  )
  await db.query(
    `INSERT INTO venta_items (venta_id, producto_id, descripcion, cantidad, precio_lista, precio_unitario)
     VALUES ($1, NULL, $2, 1, NULL, $3)`,
    [rows[0].id, descripcion, pedido.total]
  )
  return 'creada'
}

// Guarda el pedido y su venta en una sola transacción y devuelve el pedido con venta_id y lo que pasó con la venta.
async function guardarConVenta(res, escribir, codigo = 200) {
  const db = await pool.connect()
  try {
    await db.query('BEGIN')
    const pedido = await escribir(db)
    if (!pedido) {
      await db.query('ROLLBACK')
      return res.status(404).json({ error: 'Pedido no encontrado' })
    }
    const venta = await sincronizarVenta(db, pedido)
    const { rows } = await db.query(`${SQL_PEDIDO} WHERE pedidos.id = $1`, [pedido.id])
    await db.query('COMMIT')
    res.status(codigo).json({ ...rows[0], venta })
  } catch (err) {
    await db.query('ROLLBACK').catch(() => {})
    fallo(err, res)
  } finally {
    db.release()
  }
}

function validarPedido(b = {}) {
  const errores = []
  const cliente = texto(b.cliente, 80)
  if (!cliente) errores.push('El nombre del cliente es obligatorio')
  const cantidad = b.cantidad === '' || b.cantidad == null ? null : Math.round(Number(b.cantidad))
  if (cantidad !== null && (!Number.isInteger(cantidad) || cantidad < 1)) errores.push('Cantidad inválida')
  const total = b.total === '' || b.total == null ? null : Math.round(Number(b.total) * 100) / 100
  if (total !== null && (!Number.isFinite(total) || total < 0)) errores.push('Total inválido')
  const estado = ESTADOS.includes(b.estado) ? b.estado : 'nuevo'
  const fotos = (Array.isArray(b.fotos) ? b.fotos : []).filter(esFoto).slice(0, 12)
  return {
    errores,
    d: {
      cliente, contacto: texto(b.contacto, 80), descripcion: texto(b.descripcion, 2000), medidas: texto(b.medidas, 120),
      cantidad, total, estado, notas: texto(b.notas, 2000), fotos,
      enlace: /^https:\/\//.test(String(b.enlace_modelo ?? '').trim()) ? texto(b.enlace_modelo, 300) : null,
    },
  }
}

router.get('/pedidos', async (_req, res) => {
  try {
    res.json(
      (await pool.query(
        `${SQL_PEDIDO}
          ORDER BY CASE estado WHEN 'nuevo' THEN 0 WHEN 'cotizado' THEN 1 WHEN 'imprimiendo' THEN 2 WHEN 'listo' THEN 3 ELSE 4 END,
                   creado_en DESC
          LIMIT 500`
      )).rows
    )
  } catch (err) {
    fallo(err, res)
  }
})

router.post('/pedidos', async (req, res) => {
  const { errores, d } = validarPedido(req.body)
  if (errores.length) return res.status(400).json({ error: errores.join('. ') })
  await guardarConVenta(
    res,
    async (db) =>
      (await db.query(
        `INSERT INTO pedidos (origen, cliente, contacto, descripcion, medidas, cantidad, total, estado, notas, fotos, enlace_modelo)
         VALUES ('panel',$1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *, total::float AS total`,
        [d.cliente, d.contacto, d.descripcion, d.medidas, d.cantidad, d.total, d.estado, d.notas, d.fotos, d.enlace]
      )).rows[0],
    201
  )
})

router.put('/pedidos/:id', async (req, res) => {
  const id = idParam(req, res)
  if (!id) return
  const { errores, d } = validarPedido(req.body)
  if (errores.length) return res.status(400).json({ error: errores.join('. ') })
  await guardarConVenta(res, async (db) =>
    (await db.query(
      `UPDATE pedidos SET cliente=$1, contacto=$2, descripcion=$3, medidas=$4, cantidad=$5, total=$6, estado=$7,
              notas=$8, fotos=$9, enlace_modelo=$10, actualizado_en=now()
        WHERE id=$11 RETURNING *, total::float AS total`,
      [d.cliente, d.contacto, d.descripcion, d.medidas, d.cantidad, d.total, d.estado, d.notas, d.fotos, d.enlace, id]
    )).rows[0]
  )
})

router.patch('/pedidos/:id', async (req, res) => {
  const id = idParam(req, res)
  if (!id) return
  if (!ESTADOS.includes(req.body?.estado)) return res.status(400).json({ error: 'Estado inválido' })
  await guardarConVenta(res, async (db) =>
    (await db.query(
      'UPDATE pedidos SET estado=$1, actualizado_en=now() WHERE id=$2 RETURNING *, total::float AS total',
      [req.body.estado, id]
    )).rows[0]
  )
})

router.delete('/pedidos/:id', async (req, res) => {
  const id = idParam(req, res)
  if (!id) return
  try {
    const r = await pool.query('DELETE FROM pedidos WHERE id = $1', [id])
    if (!r.rowCount) return res.status(404).json({ error: 'Pedido no encontrado' })
    res.status(204).end()
  } catch (err) {
    fallo(err, res)
  }
})

// ---------- Estadísticas ----------
router.get('/estadisticas', async (req, res) => {
  const dias = Math.min(365, Math.max(1, Math.round(Number(req.query.dias) || 30)))
  try {
    const desde = `(now() AT TIME ZONE 'America/Guatemala')::date - ($1::int - 1)`
    const [porProducto, porDia, porDetalle] = await Promise.all([
      pool.query(
        `SELECT e.producto_id, p.nombre, p.fotos[1] AS foto,
                SUM(e.cantidad) FILTER (WHERE e.tipo = 'vista')::int      AS vistas,
                SUM(e.cantidad) FILTER (WHERE e.tipo = 'whatsapp')::int   AS whatsapp,
                SUM(e.cantidad) FILTER (WHERE e.tipo = 'instagram')::int  AS instagram,
                SUM(e.cantidad) FILTER (WHERE e.tipo = 'cotizacion')::int AS cotizacion,
                SUM(e.cantidad) FILTER (WHERE e.tipo = 'compartir')::int  AS compartir
           FROM estadisticas e JOIN productos p ON p.id = e.producto_id
          WHERE e.dia >= ${desde} AND e.producto_id > 0
          GROUP BY e.producto_id, p.nombre, p.fotos
          ORDER BY COALESCE(SUM(e.cantidad) FILTER (WHERE e.tipo IN ('whatsapp','instagram','cotizacion')), 0) DESC,
                   COALESCE(SUM(e.cantidad) FILTER (WHERE e.tipo = 'vista'), 0) DESC`,
        [dias]
      ),
      pool.query(
        `SELECT to_char(dia, 'YYYY-MM-DD') AS dia, tipo, SUM(cantidad)::int AS cantidad
           FROM estadisticas WHERE dia >= ${desde}
          GROUP BY dia, tipo ORDER BY dia`,
        [dias]
      ),
      // Clics con texto: de dónde llegan, qué buscan, qué filtran, qué botón de WhatsApp tocan
      pool.query(
        `SELECT tipo, detalle, SUM(cantidad)::int AS cantidad FROM estadisticas
          WHERE dia >= ${desde} AND detalle <> '' AND tipo IN ('visita','filtro','busqueda','busqueda_vacia','wa_general','pedido_abrir','externo_busqueda','externo_clic')
          GROUP BY tipo, detalle ORDER BY cantidad DESC`,
        [dias]
      ),
    ])
    const agrupar = (tipo, max = 15) => porDetalle.rows.filter((r) => r.tipo === tipo).slice(0, max).map(({ detalle, cantidad }) => ({ detalle, cantidad }))
    res.json({
      dias,
      productos: porProducto.rows,
      porDia: porDia.rows,
      origenes: agrupar('visita'),
      filtros: agrupar('filtro'),
      busquedas: agrupar('busqueda', 25),
      busquedasVacias: agrupar('busqueda_vacia', 25),
      whatsappGeneral: agrupar('wa_general'),
      pedidoDesde: agrupar('pedido_abrir'),
      externoBusquedas: agrupar('externo_busqueda', 25),
      externoClics: agrupar('externo_clic', 25),
    })
  } catch (err) {
    fallo(err, res)
  }
})

// ---------- Limpieza de fotos en Supabase ----------
async function fotosEnUso() {
  const { rows } = await pool.query(`
    SELECT unnest(fotos) AS f FROM productos
    UNION SELECT foto FROM trabajos
    UNION SELECT unnest(fotos) FROM trabajos
    UNION SELECT unnest(fotos) FROM pedidos`)
  return new Set(rows.map((r) => r.f))
}

router.get('/fotos/huerfanas', async (_req, res) => {
  if (!subidaActiva) return res.status(503).json({ error: 'La subida de fotos no está configurada' })
  try {
    const [todas, enUso] = await Promise.all([listarFotos(), fotosEnUso()])
    // Margen de 1 hora: una foto recién subida puede estar en un formulario sin guardar
    const hace1h = Date.now() - 60 * 60 * 1000
    const huerfanas = todas.filter((f) => !enUso.has(f.url) && (!f.creado || Date.parse(f.creado) < hace1h))
    res.json({ total: todas.length, huerfanas })
  } catch (err) {
    fallo(err, res)
  }
})

router.delete('/fotos/huerfanas', async (req, res) => {
  if (!subidaActiva) return res.status(503).json({ error: 'La subida de fotos no está configurada' })
  const pedidas = (Array.isArray(req.body?.rutas) ? req.body.rutas : []).filter((r) => typeof r === 'string')
  try {
    // Se vuelve a revisar en el servidor: nunca se borra una foto que esté en uso
    const [todas, enUso] = await Promise.all([listarFotos(), fotosEnUso()])
    const borrables = new Set(todas.filter((f) => !enUso.has(f.url)).map((f) => f.ruta))
    const rutas = pedidas.filter((r) => borrables.has(r))
    res.json({ borradas: await borrarFotos(rutas) })
  } catch (err) {
    fallo(err, res)
  }
})

export default router
