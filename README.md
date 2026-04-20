# IPTV Backend

Backend para ReusStreamBox. Gestiona las credenciales IPTV y sirve los canales a la app Electron.

## Setup local

```bash
npm install
cp .env.example .env
# Edita .env con tu M3U_URL y JWT_SECRET
npm run dev
```

## Deploy en Railway

1. Crea un proyecto nuevo en [railway.app](https://railway.app)
2. Conecta este repositorio
3. Agrega las variables de entorno en Railway:
   - `M3U_URL` — URL de tu proveedor IPTV
   - `JWT_SECRET` — Secreto largo y aleatorio (ej: genera uno en https://generate-secret.now.sh/64)
   - `DATA_DIR` — `/data` (si usas un volumen persistente)
4. Agrega un volumen persistente montado en `/data` para que la base de datos persista
5. Deploy automático

## Deploy en Render

1. Crea un Web Service en [render.com](https://render.com)
2. Conecta el repositorio
3. Agrega las variables de entorno (igual que Railway)
4. Agrega un Disk montado en `/data` para persistir la base de datos
5. Start command: `npm start`

## Endpoints

| Método | Ruta | Auth | Descripción |
|--------|------|------|-------------|
| GET | `/health` | No | Estado del servidor |
| POST | `/auth/register` | No | Crear cuenta (el primero es admin) |
| POST | `/auth/login` | No | Iniciar sesión, devuelve JWT |
| GET | `/api/channels` | JWT | Obtener todos los canales |
| POST | `/api/refresh` | JWT (admin) | Forzar recarga del M3U |
| GET | `/api/me` | JWT | Info del usuario actual |

## Notas

- El **primer usuario** que se registre es automáticamente **admin**
- El admin puede refrescar la lista de canales desde la app
- Los canales se cachean por `CACHE_TTL_HOURS` horas (default: 6)
- El streaming real sigue siendo directo desde el proveedor IPTV (el backend solo distribuye las URLs)
