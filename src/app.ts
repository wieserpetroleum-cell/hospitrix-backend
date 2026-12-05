import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import morgan from 'morgan';
import rateLimit from 'express-rate-limit';
import { env } from './config/env';
import { checkDbHealth } from './config/database';

import authRoutes from './routes/auth.routes';
import patientsRoutes from './routes/patients.routes';
import hmsRoutes from './routes/hms.routes';
import superadminRoutes from './routes/superadmin.routes';
import adminRoutes from './routes/admin.routes';
import clinicalRoutes from './routes/clinical.routes';
import pharmacyRoutes from './routes/pharmacy.routes';
import radiologyRoutes from './routes/radiology.routes';
import billingRoutes from './routes/billing.routes';

const app = express();

// ─── SECURITY MIDDLEWARE ───────────────────────────────
app.use(helmet());

const allowedOrigins = env.FRONTEND_URL.split(',')
  .map((s) => s.trim())
  .filter(Boolean);

app.use(
  cors({
    origin: (origin, callback) => {
      if (!origin || allowedOrigins.includes(origin)) {
        callback(null, true);
      } else {
        callback(null, false);
      }
    },
    credentials: true,
  }),
);

// Rate limiting
const limiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 1000,
});
app.use('/api', limiter);

// ─── GENERAL MIDDLEWARE ────────────────────────────────
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true }));
app.use(morgan(env.NODE_ENV === 'development' ? 'dev' : 'combined'));

// ─── HEALTH CHECK ──────────────────────────────────────
app.get('/health', async (_req, res) => {
  const db = await checkDbHealth();
  res.json({
    status: 'ok',
    version: '2.0.0',
    name: 'Hospitrix API',
    database: db.connected ? 'connected' : 'disconnected',
    databaseDetail: db.detail,
    timestamp: new Date().toISOString(),
  });
});

// ─── API ROUTES ────────────────────────────────────────
app.use('/api/v1/auth', authRoutes);
app.use('/api/v1/patients', patientsRoutes);
app.use('/api/v1/superadmin', superadminRoutes);
app.use('/api/v1/admin', adminRoutes);
app.use('/api/v1/pharmacy', pharmacyRoutes);
app.use('/api/v1/radiology', radiologyRoutes);
app.use('/api/v1/billing', billingRoutes);
app.use('/api/v1', clinicalRoutes);
app.use('/api/v1', hmsRoutes);

// ─── 404 HANDLER ──────────────────────────────────────
app.use('*', (req, res) => {
  res.status(404).json({ error: `Route ${req.originalUrl} not found` });
});

// ─── ERROR HANDLER ─────────────────────────────────────
app.use((err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  console.error(err.stack);
  res.status(500).json({ error: 'Something went wrong!' });
});

// ─── START SERVER ──────────────────────────────────────
app.listen(env.PORT, () => {
  console.log(`Hospitrix API v2.0.0 listening on port ${env.PORT} (${env.NODE_ENV})`);
});

export default app;
