// Subida de fotos a Supabase Storage.
// El navegador manda la imagen al backend; aquí se optimiza (WebP 800x800, igual que
// scripts/optimizar.mjs del frontend) y se guarda en un bucket público de Supabase.
// La clave service_role solo vive en el backend: nunca se envía al navegador.
import crypto from 'node:crypto'
import sharp from 'sharp'

// Solo se usa el dominio del proyecto (https://xxxx.supabase.co). Así funciona aunque en
// SUPABASE_URL se haya pegado la URL de la API con ruta (…/rest/v1, …/storage/v1, etc.).
function soloDominio(url) {
  try {
    return new URL(String(url).trim()).origin
  } catch {
    return ''
  }
}
const SUPABASE_URL = soloDominio(process.env.SUPABASE_URL || '')
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_KEY || ''
const BUCKET = process.env.SUPABASE_BUCKET || 'fotos'

export const subidaActiva = Boolean(/^https?:\/\//.test(SUPABASE_URL) && SUPABASE_KEY)

if (!subidaActiva) {
  console.warn('Subida de fotos DESACTIVADA: define SUPABASE_URL y SUPABASE_SERVICE_KEY en .env')
}

export const LIMITE_BYTES = 10 * 1024 * 1024 // 10 MB por foto original
export const MAX_FOTOS = 12

// Las claves nuevas de Supabase (sb_secret_...) van solo en "apikey";
// la clave clásica service_role (un JWT) va también como Authorization.
const cabeceras = (extra = {}) => ({
  apikey: SUPABASE_KEY,
  ...(SUPABASE_KEY.startsWith('sb_') ? {} : { Authorization: `Bearer ${SUPABASE_KEY}` }),
  ...extra,
})

// Crea el bucket público la primera vez (si ya existe, no hace nada)
let bucketListo = null
function asegurarBucket() {
  bucketListo ??= (async () => {
    const r = await fetch(`${SUPABASE_URL}/storage/v1/bucket/${BUCKET}`, { headers: cabeceras() })
    if (r.ok) return
    const c = await fetch(`${SUPABASE_URL}/storage/v1/bucket`, {
      method: 'POST',
      headers: cabeceras({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        id: BUCKET,
        name: BUCKET,
        public: true,
        file_size_limit: 5 * 1024 * 1024,
        allowed_mime_types: ['image/webp'],
      }),
    })
    if (!c.ok) {
      const txt = await c.text().catch(() => '')
      throw new Error(`No se pudo crear el bucket "${BUCKET}" en Supabase (${c.status}). ${txt.slice(0, 200)}`)
    }
  })().catch((err) => {
    bucketListo = null // reintentar en la próxima subida
    throw err
  })
  return bucketListo
}

function slug(nombre) {
  return (
    String(nombre)
      .replace(/\.[^.]+$/, '')
      .normalize('NFD')
      .replace(/[̀-ͯ]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 40) || 'foto'
  )
}

export class ErrorFoto extends Error {
  constructor(mensaje, estado = 400) {
    super(mensaje)
    this.estado = estado
  }
}

// Recibe un archivo de multer ({ buffer, originalname }) y devuelve la URL pública
export async function subirFoto(archivo, carpeta = 'productos') {
  let webp
  try {
    webp = await sharp(archivo.buffer, { failOn: 'error' })
      .rotate() // respeta la orientación de la cámara del celular
      .resize(800, 800, { fit: 'cover' })
      .webp({ quality: 90 })
      .toBuffer()
  } catch {
    throw new ErrorFoto(
      `"${archivo.originalname}" no es una imagen válida. Usa JPG, PNG o WebP (las fotos HEIC de iPhone, conviértelas a JPG primero).`
    )
  }

  await asegurarBucket()

  const fecha = new Date().toISOString().slice(0, 7) // 2026-12
  const ruta = `${carpeta}/${fecha}/${crypto.randomBytes(5).toString('hex')}-${slug(archivo.originalname)}.webp`

  const r = await fetch(`${SUPABASE_URL}/storage/v1/object/${BUCKET}/${ruta}`, {
    method: 'POST',
    headers: cabeceras({ 'Content-Type': 'image/webp', 'cache-control': 'max-age=31536000', 'x-upsert': 'false' }),
    body: webp,
  })
  if (!r.ok) {
    const txt = await r.text().catch(() => '')
    console.error('Supabase Storage:', r.status, txt)
    throw new ErrorFoto('Supabase no aceptó la foto. Revisa SUPABASE_URL y SUPABASE_SERVICE_KEY.', 502)
  }

  return {
    url: `${SUPABASE_URL}/storage/v1/object/public/${BUCKET}/${ruta}`,
    bytes: webp.length,
  }
}

// ---------- Limpieza: listar y borrar fotos que ya no usa nadie ----------
const PREFIJO_PUBLICO = () => `${SUPABASE_URL}/storage/v1/object/public/${BUCKET}/`

// Lista todos los archivos del bucket (recorre las subcarpetas)
export async function listarFotos(prefijo = '') {
  const archivos = []
  for (let offset = 0; ; offset += 1000) {
    const r = await fetch(`${SUPABASE_URL}/storage/v1/object/list/${BUCKET}`, {
      method: 'POST',
      headers: cabeceras({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ prefix: prefijo, limit: 1000, offset, sortBy: { column: 'name', order: 'asc' } }),
    })
    if (!r.ok) throw new ErrorFoto(`No se pudo leer el bucket de Supabase (${r.status})`, 502)
    const lista = await r.json()
    for (const item of lista) {
      const ruta = prefijo ? `${prefijo}/${item.name}` : item.name
      if (item.id === null) archivos.push(...(await listarFotos(ruta))) // es una carpeta
      else archivos.push({ ruta, url: PREFIJO_PUBLICO() + ruta, bytes: item.metadata?.size ?? 0, creado: item.created_at })
    }
    if (lista.length < 1000) break
  }
  return archivos
}

export async function borrarFotos(rutas) {
  if (!rutas.length) return 0
  const r = await fetch(`${SUPABASE_URL}/storage/v1/object/${BUCKET}`, {
    method: 'DELETE',
    headers: cabeceras({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ prefixes: rutas }),
  })
  if (!r.ok) throw new ErrorFoto(`Supabase no permitió borrar las fotos (${r.status})`, 502)
  return rutas.length
}
