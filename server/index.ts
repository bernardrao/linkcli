#!/usr/bin/env node
// Load environment variables before other imports execute.
import './load-env.js';
import fs, { promises as fsPromises } from 'fs';
import path from 'path';
import http from 'http';

import express, { type NextFunction, type Request, type Response } from 'express';
import cors from 'cors';

import { AppError, findApplicationRoot, getModuleDirectory, IS_PLATFORM, readBasePath, terminalTextStyles } from '@/shared/utils.js';
import {
    closeSessionsWatcher,
    initializeSessionsWatcher,
    providerRuntimeService,
    reapOrphanedOpenCodeServers,
} from '@/modules/providers/index.js';
import {
    broadcastToConnectedClients,
    chatRunRegistry,
    createWebSocketServer,
    INPUT_CLOSING_KINDS,
    INPUT_REQUESTED_KIND,
    restoreInputsLeftOpen,
    setPendingInputChannelWriter,
} from '@/modules/websocket/index.js';

import { getConnectableHost } from '../shared/networkHosts.js';

import { createGitModule } from './modules/git/index.js';
import { createDualProtocolListener, createHttpsRoutes, ensureHttpsCredentials, isHttpsEnabled, watchHttpsCredentials } from './modules/https/index.js';
import {
    authenticateToken,
    authenticateWebSocket,
    authRoutes,
    validateApiKey,
} from './modules/auth/index.js';
import { taskmasterRoutes } from './modules/taskmaster/index.js';
import { commandsRoutes } from './modules/commands/index.js';
import { settingsRoutes } from './modules/settings/index.js';
import { createSystemModule } from './modules/system/index.js';
import { createAgentModule } from './modules/agent/index.js';
import projectModuleRoutes from './modules/projects/projects.routes.js';
import notificationRoutes from './modules/notifications/notifications.routes.js';
import { userRoutes } from './modules/user/index.js';
import {
    getPluginPort,
    pluginsRoutes,
    startEnabledPluginServers,
    stopAllPlugins,
} from './modules/plugins/index.js';
import providerRoutes from './modules/providers/provider.routes.js';
import { voiceRoutes } from './modules/voice/index.js';
import {
    closeScheduledMessageDispatcher,
    initializeScheduledMessageDispatcher,
    scheduledMessagesRoutes,
} from './modules/scheduled-messages/index.js';
import browserUseRoutes from './modules/browser-use/browser-use.routes.js';
import { assetsRoutes } from './modules/assets/index.js';
import { fileTreeRoutes } from './modules/file-tree/index.js';
import { createRemoteRunRoutes, startRemoteRun } from './modules/remote-run/index.js';
import { appendChannelEvent, createChannelRoutes, listUnclosedChannelEvents, onChannelEvent, startChannel } from './modules/channel/index.js';
import { worktreesRoutes } from './modules/worktrees/index.js';
import browserUseMcpRoutes from './modules/browser-use/browser-use-mcp.routes.js';
import { browserUseService } from './modules/browser-use/browser-use.service.js';
import { initializeDatabase, sessionsDb } from './modules/database/index.js';
import { configureWebPush } from './modules/notifications/index.js';
import { getAppDataDir } from '@/shared/app-data-dir.js';

const __dirname = getModuleDirectory(import.meta.url);
// The server source runs from /server, while the compiled output runs from /dist-server/server.
// Resolving the app root once keeps every repo-level lookup below aligned across both layouts.
const APP_ROOT = findApplicationRoot(__dirname);
const installMode = fs.existsSync(path.join(APP_ROOT, '.git')) ? 'git' : 'npm';
// Version of the code that is actually running, captured once at process
// startup. This intentionally does NOT re-read package.json per request: after
// an update replaces the files on disk, package.json reflects the NEW version
// while this long-lived process still runs the OLD code. The frontend bundle is
// rebuilt on update, so a mismatch between this value and the frontend's
// build-time version means the server was updated but not restarted.
const RUNNING_VERSION = (() => {
    try {
        return JSON.parse(fs.readFileSync(path.join(APP_ROOT, 'package.json'), 'utf8')).version || null;
    } catch {
        return null;
    }
})();
const systemRoutes = createSystemModule({
    appRoot: APP_ROOT,
    installMode,
    isPlatform: IS_PLATFORM,
});
console.log('SERVER_PORT from env:', process.env.SERVER_PORT);

// URL prefix everything is served under (BASE_PATH, default /linkcli). With a
// prefix, `app` is mounted on an outer app whose only other answer is a bare 404,
// so requests that do not know the path (scanners, bots) learn nothing.
const BASE_PATH = readBasePath();
const app = express();
app.disable('x-powered-by');
const rootApp = express();
rootApp.disable('x-powered-by');
const server = http.createServer(BASE_PATH ? rootApp : app);
const queryClaude = providerRuntimeService.getRunner('claude');
const queryCursor = providerRuntimeService.getRunner('cursor');
const queryCodex = providerRuntimeService.getRunner('codex');
const queryOpenCode = providerRuntimeService.getRunner('opencode');
const gitRoutes = createGitModule({
    queryClaude,
    queryCursor,
});
const agentRoutes = createAgentModule({
    queryClaude,
    queryCursor,
    queryCodex,
    queryOpenCode,
});

// Single WebSocket server that handles chat, shell, and plugin proxy paths.
// A completed run stays subscribable while its session's background work
// (agents, workflows, backgrounded commands) is still reporting through it.
chatRunRegistry.setRetentionGuard((sessionId) => providerRuntimeService.hasBackgroundWork(sessionId));

createWebSocketServer(server, {
    verifyClient: {
        isPlatform: IS_PLATFORM,
        authenticateWebSocket,
    },
    chat: {
        runtime: providerRuntimeService,
    },
    shell: {
        resolveProviderSessionId: (sessionId, provider) => {
            const dbSession = sessionsDb.getSessionById(sessionId);
            if (dbSession) {
                return dbSession.provider_session_id ?? null;
            }

            return null;
        },
    },
    getPluginPort,
    basePath: BASE_PATH,
});

app.use(cors({ exposedHeaders: ['X-Refreshed-Token', 'X-Auth-Error'] }));

function createBodyParsers(limit: string) {
    return [
        express.json({
            limit,
            type: (req) => {
                // Skip multipart/form-data requests (for file uploads like images)
                const contentType = req.headers['content-type'] || '';
                if (contentType.includes('multipart/form-data')) {
                    return false;
                }
                return contentType.includes('json');
            }
        }),
        express.urlencoded({ limit, extended: true }),
    ];
}

// Bodies are parsed only after a route's auth check, so an unauthenticated
// client cannot make the server buffer and parse a 50 MB payload. Routes that
// check credentials themselves get a small cap instead.
const parseAuthenticatedBody = createBodyParsers('50mb');
const parsePublicBody = createBodyParsers('1mb');

// Public health check endpoint (no authentication required)
app.get('/health', (req, res) => {
    res.json({
        status: 'ok',
        timestamp: new Date().toISOString(),
        installMode,
        version: RUNNING_VERSION
    });
});

// Optional API key validation (if configured)
app.use('/api', validateApiKey);

// Authentication routes (public)
app.use('/api/auth', parsePublicBody, authRoutes);

// File Tree API Routes (protected)
app.use('/api/file-tree', authenticateToken, parseAuthenticatedBody, fileTreeRoutes);

// Projects API Routes (protected)
app.use('/api/projects', authenticateToken, parseAuthenticatedBody, projectModuleRoutes);

// Chat attachment upload/serving (global ~/.linkcli/assets store, protected)
app.use('/api/assets', authenticateToken, parseAuthenticatedBody, assetsRoutes);

// Git API Routes (protected)
app.use('/api/git', authenticateToken, parseAuthenticatedBody, gitRoutes);

// Git worktree management (protected)
app.use('/api/worktrees', authenticateToken, parseAuthenticatedBody, worktreesRoutes);

// TaskMaster API Routes (protected)
app.use('/api/taskmaster', authenticateToken, parseAuthenticatedBody, taskmasterRoutes);

// Commands API Routes (protected)
app.use('/api/commands', authenticateToken, parseAuthenticatedBody, commandsRoutes);

// Settings API Routes (protected)
app.use('/api/settings', authenticateToken, parseAuthenticatedBody, settingsRoutes);

app.use('/api/system', authenticateToken, parseAuthenticatedBody, systemRoutes);

app.use('/api/notifications', authenticateToken, parseAuthenticatedBody, notificationRoutes);

// User API Routes (protected)
app.use('/api/user', authenticateToken, parseAuthenticatedBody, userRoutes);

// Plugins API Routes (protected)
app.use('/api/plugins', authenticateToken, parseAuthenticatedBody, pluginsRoutes);

// Browser MCP bridge API (local token protected)
app.use('/api/browser-use-mcp', parsePublicBody, browserUseMcpRoutes);

// Browser API Routes (protected)
app.use('/api/browser-use', authenticateToken, parseAuthenticatedBody, browserUseRoutes);

// Unified provider MCP routes (protected)
app.use('/api/providers', authenticateToken, parseAuthenticatedBody, providerRoutes);
app.use('/api/scheduled-messages', authenticateToken, parseAuthenticatedBody, scheduledMessagesRoutes);
app.use('/api/remote-run', authenticateToken, parseAuthenticatedBody, createRemoteRunRoutes());
app.use('/api/channels', authenticateToken, createChannelRoutes());

// Agent API Routes (uses API key authentication)
app.use('/api/agent', parsePublicBody, agentRoutes);

app.use('/api/voice', authenticateToken, parseAuthenticatedBody, voiceRoutes);

// Local CA certificate download for HTTPS mode (public by design, so no auth).
app.use(createHttpsRoutes());

// Serve public files (like api-docs.html)
app.use(express.static(path.join(APP_ROOT, 'public')));

// Static files served after API routes
// Add cache control: HTML files should not be cached, but assets can be cached
app.use(express.static(path.join(APP_ROOT, 'dist'), {
    // index.html is served below with the base path filled in, never as a plain file.
    index: false,
    setHeaders: (res, filePath) => {
        if (filePath.endsWith('.html')) {
            // Prevent HTML caching to avoid service worker issues after builds
            res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
            res.setHeader('Pragma', 'no-cache');
            res.setHeader('Expires', '0');
        } else if (filePath.match(/\.(js|css|woff2?|ttf|eot|svg|png|jpg|jpeg|gif|ico)$/)) {
            // Cache static assets for 1 year (they have hashed names)
            res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        }
    }
}));

// API Routes (protected)
// /api/config endpoint removed - no longer needed
// Frontend now uses window.location for WebSocket URLs

// Chat uploads live under /api/assets (server/modules/assets), which stores
// images and general files in the global ~/.linkcli/assets folder.

// Serve React app for all other routes (excluding static files)
app.get('*', (req, res) => {
    // Skip requests for static assets (files with extensions)
    if (path.extname(req.path)) {
        return res.status(404).send('Not found');
    }

    // Only serve index.html for HTML routes, not for static assets
    // Static assets should already be handled by express.static middleware above
    const indexPath = path.join(APP_ROOT, 'dist', 'index.html');

    // Check if dist/index.html exists (production build available)
    if (fs.existsSync(indexPath)) {
        // Set no-cache headers for HTML to prevent service worker issues
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
        res.setHeader('Pragma', 'no-cache');
        res.setHeader('Expires', '0');
        res.type('html').send(renderIndexHtml(indexPath));
    } else {
        // In development, redirect to Vite dev server only if dist doesn't exist
        const redirectHost = getConnectableHost(req.hostname);
        res.redirect(`${req.protocol}://${redirectHost}:${VITE_PORT}${BASE_PATH}/`);
    }
});

/**
 * The built index.html with the base path filled in. The client is built with
 * relative asset URLs; `<base href>` makes them resolve from deep routes such as
 * /linkcli/session/x, and __LINKCLI_BASE_PATH__ tells the client where the API,
 * WebSockets and router live.
 */
function renderIndexHtml(indexPath: string): string {
    const html = fs.readFileSync(indexPath, 'utf8');
    const baseTags = `<base href="${BASE_PATH}/" /><script>window.__LINKCLI_BASE_PATH__=${JSON.stringify(BASE_PATH)};</script>`;
    return html.replace(/<head>/i, `<head>${baseTags}`);
}

if (BASE_PATH) {
    rootApp.use(BASE_PATH, app);
    // Anything outside the base path: an empty 404 that does not name the app.
    rootApp.use((_req, res) => {
        res.status(404).end();
    });
}

// global error middleware must be last
app.use((err: unknown, req: Request, res: Response, next: NextFunction) => {
  if (err instanceof AppError) {
    return res.status(err.statusCode).json({
      success: false,
      error: {
        code: err.code,
        message: err.message,
        details: err.details,
      },
    });
  }

  // body-parser rejects oversized or malformed bodies with a client-safe http-error.
  if (
    typeof err === 'object' && err !== null
    && 'expose' in err && err.expose === true
    && 'status' in err && typeof err.status === 'number' && err.status >= 400 && err.status < 500
    && 'type' in err && typeof err.type === 'string'
  ) {
    return res.status(err.status).json({
      success: false,
      error: {
        code: err.type === 'entity.too.large' ? 'PAYLOAD_TOO_LARGE' : 'INVALID_REQUEST_BODY',
        message: err.type === 'entity.too.large' ? 'Request body is too large' : 'Request body could not be parsed',
      },
    });
  }

  console.error(err);

  return res.status(500).json({
    success: false,
    error: {
      code: 'INTERNAL_ERROR',
      message: 'Internal server error',
    },
  });
});

const SERVER_PORT = Number.parseInt(process.env.SERVER_PORT || '3001', 10);
const HOST = process.env.HOST || '0.0.0.0';
const DISPLAY_HOST = getConnectableHost(HOST);
const HTTPS_ENABLED = isHttpsEnabled();
const PUBLIC_PROTOCOL = HTTPS_ENABLED ? 'https' : 'http';
const VITE_PORT = process.env.VITE_PORT || 5173;
const LOCAL_SERVER_MARKER_PATH = path.join(getAppDataDir(), 'local-server.json');

function getErrorCode(error: unknown): string | undefined {
    if (typeof error !== 'object' || error === null || !('code' in error)) {
        return undefined;
    }
    return String(error.code);
}

function getErrorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

async function writeLocalServerMarker() {
    const marker = {
        pid: process.pid,
        host: HOST,
        port: Number.parseInt(String(SERVER_PORT), 10),
        url: `http://${DISPLAY_HOST}:${SERVER_PORT}${BASE_PATH}`,
        installMode,
        appRoot: APP_ROOT,
        updatedAt: new Date().toISOString(),
    };

    await fsPromises.mkdir(path.dirname(LOCAL_SERVER_MARKER_PATH), { recursive: true });
    await fsPromises.writeFile(LOCAL_SERVER_MARKER_PATH, JSON.stringify(marker, null, 2), 'utf8');
}

async function removeLocalServerMarker() {
    try {
        const raw = await fsPromises.readFile(LOCAL_SERVER_MARKER_PATH, 'utf8');
        const marker = JSON.parse(raw);
        if (marker.pid && marker.pid !== process.pid) return;
    } catch (error) {
        if (getErrorCode(error) === 'ENOENT') return;
    }

    try {
        await fsPromises.unlink(LOCAL_SERVER_MARKER_PATH);
    } catch (error) {
        if (getErrorCode(error) !== 'ENOENT') {
            console.warn('[WARN] Could not remove local server marker:', getErrorMessage(error));
        }
    }
}

// Initialize database and start server
async function startServer() {
    try {
        // Initialize authentication database
        await initializeDatabase();

        // Configure Web Push (VAPID keys)
        configureWebPush();

        // Channel event logs: drop expired events, and push each new one to every open page.
        startChannel();
        setPendingInputChannelWriter(appendChannelEvent);
        // Waiting requests were held only by the previous process; ask the user about them again.
        const restoredInputs = restoreInputsLeftOpen(listUnclosedChannelEvents(INPUT_REQUESTED_KIND, INPUT_CLOSING_KINDS));
        if (restoredInputs > 0) console.log(`[channel] ${restoredInputs} unanswered request(s) from before the restart are waiting again`);
        onChannelEvent((event) => {
            broadcastToConnectedClients(JSON.stringify({ kind: 'channel_event', event, timestamp: new Date().toISOString() }));
        });

        // Resume Remote Run jobs left queued or running by a previous process.
        await startRemoteRun().catch((error: unknown) => {
            console.error('[remote-run] could not start:', error);
        });

        // Check if running in production mode (dist folder exists)
        const distIndexPath = path.join(APP_ROOT, 'dist', 'index.html');
        const isProduction = fs.existsSync(distIndexPath);

        // Log Claude implementation mode
        console.log(`${terminalTextStyles.info('[INFO]')} Using Claude Agents SDK for Claude integration`);
        console.log('');

        if (isProduction) {
            console.log(`${terminalTextStyles.info('[INFO]')} To run in production mode, go to ${PUBLIC_PROTOCOL}://${DISPLAY_HOST}:${SERVER_PORT}${BASE_PATH}/`);
        }

        console.log(`${terminalTextStyles.info('[INFO]')} To run in development mode with hot-module replacement, go to http://${DISPLAY_HOST}:${VITE_PORT}${BASE_PATH}/`);
   
        // HTTPS mode keeps `server` for all request/WebSocket handling and only
        // moves listen() to a listener that accepts HTTPS and loopback HTTP on one port.
        const httpsCredentials = HTTPS_ENABLED ? await ensureHttpsCredentials() : null;
        const listener = httpsCredentials ? createDualProtocolListener(server, httpsCredentials) : server;
        if (httpsCredentials && 'setCredentials' in listener) {
            // Picks up renewed certificates without a restart.
            watchHttpsCredentials(httpsCredentials, listener.setCredentials);
        }

        listener.listen(SERVER_PORT, HOST, async () => {
            const appInstallPath = APP_ROOT;
            await writeLocalServerMarker().catch((error) => {
                console.warn('[WARN] Could not write local server marker:', error.message);
            });

            console.log('');
            console.log(terminalTextStyles.dim('═'.repeat(63)));
            console.log(`  ${terminalTextStyles.bright('LinkCli Server - Ready')}`);
            console.log(terminalTextStyles.dim('═'.repeat(63)));
            console.log('');
            console.log(`${terminalTextStyles.info('[INFO]')} Server URL:  ${terminalTextStyles.bright(PUBLIC_PROTOCOL + '://' + DISPLAY_HOST + ':' + SERVER_PORT + BASE_PATH + '/')}`);
            if (httpsCredentials?.caCertPath) {
                console.log(`${terminalTextStyles.info('[INFO]')} HTTPS CA:    ${terminalTextStyles.dim(httpsCredentials.caCertPath)} (install on devices to trust; also at ${BASE_PATH}/linkcli-ca.crt)`);
            }
            console.log(`${terminalTextStyles.info('[INFO]')} Installed at: ${terminalTextStyles.dim(appInstallPath)}`);
            console.log(`${terminalTextStyles.tip('[TIP]')}  Run "linkcli status" for full configuration details`);
            console.log('');

            // OpenCode turn servers a killed CloudCLI process left behind keep
            // running until stopped; this is the first chance to do so.
            void reapOrphanedOpenCodeServers()
                .then((count) => {
                    if (count > 0) {
                        console.log(`${terminalTextStyles.info('[INFO]')} Stopped ${count} OpenCode server(s) left running by an earlier LinkCli process`);
                    }
                })
                .catch((error) => {
                    console.warn('[WARN] Could not check for leftover OpenCode servers:', getErrorMessage(error));
                });

            // Start watching the projects folder for changes
            await initializeSessionsWatcher();
            // Sends anything that came due while the server was not running,
            // then keeps polling.
            initializeScheduledMessageDispatcher(providerRuntimeService);

            // Start server-side plugin processes for enabled plugins
            startEnabledPluginServers().catch(err => {
                console.error('[Plugins] Error during startup:', err.message);
            });
        });

        await closeSessionsWatcher();
        closeScheduledMessageDispatcher();
        // Clean up plugin processes on shutdown
        const shutdownRuntimeServices = async () => {
            try {
                await browserUseService.stopAllSessions();
            } catch (err) {
                console.error('[Browser] Error stopping sessions during shutdown:', getErrorMessage(err));
            }
            try {
                await stopAllPlugins();
            } catch (err) {
                console.error('[Plugins] Error stopping plugins during shutdown:', getErrorMessage(err));
            }
            try {
                await removeLocalServerMarker();
            } catch (err) {
                console.error('[Local Server] Error removing server marker during shutdown:', getErrorMessage(err));
            }
            process.exit(0);
        };
        process.on('SIGTERM', () => void shutdownRuntimeServices());
        process.on('SIGINT', () => void shutdownRuntimeServices());
    } catch (error) {
        console.error('[ERROR] Failed to start server:', error);
        process.exit(1);
    }
}

startServer();
