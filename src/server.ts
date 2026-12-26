import 'dotenv/config';

import dns from 'dns';
dns.setServers(['8.8.8.8', '1.1.1.1']);

import express from 'express';
import cors from 'cors';
import path from 'path';
import { fileURLToPath } from 'url';
import { sequelize } from './database/models.js';
import { manifest } from './rotas/manifest.js';
import { configureTemplate } from './rotas/configureTemplate.js';
import { createStremioBuilder, getStremioRouter } from './rotas/streamHandlerBuilder.js';
import { setupBasicRoutes } from './rotas/basicRoutes.js';
import { setupResolveRoutes } from './rotas/resolveRoutes.js';
import { setupStaticRoutes } from './rotas/staticRoutes.js';
import { createServer } from './rotas/serverFunctions.js';
import { Logger } from './utils/logger.js';
import { clientInfoMiddleware } from './middlewares/clientInfo.js';
import { createRateLimiter, torrentioRateLimiter } from './middlewares/rateLimit.js';
import { metricsService } from './catalogo/MetricsService.js';
import { ultraDebugMiddleware, manifestDebugMiddleware, configureDebugMiddleware } from './middlewares/ultraDebug.js';
import { etagMiddleware } from './middlewares/etag.js';
import { CamCleanupService } from './services/scraper/CamCleanupService.js';


const __dirname = path.dirname(fileURLToPath(import.meta.url));

const logger = new Logger('Main');
const app = express();

app.set('trust proxy', 1);

// CORS
app.use(cors({
    origin: '*',
    methods: ['GET', 'POST', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'Accept'],
    exposedHeaders: ['Content-Length', 'X-Request-ID']
}));

app.use(express.json());

// Marca requests de manifest feitas pelo app (Nuvio/Stremio mobile) pra
// serem silenciadas nos middlewares globais. Roda ANTES do ultraDebug pra
// flag estar setada quando os outros middlewares checarem.
app.use((req: any, _res: any, next: any) => {
    const ua = req.headers['user-agent'] || '';
    if ((req.path || '').includes('/manifest.json') && /okhttp|stremio/i.test(ua)) {
        req._skipAppLogs = true;
    }
    next();
});

app.use(ultraDebugMiddleware());
app.use(clientInfoMiddleware());
app.use(metricsService.httpMetricsMiddleware());
app.use(createRateLimiter());

// Interceptor Torrentio
function interceptorTorrentio(req: any, res: any, next: any) {
    if (req.path.includes('/realdebrid=')) {
        req._torrentioHandled = true;
    }
    next();
}

app.use(interceptorTorrentio);

app.get('/metrics', metricsService.metricsRoute());

const videosPath = path.join(__dirname, 'videos');
app.use('/videos', express.static(videosPath));
app.use('/static/videos', express.static(videosPath));

async function initializeDatabase() {
    try {
        let syncOptions: any = {};
        if (process.env.NODE_ENV === 'development') {
            syncOptions = { alter: true };
        }

        await sequelize.sync(syncOptions);
        await sequelize.authenticate();
    } catch (error) {
        let mensagemErro = 'Erro desconhecido';
        if (error instanceof Error) {
            mensagemErro = error.message;
        }

        logger.error('Falha no banco de dados', {
            error: mensagemErro
        });

        if (process.env.NODE_ENV === 'production') {
            logger.warn('Continuando sem banco de dados em produção');
        } else {
            throw error;
        }
    }
}

// Cache + CORS básicos
function cacheECorsBasicos(req: any, res: any, next: any) {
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

app.use(etagMiddleware({
    excludePaths: ['/resolve'],
    defaultMaxAge: 300,
}));

//  Helpers de resposta para manifest e configure 

function sendManifest(req: any, res: any, loggerName: string, extraLog: Record<string, any> = {}) {
    const ultraLogger = new Logger(loggerName);
    const apiKey = req.params.apiKey;
    const quality = req.params.quality;
    const ua = req.get('user-agent') || '';
    const ehClienteApp = /okhttp|stremio/i.test(ua);

    let apiKeyPreview = 'NONE';
    if (apiKey) {
        apiKeyPreview = apiKey.substring(0, 4) + '...' + apiKey.substring(apiKey.length - 4);
    }

    if (!ehClienteApp) {
        ultraLogger.info('MANIFEST solicitado', {
            requestId: req._ultraDebugId,
            apiKeyPreview: apiKeyPreview,
            apiKeyLength: apiKey?.length || 0,
            manifestId: manifest.id,
            quality: quality,
            manifestVersion: manifest.version,
            host: req.get('host'),
            origin: req.get('origin'),
            userAgent: ua.substring(0, 80),
            ...extraLog,
        });
    }

    res.setHeader('Cache-Control', 'max-age=86400, public');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Expose-Headers', 'Content-Length, X-Request-ID, ETag');
    res.json(manifest);
}

function sendConfigure(req: any, res: any, loggerName: string, extraLog: Record<string, any> = {}) {
    const ultraLogger = new Logger(loggerName);
    const apiKey = req.params.apiKey || '';

    ultraLogger.info('CONFIGURE solicitado', {
        requestId: req._ultraDebugId,
        apiKeyPresent: !!apiKey,
        apiKeyLength: apiKey?.length || 0,
        manifestVersion: manifest.version,
        manifestId: manifest.id,
        host: req.get('host'),
        protocol: req.protocol,
        origin: req.get('origin'),
        ...extraLog,
    });

    res.setHeader('Cache-Control', 'max-age=3600, public');
    res.setHeader('content-type', 'text/html');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.end(configureTemplate(manifest, apiKey));
}

//  Rotas de manifest e configure (compatíveis com Stremio e Nuvio) 

// Manifest padrão (usado pelo Stremio SDK)
function rotaManifestPadrao(req: any, res: any) {
    sendManifest(req, res, 'SDK-MANIFEST');
}
app.get('/manifest.json', manifestDebugMiddleware(), rotaManifestPadrao);

// Manifest via Torbox (formato Torrentio, usado por Stremio e Nuvio)
function rotaManifestTorbox(req: any, res: any) {
    sendManifest(req, res, 'TORBOX-MANIFEST');
}
app.get('/torbox=:apiKey/qualidade=:quality/manifest.json', torrentioRateLimiter, manifestDebugMiddleware(), rotaManifestTorbox);
app.get('/torbox=:apiKey/manifest.json', torrentioRateLimiter, manifestDebugMiddleware(), rotaManifestTorbox);


// Compatibilidade: Manifest via RealDebrid
function rotaManifestRealDebrid(req: any, res: any) {
    sendManifest(req, res, 'RD-MANIFEST');
}
app.get('/realdebrid=:apiKey/manifest.json', torrentioRateLimiter, manifestDebugMiddleware(), rotaManifestRealDebrid);

// Configure padrão (Stremio SDK)
function rotaConfigurePadrao(req: any, res: any) {
    sendConfigure(req, res, 'SDK-CONFIGURE');
}
app.get('/configure', configureDebugMiddleware(), rotaConfigurePadrao);

// Configure via Torbox (Nuvio gera automaticamente /configure a partir da URL base)
function rotaConfigureTorbox(req: any, res: any) {
    sendConfigure(req, res, 'NUVIO-CONFIGURE');
}
app.get('/torbox=:apiKey/qualidade=:quality/configure', configureDebugMiddleware(), rotaConfigureTorbox);
app.get('/torbox=:apiKey/configure', configureDebugMiddleware(), rotaConfigureTorbox);


// Compatibilidade: Configure via RealDebrid
function rotaConfigureRealDebrid(req: any, res: any) {
    sendConfigure(req, res, 'NUVIO-CONFIGURE-RD');
}
app.get('/realdebrid=:apiKey/configure', configureDebugMiddleware(), rotaConfigureRealDebrid);

//  Rota de stream (Torrentio) 

// Transforma um stream em uma linha de texto resumida para o log
function resumirStream(s: any) {
    const provider = (s.title || '').match(/⚙️\s*([^\n]+)/)?.[1] || '?';
    const quality = s.behaviorHints?.streamQuality || '?';
    const name = (s.title || '').split('\n')[0].substring(0, 50);
    return `${provider} ${quality} | ${name}`;
}

async function rotaStreamTorbox(req: any, res: any) {
    const ultraLogger = new Logger('STREAM-TORBOX');
    const { apiKey, type, id, quality } = req.params;
    const decodedId = decodeURIComponent(id);
    const requestId = req._ultraDebugId || 'no-id';

    let tmdbInfo: any = null;
    const imdbMatch = decodedId.match(/^(tt\d+)/);

    let imdbId: any = null;
    if (imdbMatch) {
        imdbId = imdbMatch[1];
    }

    if (imdbId) {
        try {
            const { StreamHandler } = await import('./stream/StreamHandler.js');
            const streamHandler = StreamHandler.getInstance();
            const seasonMatch = decodedId.match(/^tt\d+:(\d+):(\d+)/);

            let season: number | undefined = undefined;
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
        } catch (error) {
            tmdbInfo = { error: 'Falha ao obter dados TMDB' };
        }
    }

    // Mostra só o começo e o fim da chave (por segurança nos logs)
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
        clientInfo: (req as any)._clientInfo,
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
            type: type as 'movie' | 'series',
            id: decodedId,
            apiKey: apiKey,
            config: {
                // quality aqui é importante pois vai ser usado no filtro de qualidade. Feature vinda do configure.
                quality: quality && quality.split(","),
                language: 'pt-BR',
                streamType: 'direct',
                maxResults: '25'
            }
        };

        const result = await streamHandler.handleStreamRequest(streamRequest);

        // Monta o resumo dos 8 primeiros streams para o log
        const primeirosStreams = result.streams?.slice(0, 8) || [];
        const resumo: string[] = [];
        for (let i = 0; i < primeirosStreams.length; i++) {
            resumo.push(resumirStream(primeirosStreams[i]));
        }

        ultraLogger.info(' STREAM RESULT retornado', {
            requestId,
            totalStreams: result.streams?.length || 0,
            resumo: resumo,
        });

        // Registra a métrica de qualidade de cada stream retornado
        for (let i = 0; i < result.streams.length; i++) {
            const stream: any = result.streams[i];
            let quality = 'unknown';

            if (stream.behaviorHints?.streamQuality) {
                quality = stream.behaviorHints.streamQuality;
            } else if (stream.title) {
                if (stream.title.includes('1080p') || stream.title.includes('1080')) {
                    quality = '1080p';
                } else if (stream.title.includes('720p') || stream.title.includes('720')) {
                    quality = '720p';
                } else if (stream.title.includes('2160p') || stream.title.includes('4K')) {
                    quality = '2160p';
                } else if (stream.title.includes('HD')) {
                    quality = 'HD';
                }
            }

            metricsService.recordStreamReturned(type, quality);
        }

        return res.json(result);
    } catch (error) {
        let errorMsg = 'Erro desconhecido';
        let stackTrace: string | undefined = undefined;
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

app.get('/torbox=:apiKey/qualidade=:quality/stream/:type/:id.json', torrentioRateLimiter, rotaStreamTorbox);
app.get('/torbox=:apiKey/stream/:type/:id.json', torrentioRateLimiter, rotaStreamTorbox);

//  Stremio SDK Router (para rotas não cobertas acima) 

function pularSeJaTratadoPeloTorrentio(req: any, res: any, next: any) {
    if (req._torrentioHandled) {
        return next('route');
    }
    next();
}

app.use(pularSeJaTratadoPeloTorrentio);

function logarRotasDoSdk(req: any, res: any, next: any) {
    const sdkLogger = new Logger('SDK-Router');
    const sdkPaths = ['/manifest.json', '/stream/', '/configure'];

    // Verifica se o caminho da requisição bate com algum caminho do SDK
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
        const startupLogger = new Logger('Startup');
        startupLogger.info(`BRASIL RD Addon starting on port ${process.env.PORT || 7000}`);

        await initializeDatabase();

        setupBasicRoutes(app, manifest);
        setupResolveRoutes(app);
        setupStaticRoutes(app);

        const builder = createStremioBuilder(manifest);
        const stremioRouter = getStremioRouter(builder);

        app.use(stremioRouter);

        let port = 7000;
        if (process.env.PORT) {
            port = parseInt(process.env.PORT);
        }
        createServer(app, port);

        CamCleanupService.getInstance().start();
    } catch (error) {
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