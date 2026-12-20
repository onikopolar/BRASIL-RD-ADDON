import rateLimit from 'express-rate-limit';
const isDevelopment = process.env.NODE_ENV === 'development';
export const createRateLimiter = () => {
    if (isDevelopment) {
        return (req, res, next) => next();
    }
    return rateLimit({
        windowMs: 15 * 60 * 1000,
        max: 300,
        message: {
            error: 'Muitas requisições. Tente novamente em 15 minutos.',
            retryAfter: '15 minutos'
        },
        standardHeaders: true,
        legacyHeaders: false,
        skipSuccessfulRequests: false
    });
};
export const torrentioRateLimiter = (() => {
    if (isDevelopment) {
        return (req, res, next) => next();
    }
    const limiterInstance = rateLimit({
        windowMs: 15 * 60 * 1000,
        max: 500,
        message: {
            error: 'Limite de requisições Torrentio excedido. Aguarde 15 minutos.',
            retryAfter: '15 minutos'
        },
        standardHeaders: true,
        legacyHeaders: false,
        skipSuccessfulRequests: false
    });
    return (req, res, next) => {
        limiterInstance(req, res, next);
    };
})();
