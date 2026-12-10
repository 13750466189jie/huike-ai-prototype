import { createApp, loadEnv } from './app.js';

const env = loadEnv();
if (env.host !== '127.0.0.1' && env.host !== 'localhost' && !env.apiToken) {
  console.error('监听非本机地址时必须设置 API_TOKEN。已拒绝启动。');
  process.exit(1);
}
const { server } = createApp(env);
server.listen(env.port, env.host, () => {
  console.log(`趣获客外呼服务 http://${env.host}:${env.port}  真实拨号=${env.outboundLive ? '开' : '关'}`);
});
