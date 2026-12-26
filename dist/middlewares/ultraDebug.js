import { Logger } from '../utils/logger.js';
import crypto from 'crypto';
import { extrairIp } from './clientInfo.js';
const logger = new Logger('ULTRA-DEBUG');
const manifestLogger = new Logger('MANIFEST-DEBUG');
const configureLogger = new Logger('CONFIGURE-DEBUG');
const SKIP_PATHS = ['/health', '/metrics', '/favicon.ico', '/cache/status'];
const PREVIEW_MAX_CHARS = 200;
function maskUrl(url) {
    let masked = url.replace(/(\/(?:torbox|realdebrid)=)([^\/?\s"']+)/gi, '$1***');
    masked = masked.replace(/([?&](?:token|apikey|api_key)=)([^&\s"']+)/gi, '$1***');
    return masked;
}
function getBodyPreview(body) {
    if (typeof body === 'string') {
        if (body.length > PREVIEW_MAX_CHARS) {
            return body.substring(0, PREVIEW_MAX_CHARS) + '...';
        }
        return body;
    }
    if (Buffer.isBuffer(body)) {
        return `[buffer ${body.length} bytes]`;
    }
    return '';
}
function shouldSkipPath(path) {
    return SKIP_PATHS.some(p => path === p || path.startsWith(p));
}
function generateRequestId() {
    return crypto.randomUUID().substring(0, 8);
}
function createInfoMiddleware(log, mensagem, shouldLog) {
    return (req, _res, next) => {
        if (req._skipAppLogs)
            return next();
        if (!shouldLog || shouldLog(req)) {
            log.info(mensagem, {
                requestId: req._ultraDebugId,
                host: req.headers.host,
                userAgent: req.headers['user-agent']?.substring(0, 100),
            });
        }
        next();
    };
}
export const ultraDebugMiddleware = () => {
    return (req, res, next) => {
        const requestId = generateRequestId();
        req._ultraDebugId = requestId;
        const shouldSkip = shouldSkipPath(req.path);
        if (shouldSkip) {
            return next();
        }
        if (req._skipAppLogs) {
            return next();
        }
        const startTime = Date.now();
        const { ip, source } = extrairIp(req);
        logger.debug(`▶ REQUEST #${requestId} ${req.method} ${maskUrl(req.path)}`, {
            ip,
            ipSource: source,
            userAgent: req.headers['user-agent']?.substring(0, 120),
        });
        let bodyPreview = '';
        const originalSend = res.send.bind(res);
        res.send = function (body) {
            if (!bodyPreview) {
                bodyPreview = getBodyPreview(body);
            }
            return originalSend(body);
        };
        res.on('finish', () => {
            const responseTime = Date.now() - startTime;
            const statusCode = res.statusCode;
            const size = Number(res.getHeader('content-length')) || 0;
            const location = res.getHeader('location');
            if (location && statusCode >= 300 && statusCode < 400) {
                logger.debug(`◀ RESPONSE #${requestId} ${statusCode} (${responseTime}ms) REDIRECT → ${maskUrl(String(location))}`);
                return;
            }
            logger.debug(`◀ RESPONSE #${requestId} ${statusCode} (${responseTime}ms)`, {
                size,
                preview: maskUrl(bodyPreview),
            });
        });
        next();
    };
};
export const manifestDebugMiddleware = () => createInfoMiddleware(manifestLogger, ' MANIFEST SOLICITADO', (req) => {
    const ua = req.headers['user-agent'] || '';
    return !/okhttp|stremio/i.test(ua);
});
export const configureDebugMiddleware = () => createInfoMiddleware(configureLogger, ' PÁGINA DE CONFIGURAÇÃO SOLICITADA');
