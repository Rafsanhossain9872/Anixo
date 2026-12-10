import express from 'express';
import helmet from 'helmet';
import { rateLimit } from 'express-rate-limit';
import cors from 'cors';

import authRoutes from './routes/authRoutes.js';
import watchlistRoutes from './routes/watchlistRoutes.js';
import progressRoutes from './routes/progressRoutes.js';
import settingsRoutes from './routes/settingsRoutes.js';
import notificationRoutes from './routes/notificationRoutes.js';
import userRoutes from './routes/userRoutes.js';
import aiRoutes from './routes/aiRoutes.js';
import communityRoutes from './routes/communityRoutes.js';
import aiBotRoutes from './routes/aiBotRoutes.js';
import proxyRoutes from './routes/proxyRoutes.js';
import seoCatalogRoutes from './routes/seoCatalogRoutes.js';
import analyticsRoutes from './routes/analyticsRoutes.js';
import supportRoutes from './routes/supportRoutes.js';
import animeRoutes from './routes/animeRoutes.js';
import axios from 'axios';
import { errorHandler, notFound } from './middleware/errorMiddleware.js';
import process from 'node:process';
import connectDB from './config/db.js';

const app = express();
axios.defaults.timeout = 15000;

// CORS Configuration
app.use(cors({
    origin: ['https://tenzora.top', 'https://www.tenzora.top', 'https://tenzora.pages.dev', 'https://anixo.pages.dev', 'http://localhost:5173', 'http://127.0.0.1:5173', 'http://localhost:5174', 'http://127.0.0.1:5174', 'http://localhost:5175', 'http://127.0.0.1:5175'],
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'Accept', 'Origin', 'x-api']
}));

app.use((req, res, next) => {
    console.log(`[REQUEST] ${req.method} ${req.path.replace(/(\/reset-password\/)\S+/, '$1[redacted]')}`);
    next();
});

// Initialize DB on every request (re-uses cached connection in serverless)
app.use(async (req, res, next) => {
    // Metadata list/schedule requests are provider-backed and must remain
    // available even when the small Mongo deployment is unavailable.
    if (req.path === '/api/anime' || req.path.startsWith('/api/anime/')) return next();
    try {
        await connectDB(req.env || process.env);
        next();
    } catch (err) {
        next(err);
    }
});

// Security Middlewares
app.use(helmet({
  crossOriginResourcePolicy: false,
}));

// Catalog upserts can contain complete episode metadata for long-running anime
// such as One Piece and Bleach. Keep enough headroom for those batches.
// express.json (body-parser) breaks in Workers runtime; equivalent JSON
// body parser with same 50mb limit and req.body semantics.
app.use((req, res, next) => {
  if (!['POST', 'PUT', 'PATCH'].includes(req.method)) return next();
  const type = req.headers['content-type'] || '';
  if (!type.includes('application/json')) { req.body = req.body || {}; return next(); }
  const chunks = [];
  let size = 0;
  req.on('data', (chunk) => {
    size += chunk.length;
    if (size > 50 * 1024 * 1024) { req.destroy(); res.status(413).json({ success: false, message: 'Payload too large' }); }
    else chunks.push(chunk);
  });
  req.on('end', () => {
    const raw = Buffer.concat(chunks).toString('utf8');
    if (!raw) { req.body = {}; return next(); }
    try { req.body = JSON.parse(raw); next(); }
    catch { res.status(400).json({ success: false, message: 'Invalid JSON' }); }
  });
  req.on('error', next);
});

// Essential for Vercel/Proxies to get the real client IP
app.set('trust proxy', 1);

// Rate limiting is created once at module initialization. Creating an
// express-rate-limit instance inside a request handler is rejected by newer
// versions and causes noisy errors on metadata/catalog requests.
const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 3000,
  skip: (req) => process.env.NODE_ENV !== 'production' || req.ip === '::1' || req.ip === '127.0.0.1',
  message: { success: false, message: 'Too many requests from this IP, please try again after 15 minutes' },
});
app.use('/api', (req, res, next) => {
  if (process.env.CF_WORKER === 'true') {
    return next(); // Cloudflare Edge handles rate limiting natively, skip node-based limiter
  }
  return apiLimiter(req, res, next);
});

// Routes
app.use('/auth', authRoutes);
app.use('/ai', rateLimit({ windowMs: 60 * 1000, limit: 10, standardHeaders: true, legacyHeaders: false }));
app.use('/watchlist', watchlistRoutes);
app.use('/progress', progressRoutes);
app.use('/settings', settingsRoutes);
app.use('/notifications', notificationRoutes);
app.use('/users', userRoutes);
app.use('/ai', aiRoutes);
app.use('/community', communityRoutes);
app.use('/ai-bot', aiBotRoutes);
app.use('/api/proxy', proxyRoutes);
app.use('/api/anime', animeRoutes);
app.use('/api/seo/catalog', seoCatalogRoutes);
app.use('/api/analytics', analyticsRoutes);
app.use(supportRoutes);

app.get('/', (req, res) => {
  res.send('API running');
});

app.get('/health', (req, res) => res.json({ status: 'ok', service: 'backend-core', preview: process.env.LOCAL_PREVIEW === 'true' && process.env.NODE_ENV === 'development' }));

// Error Handling Middlewares
app.use(notFound);
app.use(errorHandler);

export default app;
