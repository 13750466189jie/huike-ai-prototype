import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp, loadEnv } from './app.js';
import { openDatabase, ensureAdmin, ensureSeeds } from './db.js';
import { deriveKey } from './secrets.js';
import { prepareDatabase, syncSaasCalls } from './adminService.js';

const env = loadEnv();
if (!env.adminPassword) {
  console.error('请设置 ADMIN_PASSWORD 后再启动管理后台。');
  process.exit(1);
}
if (env.host !== '127.0.0.1' && env.host !== 'localhost' && !env.apiToken) {
  console.error('监听非本机地址时必须设置 API_TOKEN。已拒绝启动。');
  process.exit(1);
}

const databasePath = env.databasePath || fileURLToPath(new URL('../data/huike.sqlite', import.meta.url));
const keyMaterial = env.encryptionKey || localKey();
const db = openDatabase(databasePath);
const key = deriveKey(keyMaterial);
let prepared;
try {
  prepared = prepareDatabase(db, key, {
    previousKey: process.env.PREVIOUS_CONFIG_ENCRYPTION_KEY ? deriveKey(process.env.PREVIOUS_CONFIG_ENCRYPTION_KEY) : null,
    allowReencrypt: process.env.REENCRYPT_CONFIRM === 'yes'
  });
} catch (err) {
  if (err.code === 'KEY_MISMATCH') {
    console.error(err.message);
    process.exit(1);
  }
  throw err;
}
if (prepared?.reencrypted) {
  console.log('已用新密钥重写手机号和平台密钥。请去掉 PREVIOUS_CONFIG_ENCRYPTION_KEY 和 REENCRYPT_CONFIRM 后再对外启动。');
}
ensureAdmin(db, env.adminUser, env.adminPassword, { reset: process.env.ADMIN_PASSWORD_RESET === 'yes' });
ensureSeeds(db);
env.admin = {
  db,
  key,
  fetchImpl: env.fetchImpl,
  outboundLive: env.outboundLive,
  cookieSecure: process.env.COOKIE_SECURE === 'true'
};

const { server } = createApp(env);
server.listen(env.port, env.host, async () => {
  console.log(`趣获客管理后台 http://${env.host}:${env.port}/admin/  真实拨号=${env.outboundLive ? '开' : '关'}`);
  if (process.env.AUDIO_BRIDGE_PORT) {
    const { startAudioBridge } = await import('./audioBridge.js');
    const bridge = await startAudioBridge({ port: Number(process.env.AUDIO_BRIDGE_PORT), host: '127.0.0.1', asrConfigured: false });
    console.log(`音频桥 ${bridge.url} （未配置 ASR 时不把语音猜成文字）`);
  }
  const poll = setInterval(() => {
    syncSaasCalls(db, key, { fetch: env.fetchImpl }).catch(() => {
      console.error('云蝠话单同步失败');
    });
  }, 30_000);
  poll.unref();
});

function localKey() {
  const path = fileURLToPath(new URL('../data/encryption.key', import.meta.url));
  if (existsSync(path)) return readFileSync(path, 'utf8').trim();
  mkdirSync(dirname(path), { recursive: true });
  const created = randomBytes(24).toString('hex');
  writeFileSync(path, created, { mode: 0o600 });
  console.log('已生成本机加密密钥 server/data/encryption.key。生产环境请改用 CONFIG_ENCRYPTION_KEY。');
  return created;
}
