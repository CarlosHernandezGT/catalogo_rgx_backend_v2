// Uso:  npm run hash -- "tu_contraseña"
// Imprime el hash que va en ADMIN_PASSWORD_HASH (nunca guardes la contraseña en texto plano).
import bcrypt from 'bcryptjs'

const clave = process.argv[2]
if (!clave || clave.length < 8) {
  console.error('Uso: npm run hash -- "tu_contraseña"   (mínimo 8 caracteres)')
  process.exit(1)
}
console.log(bcrypt.hashSync(clave, 12))
