// entry point สำหรับ Cloudflare Workers (รัน Express ผ่าน node:http compat)
import { httpServerHandler } from 'cloudflare:node';
import './server.js'; // server.js เรียก app.listen(3000)
export default httpServerHandler({ port: 3000 });
