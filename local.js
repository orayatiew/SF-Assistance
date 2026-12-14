// รันบนเครื่อง: npm start  (Cloudflare ใช้ server.js โดยตรง)
import 'dotenv/config';
import { Hono } from 'hono';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import api from './server.js';

const root = new Hono();
root.use('*', serveStatic({ root: './public' }));
root.route('/', api);
const port = Number(process.env.PORT) || 3000;
serve({ fetch: root.fetch, port });
console.log(`http://localhost:${port}`);
