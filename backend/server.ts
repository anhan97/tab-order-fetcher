import express from 'express';
import cors from 'cors';
import shopifyRoutes from './src/routes/shopify.routes';
import cogsRoutes from './src/routes/cogs.routes';
import cogsMatrixRoutes from './src/routes/cogs-matrix.routes';
import supplierSettlementRoutes from './src/routes/supplier-settlements.routes';
import notificationsRoutes from './src/routes/notifications.routes';
import comprehensiveCogsRoutes from './src/routes/comprehensive-cogs.routes';
import facebookRoutes from './src/routes/facebook.routes';
import plRoutes from './src/routes/pl.routes';
import adsLauncherRoutes from './src/routes/ads-launcher.routes';
import launchPresetsRoutes from './src/routes/launch-presets.routes';
import creativesRoutes from './src/routes/creatives.routes';
import { creativesDir, MEDIA_ROUTE } from './src/ads-launcher/media-storage';
import authRoutes from './src/routes/auth.routes';
import adminRoutes from './src/routes/admin.routes';
import ordersRoutes from './src/routes/orders.routes';
import shopifyOAuthRoutes from './src/routes/shopify-oauth.routes';
import webhooksRoutes from './src/routes/webhooks.routes';
import mcpRoutes from './src/routes/mcp.routes';
import apiTokensRoutes from './src/routes/api-tokens.routes';
import { startPLScheduler } from './src/jobs/pl-scheduler';
import { startOrderSyncScheduler } from './src/jobs/order-sync-scheduler';
// Adlux scheduler retired — System User mode was rolled back to a simple
// FB Login flow. Import kept commented for the rollback path.
// import { startAdluxScheduler } from './src/jobs/fb-adlux-scheduler';
import { startFbTokenRefreshScheduler } from './src/jobs/fb-token-refresh';
import { startFbMetricsScheduler } from './src/jobs/fb-metrics-scheduler';
import { startAdAccountAlertScheduler } from './src/jobs/ad-account-alert-scheduler';
import { startTimezoneRecompute } from './src/jobs/pl-timezone-recompute';
import { startCampaignAutoMapScheduler } from './src/jobs/campaign-automap-scheduler';
import config from './src/config/app';

const app = express();
const port = config.port;

// CORS configuration
app.use(cors({
  origin: config.corsOrigins,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: [
    'Content-Type',
    'Authorization',
    'X-Shopify-Store-Domain',
    'X-Shopify-Store-URL',
    'X-Shopify-Access-Token',
    'X-User-Id',
    'X-Store-Id',
    'Accept'
  ],
  credentials: true
}));

// Launch requests carry up to 200 ads with copy — more than the 100 KB
// default. Parsed here first; the global parser below then skips them.
app.use('/api/ads-launcher', express.json({ limit: '5mb' }));

// Body parser middleware. `verify` captures the raw body — required to
// check Shopify webhook HMAC signatures (they sign the exact bytes).
app.use(express.json({
  verify: (req: any, _res, buf) => { req.rawBody = buf.toString(); }
}));
app.use(express.urlencoded({ extended: true }));

// Routes
app.use('/api/shopify/oauth', shopifyOAuthRoutes);
app.use('/api/webhooks', webhooksRoutes);
app.use('/api/orders', ordersRoutes);
app.use('/api/shopify', shopifyRoutes);
app.use('/api/cogs', cogsRoutes);
app.use('/api/cogs-matrix', cogsMatrixRoutes);
app.use('/api/supplier-settlements', supplierSettlementRoutes);
app.use('/api/notifications', notificationsRoutes);
app.use('/api/comprehensive-cogs', comprehensiveCogsRoutes);
app.use('/api/auth', authRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/facebook', facebookRoutes);
app.use('/api/pl', plRoutes);
app.use('/api/ads-launcher', adsLauncherRoutes);
app.use('/api/launch-presets', launchPresetsRoutes);
app.use('/api/creatives', creativesRoutes);
// Agents: read-only store metrics over MCP, authed by per-user API tokens.
app.use('/api/mcp', mcpRoutes);
app.use('/api/api-tokens', apiTokensRoutes);

// Creative media (unguessable uuid file names). Public on purpose: <img>/<video>
// tags can't send a Bearer token, and Meta pulls videos by URL (§4.3).
app.use(`${MEDIA_ROUTE}/creatives`, express.static(creativesDir(), {
  index: false,
  dotfiles: 'deny',
  fallthrough: false,
  immutable: true,
  maxAge: '30d'
}));

// Test endpoint
app.get('/api/test', (req, res) => {
  res.json({ status: 'Backend is running!' });
});

// Error handling middleware
app.use((err: any, req: any, res: any, next: any) => {
  console.error('Error:', err);
  res.status(500).json({ error: 'Internal server error', details: err.message });
});

app.listen(port, () => {
  console.log(`Backend server running on port ${port}`);
  console.log('CORS enabled for origin:', process.env.FRONTEND_URL || 'http://localhost:8080');
  if (process.env.PL_SCHEDULER_DISABLED !== '1') {
    startPLScheduler();
    startTimezoneRecompute();
  }
  // startAdluxScheduler() — retired with the System User mode rollback.
  startFbTokenRefreshScheduler();
  if (process.env.FB_METRICS_SCHEDULER_DISABLED !== '1') {
    startFbMetricsScheduler();
  }
  startOrderSyncScheduler();
  startAdAccountAlertScheduler();
  startCampaignAutoMapScheduler();
});
