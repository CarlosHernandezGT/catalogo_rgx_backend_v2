// Una sola consulta para público y admin. precio_final ya trae el descuento aplicado.
export const SQL_PRODUCTOS = `
  SELECT p.id, p.nombre, p.material, p.dimensiones, p.descripcion,
         p.precio::float AS precio,
         p.descuento,
         ROUND(p.precio * (100 - p.descuento) / 100.0, 2)::float AS precio_final,
         p.fotos, p.disponible, p.orden,
         COALESCE(
           array_agg(c.nombre ORDER BY c.nombre) FILTER (WHERE c.nombre IS NOT NULL),
           '{}'
         ) AS categorias,
         COALESCE(
           array_agg(c.id ORDER BY c.nombre) FILTER (WHERE c.id IS NOT NULL),
           '{}'
         ) AS categoria_ids
  FROM productos p
  LEFT JOIN producto_categorias pc ON pc.producto_id = p.id
  LEFT JOIN categorias c           ON c.id = pc.categoria_id
  GROUP BY p.id
  ORDER BY p.orden, p.id
`

export const SQL_CATEGORIAS = 'SELECT id, nombre FROM categorias ORDER BY id'
