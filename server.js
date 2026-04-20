require('dotenv').config();

const express = require('express');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const https = require('https');
const http = require('http');
const { URL } = require('url');
const path = require('path');
const fs = require('fs');

const app = express();
app.use(express.json());

// ─── CORS ─────────────────────────────────────────────────────────────────────
app.use((req, res, next) => {
    res.header('Access-Control-Allow-Origin', '*');
    res.header('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
});

// ─── Configuración ────────────────────────────────────────────────────────────
const PORT = process.env.PORT || 3001;
const JWT_SECRET = process.env.JWT_SECRET || 'dev-secret-changeme';
const DATA_DIR = process.env.DATA_DIR || './data';
const CACHE_TTL_MS = (parseInt(process.env.CACHE_TTL_HOURS, 10) || 6) * 60 * 60 * 1000;

// ─── Base de datos (JSON file) ────────────────────────────────────────────────
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
const USERS_FILE = path.join(DATA_DIR, 'users.json');
const CONFIG_FILE = path.join(DATA_DIR, 'config.json');

// ─── Configuración persistente (anula variables de entorno) ───────────────────
function readConfig() {
    try {
        return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    } catch {
        return {};
    }
}

function writeConfig(cfg) {
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2), 'utf8');
}

function getM3uUrl() {
    return readConfig().M3U_URL || process.env.M3U_URL || '';
}

const M3U_URL = getM3uUrl();
if (!M3U_URL) {
    console.warn('[warn] M3U_URL no está configurada. Los canales no se podrán cargar.');
}

function readUsers() {
    try {
        return JSON.parse(fs.readFileSync(USERS_FILE, 'utf8'));
    } catch {
        return [];
    }
}

function writeUsers(users) {
    fs.writeFileSync(USERS_FILE, JSON.stringify(users, null, 2), 'utf8');
}

function findUser(username) {
    return readUsers().find((u) => u.username === username) || null;
}

function insertUser(username, hash, role) {
    const users = readUsers();
    if (users.find((u) => u.username === username)) {
        throw new Error('UNIQUE_VIOLATION');
    }
    users.push({ id: Date.now(), username, password: hash, role, createdAt: new Date().toISOString() });
    writeUsers(users);
}

function countUsers() {
    return readUsers().length;
}

// ─── Caché de canales ─────────────────────────────────────────────────────────
let channelCache = { data: null, fetchedAt: null };

function fetchUrl(urlStr, timeoutMs = 60000) {
    return new Promise((resolve, reject) => {
        const parsed = new URL(urlStr);
        const mod = parsed.protocol === 'https:' ? https : http;
        const options = {
            hostname: parsed.hostname,
            port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
            path: parsed.pathname + parsed.search,
            method: 'GET',
            headers: { 'User-Agent': 'IPTV-Player/1.0', 'Accept': '*/*' },
            rejectUnauthorized: false,
            timeout: timeoutMs,
        };
        const req = mod.request(options, (res) => {
            if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                fetchUrl(res.headers.location, timeoutMs).then(resolve).catch(reject);
                return;
            }
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
            res.on('error', reject);
        });
        req.on('error', reject);
        req.on('timeout', () => { req.destroy(); reject(new Error('Timeout al descargar la playlist')); });
        req.end();
    });
}

function parseM3u(text) {
    const lines = text.split('\n');
    const channels = [];
    let pending = null;

    for (const line of lines) {
        const l = line.trim();
        if (!l) continue;

        if (l.startsWith('#EXTINF:')) {
            const name = l.match(/,(.+)$/)?.[1]?.trim() || 'Sin nombre';
            const group = l.match(/group-title="([^"]+)"/i)?.[1]?.trim() || 'General';
            const logo = l.match(/tvg-logo="([^"]+)"/i)?.[1]?.trim() || '';
            const tvgName = l.match(/tvg-name="([^"]+)"/i)?.[1]?.trim() || name;
            pending = { name: tvgName || name, group, logo };
        } else if (pending && !l.startsWith('#') && (l.startsWith('http') || l.startsWith('rtmp'))) {
            channels.push({
                id: `ch_${channels.length}`,
                name: pending.name,
                group: pending.group,
                logo: pending.logo,
                url: l,
            });
            pending = null;
        }
    }
    return channels;
}

async function getChannels(forceRefresh = false) {
    const now = Date.now();
    const cacheValid = channelCache.data && channelCache.fetchedAt && (now - channelCache.fetchedAt) < CACHE_TTL_MS;

    if (!forceRefresh && cacheValid) {
        return channelCache.data;
    }

    const currentM3uUrl = getM3uUrl();
    if (!currentM3uUrl) throw new Error('M3U_URL no configurada en el servidor');

    console.log('[m3u] Descargando playlist desde el servidor...');
    const text = await fetchUrl(currentM3uUrl);

    if (!text.includes('#EXTM3U') && !text.includes('#EXTINF')) {
        throw new Error('La URL no devolvió una playlist M3U válida');
    }

    const channels = parseM3u(text);
    channelCache = { data: channels, fetchedAt: now };
    console.log(`[m3u] ${channels.length} canales cargados.`);
    return channels;
}

// ─── Middleware de autenticación ───────────────────────────────────────────────
function authMiddleware(req, res, next) {
    const header = req.headers.authorization;
    if (!header || !header.startsWith('Bearer ')) {
        return res.status(401).json({ ok: false, error: 'Token requerido' });
    }
    try {
        req.user = jwt.verify(header.slice(7), JWT_SECRET);
        next();
    } catch {
        res.status(401).json({ ok: false, error: 'Token inválido o expirado' });
    }
}

function adminOnly(req, res, next) {
    if (req.user?.role !== 'admin') {
        return res.status(403).json({ ok: false, error: 'Solo el administrador puede hacer esto' });
    }
    next();
}

// ─── Rutas de autenticación ────────────────────────────────────────────────────

// POST /auth/register — Crear cuenta nueva
app.post('/auth/register', async (req, res) => {
    const { username, password } = req.body || {};
    if (!username || !password) {
        return res.status(400).json({ ok: false, error: 'Usuario y contraseña son requeridos' });
    }
    if (username.trim().length < 3) {
        return res.status(400).json({ ok: false, error: 'El usuario debe tener al menos 3 caracteres' });
    }
    if (password.length < 6) {
        return res.status(400).json({ ok: false, error: 'La contraseña debe tener al menos 6 caracteres' });
    }

    try {
        const hash = await bcrypt.hash(password, 10);
        const clean = username.trim().toLowerCase();

        // El primer usuario registrado es admin automáticamente
        const role = countUsers() === 0 ? 'admin' : 'user';

        insertUser(clean, hash, role);

        const token = jwt.sign({ username: clean, role }, JWT_SECRET, { expiresIn: '30d' });
        console.log(`[auth] Nuevo usuario registrado: ${clean} (${role})`);
        res.json({ ok: true, token, username: clean, role });
    } catch (err) {
        if (err.message?.includes('UNIQUE')) {
            return res.status(409).json({ ok: false, error: 'El usuario ya existe' });
        }
        res.status(500).json({ ok: false, error: err.message });
    }
});

// POST /auth/login — Iniciar sesión
app.post('/auth/login', async (req, res) => {
    const { username, password } = req.body || {};
    if (!username || !password) {
        return res.status(400).json({ ok: false, error: 'Usuario y contraseña son requeridos' });
    }

    const user = findUser(username.trim().toLowerCase());
    if (!user) {
        return res.status(401).json({ ok: false, error: 'Credenciales incorrectas' });
    }

    const ok = await bcrypt.compare(password, user.password);
    if (!ok) {
        return res.status(401).json({ ok: false, error: 'Credenciales incorrectas' });
    }

    const token = jwt.sign({ username: user.username, role: user.role }, JWT_SECRET, { expiresIn: '30d' });
    console.log(`[auth] Login: ${user.username}`);
    res.json({ ok: true, token, username: user.username, role: user.role });
});

// ─── Rutas de canales ──────────────────────────────────────────────────────────

// GET /api/channels — Obtener todos los canales
app.get('/api/channels', authMiddleware, async (req, res) => {
    try {
        const channels = await getChannels();
        res.json({
            ok: true,
            channels,
            total: channels.length,
            cachedAt: channelCache.fetchedAt,
        });
    } catch (err) {
        console.error('[api] Error obteniendo canales:', err.message);
        res.status(500).json({ ok: false, error: err.message });
    }
});

// POST /api/refresh — Forzar recarga del M3U (solo admin)
app.post('/api/refresh', authMiddleware, adminOnly, async (req, res) => {
    try {
        channelCache = { data: null, fetchedAt: null };
        const channels = await getChannels(true);
        res.json({ ok: true, total: channels.length, cachedAt: channelCache.fetchedAt });
    } catch (err) {
        res.status(500).json({ ok: false, error: err.message });
    }
});

// GET /api/admin/config — Ver configuración actual (solo admin)
app.get('/api/admin/config', authMiddleware, adminOnly, (req, res) => {
    const cfg = readConfig();
    const m3uUrl = getM3uUrl();
    res.json({
        ok: true,
        m3uUrl: m3uUrl ? m3uUrl.replace(/password=[^&]+/, 'password=***') : null,
        source: cfg.M3U_URL ? 'config_file' : 'env_variable',
        cacheValid: !!channelCache.data,
        cachedAt: channelCache.fetchedAt,
    });
});

// PUT /api/admin/m3u-url — Actualizar la M3U URL en vivo (solo admin)
app.put('/api/admin/m3u-url', authMiddleware, adminOnly, async (req, res) => {
    const { m3uUrl } = req.body || {};
    if (!m3uUrl || !m3uUrl.startsWith('http')) {
        return res.status(400).json({ ok: false, error: 'Se requiere una m3uUrl válida (debe comenzar con http)' });
    }
    const cfg = readConfig();
    cfg.M3U_URL = m3uUrl.trim();
    writeConfig(cfg);
    channelCache = { data: null, fetchedAt: null };
    console.log('[admin] M3U_URL actualizada y caché invalidado.');
    try {
        const channels = await getChannels(true);
        res.json({ ok: true, total: channels.length, message: 'URL actualizada y canales recargados' });
    } catch (err) {
        res.status(500).json({ ok: false, error: `URL guardada pero falló la carga: ${err.message}` });
    }
});

// DELETE /api/admin/m3u-url — Eliminar URL guardada y volver a la del .env (solo admin)
app.delete('/api/admin/m3u-url', authMiddleware, adminOnly, (req, res) => {
    const cfg = readConfig();
    delete cfg.M3U_URL;
    writeConfig(cfg);
    channelCache = { data: null, fetchedAt: null };
    console.log('[admin] M3U_URL personalizada eliminada. Usando variable de entorno.');
    res.json({ ok: true, message: 'URL personalizada eliminada. Se usará la variable de entorno en el próximo reinicio.' });
});

// GET /api/me — Info del usuario actual
app.get('/api/me', authMiddleware, (req, res) => {
    res.json({ ok: true, username: req.user.username, role: req.user.role });
});

// GET /health — Estado del servidor
app.get('/health', (req, res) => {
    res.json({
        ok: true,
        version: '1.0.0',
        channelsCached: !!channelCache.data,
        cachedAt: channelCache.fetchedAt,
        m3uConfigured: !!M3U_URL,
    });
});

// ─── Inicio del servidor ───────────────────────────────────────────────────────
app.listen(PORT, () => {
    const activeM3uUrl = getM3uUrl();
    console.log(`✅ IPTV Backend corriendo en http://localhost:${PORT}`);
    console.log(`   M3U_URL configurada: ${activeM3uUrl ? 'SÍ' : 'NO ❌ (configura M3U_URL en .env o via /api/admin/m3u-url)'}`);

    // Pre-cargar canales al iniciar si hay M3U_URL
    if (activeM3uUrl) {
        getChannels().catch((e) => console.error('[startup] No se pudo precargar canales:', e.message));
    }
});
