import crypto from 'node:crypto'
import jwt from 'jsonwebtoken'
import bcrypt from 'bcryptjs'

const { ADMIN_USER, ADMIN_PASSWORD_HASH, JWT_SECRET } = process.env

export const adminActivo = Boolean(
  ADMIN_USER && ADMIN_PASSWORD_HASH && JWT_SECRET && JWT_SECRET.length >= 32
)

if (!adminActivo) {
  console.warn(
    'Panel admin DESACTIVADO: define ADMIN_USER, ADMIN_PASSWORD_HASH y un JWT_SECRET de 32+ caracteres.'
  )
}

function igualesSeguro(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest()
  const hb = crypto.createHash('sha256').update(String(b)).digest()
  return crypto.timingSafeEqual(ha, hb)
}

export async function credencialesValidas(usuario, clave) {
  // Siempre se hace el bcrypt para que el tiempo de respuesta no revele si el usuario existe
  const claveOk = await bcrypt.compare(String(clave ?? ''), ADMIN_PASSWORD_HASH)
  const userOk = igualesSeguro(usuario ?? '', ADMIN_USER)
  return claveOk && userOk
}

export function crearToken() {
  return jwt.sign({ rol: 'admin' }, JWT_SECRET, { expiresIn: '12h' })
}

export function requireAdmin(req, res, next) {
  const h = req.headers.authorization || ''
  const token = h.startsWith('Bearer ') ? h.slice(7) : null
  if (!token) return res.status(401).json({ error: 'No autorizado' })
  try {
    jwt.verify(token, JWT_SECRET)
    next()
  } catch {
    res.status(401).json({ error: 'Sesión vencida, inicia sesión de nuevo' })
  }
}
