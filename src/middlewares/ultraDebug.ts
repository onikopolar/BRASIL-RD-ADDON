import { Request, Response, NextFunction } from 'express';
import { Logger } from '../utils/logger.js';
import crypto from 'crypto';
import { extrairIp } from './clientInfo.js';

const logger = new Logger('ULTRA-DEBUG');
const manifestLogger = new Logger('MANIFEST-DEBUG');
const configureLogger = new Logger('CONFIGURE-DEBUG');

const SKIP_PATHS = ['/health', '/metrics', '/favicon.ico', '/cache/status'];

const PREVIEW_MAX_CHARS = 200;

// Módulo: helpers puros, sem estado.

// Mascara API keys na URL: /torbox=XXX, /realdebrid=XXX (qualquer tamanho/formato)
// e parâmetros de query como token, apikey e api_key.
function maskUrl(url: string): string {
  let masked = url.replace(/(\/(?:torbox|realdebrid)=)([^\/?\s"']+)/gi, '$1***');
  masked = masked.replace(/([?&](?:token|apikey|api_key)=)([^&\s"']+)/gi, '$1***');
  return masked;
}

// Preview barato: só corta strings. Nunca faz JSON.stringify.
// (res.json() do Express já chama res.send() com a string pronta,
// então o body que chega aqui normalmente já é string.)
function getBodyPreview(body: any): string {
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

function shouldSkipPath(path: string): boolean {
  return SKIP_PATHS.some(p => path === p || path.startsWith(p));
}

function generateRequestId(): string {
  return crypto.randomUUID().substring(0, 8);
}

// Fábrica única para os middlewares de log informativo (manifest/configure).
function createInfoMiddleware(log: Logger, mensagem: string, shouldLog?: (req: any) => boolean) {
  return (req: any, _res: any, next: NextFunction) => {
    if (req._skipAppLogs) return next();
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
  return (req: any, res: any, next: NextFunction) => {
    const requestId = generateRequestId();
    req._ultraDebugId = requestId;

    const shouldSkip = shouldSkipPath(req.path);

    // Rotas ignoradas (health, metrics...) não precisam de nenhum wrapper
    if (shouldSkip) {
      return next();
    }

    // Requests de manifest feitas pelo app (Nuvio/Stremio mobile):
    // silencia ▶ REQUEST e ◀ RESPONSE. A flag é setada em server.ts
    // pelo detector que roda antes deste middleware.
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

    // Guarda só um pedacinho (200 chars) do corpo da resposta.
    // Só res.send é interceptado: res.json() chama res.send() por dentro,
    // então interceptar os dois gerava log duplicado.
    let bodyPreview = '';
    const originalSend = res.send.bind(res);
    res.send = function (body: any) {
      if (!bodyPreview) {
        bodyPreview = getBodyPreview(body);
      }
      return originalSend(body);
    };

    // Um único log por requisição, quando a resposta termina.
    // Cobre json, send, redirect e end sem precisar de wrappers.
    res.on('finish', () => {
      const responseTime = Date.now() - startTime;
      const statusCode = res.statusCode;
      const size = Number(res.getHeader('content-length')) || 0;
      const location = res.getHeader('location');

      if (location && statusCode >= 300 && statusCode < 400) {
        logger.debug(
          `◀ RESPONSE #${requestId} ${statusCode} (${responseTime}ms) REDIRECT → ${maskUrl(String(location))}`
        );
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

export const manifestDebugMiddleware = () =>
  createInfoMiddleware(manifestLogger, ' MANIFEST SOLICITADO', (req) => {
    const ua = req.headers['user-agent'] || '';
    return !/okhttp|stremio/i.test(ua);
  });

export const configureDebugMiddleware = () =>
  createInfoMiddleware(configureLogger, ' PÁGINA DE CONFIGURAÇÃO SOLICITADA');