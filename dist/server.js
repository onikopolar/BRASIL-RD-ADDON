"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
require("dotenv/config");
const dns_1 = __importDefault(require("dns"));
dns_1.default.setServers(['8.8.8.8', '1.1.1.1']);
const express_1 = __importDefault(require("express"));
const cors_1 = __importDefault(require("cors"));
const path_1 = __importDefault(require("path"));
const models_js_1 = require("./database/models.js");
const manifest_js_1 = require("./rotas/manifest.js");
const configureTemplate_js_1 = require("./rotas/configureTemplate.js");
const streamHandlerBuilder_js_1 = require("./rotas/streamHandlerBuilder.js");
const basicRoutes_js_1 = require("./rotas/basicRoutes.js");
const resolveRoutes_js_1 = require("./rotas/resolveRoutes.js");
const staticRoutes_js_1 = require("./rotas/staticRoutes.js");
const serverFunctions_js_1 = require("./rotas/serverFunctions.js");
const logger_js_1 = require("./utils/logger.js");
const clientInfo_js_1 = require("./middlewares/clientInfo.js");
const rateLimit_js_1 = require("./middlewares/rateLimit.js");
const MetricsService_js_1 = require("./catalogo/MetricsService.js");
const ultraDebug_js_1 = require("./middlewares/ultraDebug.js");
const etag_js_1 = require("./middlewares/etag.js");
const CamCleanupService_js_1 = require("./services/scraper/CamCleanupService.js");
const logger = new logger_js_1.Logger('Main');
const app = (0, express_1.default)();
app.set('trust proxy', 1);
app.use((0, cors_1.default)({
    origin: '*',
    methods: ['GET', 'POST', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'Accept'],
    exposedHeaders: ['Content-Length', 'X-Request-ID']
}));
app.use(express_1.default.json());
app.use((0, ultraDebug_js_1.ultraDebugMiddleware)());
app.use((0, clientInfo_js_1.clientInfoMiddleware)());
app.use(MetricsService_js_1.metricsService.httpMetricsMiddleware());
app.use((0, rateLimit_js_1.createRateLimiter)());
function interceptorTorrentio(req, res, next) {
    if (req.path.includes('/realdebrid=')) {
        req._torrentioHandled = true;
    }
    next();
}
app.use(interceptorTorrentio);
app.get('/metrics', MetricsService_js_1.metricsService.metricsRoute());
const videosPath = path_1.default.join(__dirname, 'videos');
app.use('/videos', express_1.default.static(videosPath));
app.use('/static/videos', express_1.default.static(videosPath));
async function initializeDatabase() {
    try {
        let syncOptions = {};
        if (process.env.NODE_ENV === 'development') {
            syncOptions = { alter: true };
        }
        await models_js_1.sequelize.sync(syncOptions);
        await models_js_1.sequelize.authenticate();
    }
    catch (error) {
        let mensagemErro = 'Erro desconhecido';
        if (error instanceof Error) {
            mensagemErro = error.message;
        }
        logger.error('Falha no banco de dados', {
            error: mensagemErro
        });
        if (process.env.NODE_ENV === 'production') {
            logger.warn('Continuando sem banco de dados em produção');
        }
        else {
            throw error;
        }
    }
}
function cacheECorsBasicos(req, res, next) {
    if (!res.getHeader('Cache-Control')) {
        res.setHeader('Cache-Control', 'max-age=300, public, must-revalidate');
        res.setHeader('Pragma', 'no-cache');
    }
    if (!res.getHeader('Access-Control-Allow-Origin')) {
        res.setHeader('Access-Control-Allow-Origin', '*');
    }
    if (!res.getHeader('Access-Control-Allow-Methods')) {
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    }
    next();
}
app.use(cacheECorsBasicos);
app.use((0, etag_js_1.etagMiddleware)({
    excludePaths: ['/resolve'],
    defaultMaxAge: 300,
}));
function sendManifest(req, res, loggerName, extraLog = {}) {
    const ultraLogger = new logger_js_1.Logger(loggerName);
    const apiKey = req.params.apiKey;
    const quality = req.params.quality;
    let apiKeyPreview = 'NONE';
    if (apiKey) {
        apiKeyPreview = apiKey.substring(0, 4) + '...' + apiKey.substring(apiKey.length - 4);
    }
    ultraLogger.info('MANIFEST solicitado', {
        requestId: req._ultraDebugId,
        apiKeyPreview: apiKeyPreview,
        apiKeyLength: apiKey?.length || 0,
        manifestId: manifest_js_1.manifest.id,
        quality: quality,
        manifestVersion: manifest_js_1.manifest.version,
        host: req.get('host'),
        origin: req.get('origin'),
        userAgent: req.get('user-agent')?.substring(0, 80),
        ...extraLog,
    });
    res.setHeader('Cache-Control', 'max-age=86400, public');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Expose-Headers', 'Content-Length, X-Request-ID, ETag');
    res.json(manifest_js_1.manifest);
}
function sendConfigure(req, res, loggerName, extraLog = {}) {
    const ultraLogger = new logger_js_1.Logger(loggerName);
    const apiKey = req.params.apiKey || '';
    ultraLogger.info('CONFIGURE solicitado', {
        requestId: req._ultraDebugId,
        apiKeyPresent: !!apiKey,
        apiKeyLength: apiKey?.length || 0,
        manifestVersion: manifest_js_1.manifest.version,
        manifestId: manifest_js_1.manifest.id,
        host: req.get('host'),
        protocol: req.protocol,
        origin: req.get('origin'),
        ...extraLog,
    });
    res.setHeader('Cache-Control', 'max-age=3600, public');
    res.setHeader('content-type', 'text/html');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.end((0, configureTemplate_js_1.configureTemplate)(manifest_js_1.manifest, apiKey));
}
function rotaManifestPadrao(req, res) {
    sendManifest(req, res, 'SDK-MANIFEST');
}
app.get('/manifest.json', (0, ultraDebug_js_1.manifestDebugMiddleware)(), rotaManifestPadrao);
function rotaManifestTorbox(req, res) {
    sendManifest(req, res, 'TORBOX-MANIFEST');
}
app.get('/torbox=:apiKey/qualidade=:quality/manifest.json', rateLimit_js_1.torrentioRateLimiter, (0, ultraDebug_js_1.manifestDebugMiddleware)(), rotaManifestTorbox);
app.get('/torbox=:apiKey/manifest.json', rateLimit_js_1.torrentioRateLimiter, (0, ultraDebug_js_1.manifestDebugMiddleware)(), rotaManifestTorbox);
function rotaManifestRealDebrid(req, res) {
    sendManifest(req, res, 'RD-MANIFEST');
}
app.get('/realdebrid=:apiKey/manifest.json', rateLimit_js_1.torrentioRateLimiter, (0, ultraDebug_js_1.manifestDebugMiddleware)(), rotaManifestRealDebrid);
function rotaConfigurePadrao(req, res) {
    sendConfigure(req, res, 'SDK-CONFIGURE');
}
app.get('/configure', (0, ultraDebug_js_1.configureDebugMiddleware)(), rotaConfigurePadrao);
function rotaConfigureTorbox(req, res) {
    sendConfigure(req, res, 'NUVIO-CONFIGURE');
}
app.get('/torbox=:apiKey/qualidade=:quality/configure', (0, ultraDebug_js_1.configureDebugMiddleware)(), rotaConfigureTorbox);
app.get('/torbox=:apiKey/configure', (0, ultraDebug_js_1.configureDebugMiddleware)(), rotaConfigureTorbox);
function rotaConfigureRealDebrid(req, res) {
    sendConfigure(req, res, 'NUVIO-CONFIGURE-RD');
}
app.get('/realdebrid=:apiKey/configure', (0, ultraDebug_js_1.configureDebugMiddleware)(), rotaConfigureRealDebrid);
function resumirStream(s) {
    const provider = (s.title || '').match(/⚙️\s*([^\n]+)/)?.[1] || '?';
    const quality = s.behaviorHints?.streamQuality || '?';
    const name = (s.title || '').split('\n')[0].substring(0, 50);
    return `${provider} ${quality} | ${name}`;
}
async function rotaStreamTorbox(req, res) {
    const ultraLogger = new logger_js_1.Logger('STREAM-TORBOX');
    const { apiKey, type, id, quality } = req.params;
    const decodedId = decodeURIComponent(id);
    const requestId = req._ultraDebugId || 'no-id';
    let tmdbInfo = null;
    const imdbMatch = decodedId.match(/^(tt\d+)/);
    let imdbId = null;
    if (imdbMatch) {
        imdbId = imdbMatch[1];
    }
    if (imdbId) {
        try {
            const { StreamHandler } = await import('./stream/StreamHandler.js');
            const streamHandler = StreamHandler.getInstance();
            const seasonMatch = decodedId.match(/^tt\d+:(\d+):(\d+)/);
            let season = undefined;
            if (seasonMatch) {
                season = parseInt(seasonMatch[1]);
            }
            const tmdb = await streamHandler.catalog.getTmdbSearchData(imdbId, season);
            tmdbInfo = {
                imdbId,
                searchTitle: tmdb.searchTitle,
                originalTitle: tmdb.imdbTitles?.originalTitle,
                portugueseTitle: tmdb.imdbTitles?.portugueseTitle,
                year: tmdb.imdbTitles?.year,
                mediaType: tmdb.imdbTitles?.mediaType,
                allTitles: tmdb.imdbTitles?.allTitles,
                seasonYear: tmdb.seasonYear,
            };
        }
        catch (error) {
            tmdbInfo = { error: 'Falha ao obter dados TMDB' };
        }
    }
    let apiKeyPreview = 'NONE';
    if (apiKey) {
        apiKeyPreview = apiKey.substring(0, 4) + '...' + apiKey.substring(apiKey.length - 4);
    }
    ultraLogger.info('═══════════════════════════════════════', {});
    ultraLogger.info(' STREAM SOLICITADO (Torbox route)', {
        requestId,
        type,
        quality: quality,
        id: decodedId,
        apiKeyPresent: !!apiKey,
        apiKeyLength: apiKey?.length || 0,
        apiKeyPreview: apiKeyPreview,
        host: req.get('host'),
        origin: req.get('origin'),
        userAgent: req.get('user-agent')?.substring(0, 100),
        clientInfo: req._clientInfo,
        tmdb: tmdbInfo,
    });
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
    res.setHeader('Access-Control-Expose-Headers', 'Content-Type, Content-Length');
    try {
        if (!apiKey || apiKey.length < 10) {
            let motivo = 'API Key muito curta (< 10 chars)';
            if (!apiKey) {
                motivo = 'API Key ausente';
            }
            ultraLogger.warn(' API Key inválida ou ausente para stream', {
                requestId,
                apiKeyLength: apiKey?.length || 0,
                reason: motivo,
            });
            return res.json({ streams: [] });
        }
        const { StreamHandler } = await import('./stream/StreamHandler.js');
        const streamHandler = StreamHandler.getInstance();
        const protocol = req.get('x-forwarded-proto') || 'https';
        const host = req.get('host');
        if (host) {
            streamHandler.setStaticResponseBaseUrl(`${protocol}://${host}`);
        }
        const streamRequest = {
            type: type,
            id: decodedId,
            apiKey: apiKey,
            config: {
                quality: quality && quality.split(","),
                language: 'pt-BR',
                streamType: 'direct',
                maxResults: '25'
            }
        };
        const result = await streamHandler.handleStreamRequest(streamRequest);
        const primeirosStreams = result.streams?.slice(0, 8) || [];
        const resumo = [];
        for (let i = 0; i < primeirosStreams.length; i++) {
            resumo.push(resumirStream(primeirosStreams[i]));
        }
        ultraLogger.info(' STREAM RESULT retornado', {
            requestId,
            totalStreams: result.streams?.length || 0,
            resumo: resumo,
        });
        for (let i = 0; i < result.streams.length; i++) {
            const stream = result.streams[i];
            let quality = 'unknown';
            if (stream.behaviorHints?.streamQuality) {
                quality = stream.behaviorHints.streamQuality;
            }
            else if (stream.title) {
                if (stream.title.includes('1080p') || stream.title.includes('1080')) {
                    quality = '1080p';
                }
                else if (stream.title.includes('720p') || stream.title.includes('720')) {
                    quality = '720p';
                }
                else if (stream.title.includes('2160p') || stream.title.includes('4K')) {
                    quality = '2160p';
                }
                else if (stream.title.includes('HD')) {
                    quality = 'HD';
                }
            }
            MetricsService_js_1.metricsService.recordStreamReturned(type, quality);
        }
        return res.json(result);
    }
    catch (error) {
        let errorMsg = 'Erro desconhecido';
        let stackTrace = undefined;
        if (error instanceof Error) {
            errorMsg = error.message;
            stackTrace = error.stack?.substring(0, 500);
        }
        ultraLogger.error(' ERRO FATAL na rota Torrentio Stream', {
            requestId,
            error: errorMsg,
            stack: stackTrace,
            type,
            id: decodedId,
        });
        return res.json({ streams: [] });
    }
}
app.get('/torbox=:apiKey/qualidade=:quality/stream/:type/:id.json', rateLimit_js_1.torrentioRateLimiter, rotaStreamTorbox);
app.get('/torbox=:apiKey/stream/:type/:id.json', rateLimit_js_1.torrentioRateLimiter, rotaStreamTorbox);
function pularSeJaTratadoPeloTorrentio(req, res, next) {
    if (req._torrentioHandled) {
        return next('route');
    }
    next();
}
app.use(pularSeJaTratadoPeloTorrentio);
function logarRotasDoSdk(req, res, next) {
    const sdkLogger = new logger_js_1.Logger('SDK-Router');
    const sdkPaths = ['/manifest.json', '/stream/', '/configure'];
    let isSdkPath = false;
    for (let i = 0; i < sdkPaths.length; i++) {
        const p = sdkPaths[i];
        if (req.path === p || req.path.startsWith(p)) {
            isSdkPath = true;
            break;
        }
    }
    if (isSdkPath) {
        sdkLogger.info(' Rota caiu no Stremio SDK Router', {
            requestId: req._ultraDebugId,
            method: req.method,
            path: req.path,
            originalUrl: req.originalUrl?.substring(0, 200),
            query: req.query,
            params: req.params,
        });
    }
    next();
}
app.use(logarRotasDoSdk);
async function startServer() {
    try {
        const startupLogger = new logger_js_1.Logger('Startup');
        startupLogger.info(`BRASIL RD Addon starting on port ${process.env.PORT || 7000}`);
        await initializeDatabase();
        (0, basicRoutes_js_1.setupBasicRoutes)(app, manifest_js_1.manifest);
        (0, resolveRoutes_js_1.setupResolveRoutes)(app);
        (0, staticRoutes_js_1.setupStaticRoutes)(app);
        const builder = (0, streamHandlerBuilder_js_1.createStremioBuilder)(manifest_js_1.manifest);
        const stremioRouter = (0, streamHandlerBuilder_js_1.getStremioRouter)(builder);
        app.use(stremioRouter);
        let port = 7000;
        if (process.env.PORT) {
            port = parseInt(process.env.PORT);
        }
        (0, serverFunctions_js_1.createServer)(app, port);
        CamCleanupService_js_1.CamCleanupService.getInstance().start();
    }
    catch (error) {
        let mensagemErro = 'Erro desconhecido';
        if (error instanceof Error) {
            mensagemErro = error.message;
        }
        logger.error('Falha na inicializacao do servidor', {
            error: mensagemErro
        });
        process.exit(1);
    }
}
startServer();
