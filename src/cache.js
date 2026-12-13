// Caché en memoria de 60 s para las rutas públicas. Se vacía al editar desde el admin.
const TTL_MS = 60_000
const cache = new Map()

export async function conCache(clave, consulta) {
  const hit = cache.get(clave)
  if (hit && Date.now() - hit.t < TTL_MS) return hit.datos
  const datos = await consulta()
  cache.set(clave, { t: Date.now(), datos })
  return datos
}

export function limpiarCache() {
  cache.clear()
}
