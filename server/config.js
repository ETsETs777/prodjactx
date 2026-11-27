// Конфигурация из переменных окружения (+ необязательный файл .env)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Минимальный загрузчик .env без зависимостей
const envFile = path.join(ROOT, '.env');
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/i);
    if (!m || line.trim().startsWith('#')) continue;
    const value = m[2].replace(/^(['"])(.*)\1$/, '$2');
    if (process.env[m[1]] === undefined) process.env[m[1]] = value;
  }
}

const hasClaudeCreds = Boolean(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN);
const provider = (process.env.AI_PROVIDER || 'auto').toLowerCase();

export const config = {
  port: Number(process.env.PORT || 3000),
  host: process.env.HOST || '0.0.0.0',
  // Публичный адрес для QR-кода на экране (например, http://192.168.1.10:3000)
  publicUrl: process.env.PUBLIC_URL || '',
  adminToken: process.env.ADMIN_TOKEN || 'demo',
  dbPath: process.env.DB_PATH || path.join(ROOT, 'data', 'eventmind.db'),
  ai: {
    // auto: Claude, если есть ключ, иначе офлайн-движок; claude: всегда Claude; offline: без LLM
    provider: provider === 'auto' ? (hasClaudeCreds ? 'claude' : 'offline') : provider,
    model: process.env.CLAUDE_MODEL || 'claude-opus-5-5',
    // Серверный фолбэк при отказе модели (refusal). off — отключить
    fallbacks: (process.env.CLAUDE_FALLBACKS || 'default').toLowerCase(),
    timeoutMs: Number(process.env.CLAUDE_TIMEOUT_MS || 90_000),
  },
};
