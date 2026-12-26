import client from 'prom-client';
import { Logger } from '../utils/logger.js';
export class MetricsService {
    constructor() {
        this.logger = new Logger('MetricsService');
        this.register = new client.Registry();
        this.isInitialized = false;
        client.collectDefaultMetrics({ register: this.register });
        this.initializeMetrics();
    }
    initializeMetrics() {
        try {
            const registers = [this.register];
            this.httpRequestDuration = new client.Histogram({
                name: 'http_request_duration_seconds',
                help: 'Duração das requisições HTTP em segundos',
                labelNames: ['method', 'route', 'status_code'],
                buckets: [0.1, 0.5, 1, 2, 5, 10],
                registers
            });
            this.httpRequestTotal = new client.Counter({
                name: 'http_requests_total',
                help: 'Total de requisições HTTP',
                labelNames: ['method', 'route', 'status_code'],
                registers
            });
            this.httpRequestErrors = new client.Counter({
                name: 'http_request_errors_total',
                help: 'Total de erros HTTP',
                labelNames: ['method', 'route', 'error_type'],
                registers
            });
            this.cacheHits = new client.Counter({
                name: 'cache_hits_total',
                help: 'Total de hits no cache',
                registers
            });
            this.cacheMisses = new client.Counter({
                name: 'cache_misses_total',
                help: 'Total de misses no cache',
                registers
            });
            this.cacheSize = new client.Gauge({
                name: 'cache_size',
                help: 'Tamanho atual do cache',
                registers
            });
            this.queuePending = new client.Gauge({
                name: 'queue_pending_tasks',
                help: 'Tarefas pendentes na fila',
                labelNames: ['queue_name'],
                registers
            });
            this.queueActive = new client.Gauge({
                name: 'queue_active_tasks',
                help: 'Tarefas ativas na fila',
                labelNames: ['queue_name'],
                registers
            });
            this.queueCompleted = new client.Counter({
                name: 'queue_completed_tasks_total',
                help: 'Total de tarefas completadas',
                labelNames: ['queue_name'],
                registers
            });
            this.streamsReturned = new client.Counter({
                name: 'streams_returned_total',
                help: 'Total de streams retornados',
                labelNames: ['type', 'quality'],
                registers
            });
            this.streamsByQuality = new client.Counter({
                name: 'streams_by_quality_total',
                help: 'Streams por qualidade',
                labelNames: ['quality'],
                registers
            });
            this.streamsByType = new client.Counter({
                name: 'streams_by_type_total',
                help: 'Streams por tipo',
                labelNames: ['type'],
                registers
            });
            this.clientsByBrowser = new client.Counter({
                name: 'clients_by_browser_total',
                help: 'Clientes por navegador',
                labelNames: ['browser'],
                registers
            });
            this.clientsByOS = new client.Counter({
                name: 'clients_by_os_total',
                help: 'Clientes por sistema operacional',
                labelNames: ['os'],
                registers
            });
            this.clientsByDevice = new client.Counter({
                name: 'clients_by_device_total',
                help: 'Clientes por dispositivo',
                labelNames: ['device'],
                registers
            });
            this.isInitialized = true;
            this.logger.debug('MetricsService ready');
        }
        catch (error) {
            this.logger.error('Erro ao inicializar métricas', {
                error: error instanceof Error ? error.message : 'Erro desconhecido'
            });
        }
    }
    getRouteLabel(req) {
        const routePath = req.route?.path;
        if (routePath === undefined || routePath === null) {
            return 'unmatched';
        }
        const base = req.baseUrl || '';
        const label = base + String(routePath);
        return label.substring(0, 100);
    }
    httpMetricsMiddleware() {
        return (req, res, next) => {
            const startTime = Date.now();
            const clientInfo = req._clientInfo || req.clientInfo;
            if (clientInfo) {
                this.clientsByBrowser.inc({ browser: String(clientInfo.browser || 'unknown').substring(0, 40) });
                this.clientsByOS.inc({ os: String(clientInfo.os || 'unknown').substring(0, 40) });
                this.clientsByDevice.inc({ device: String(clientInfo.deviceType || 'unknown').substring(0, 40) });
            }
            res.on('finish', () => {
                const route = this.getRouteLabel(req);
                const duration = (Date.now() - startTime) / 1000;
                const statusCode = res.statusCode.toString();
                this.httpRequestDuration.observe({ method: req.method, route, status_code: statusCode }, duration);
                this.httpRequestTotal.inc({ method: req.method, route, status_code: statusCode });
                if (statusCode.startsWith('4') || statusCode.startsWith('5')) {
                    this.httpRequestErrors.inc({
                        method: req.method,
                        route,
                        error_type: statusCode.startsWith('4') ? 'client_error' : 'server_error'
                    });
                }
            });
            next();
        };
    }
    recordCacheHit() {
        this.cacheHits.inc();
    }
    recordCacheMiss() {
        this.cacheMisses.inc();
    }
    setCacheSize(size) {
        this.cacheSize.set(size);
    }
    updateQueueMetrics(queueName, pending, active) {
        this.queuePending.set({ queue_name: queueName }, pending);
        this.queueActive.set({ queue_name: queueName }, active);
    }
    recordQueueCompletion(queueName) {
        this.queueCompleted.inc({ queue_name: queueName });
    }
    recordStreamReturned(type, quality, count = 1) {
        this.streamsReturned.inc({ type, quality }, count);
        this.streamsByQuality.inc({ quality }, count);
        this.streamsByType.inc({ type }, count);
    }
    metricsRoute() {
        return async (req, res) => {
            const token = process.env.METRICS_TOKEN;
            if (token) {
                const auth = req.get('authorization') || '';
                if (auth !== `Bearer ${token}`) {
                    res.status(401).json({ error: 'Não autorizado' });
                    return;
                }
            }
            try {
                res.set('Content-Type', this.register.contentType);
                const metrics = await this.register.metrics();
                res.end(metrics);
            }
            catch (error) {
                this.logger.error('Erro ao coletar métricas', {
                    error: error instanceof Error ? error.message : 'Erro desconhecido'
                });
                res.status(500).json({ error: 'Erro ao coletar métricas' });
            }
        };
    }
    getMetricsSnapshot() {
        return {
            http: {
                requestDuration: 'Disponível em /metrics',
                requestTotal: 'Disponível em /metrics',
                requestErrors: 'Disponível em /metrics'
            },
            cache: {
                hits: this.cacheHits ? 'Disponível em /metrics' : 'Não inicializado',
                misses: this.cacheMisses ? 'Disponível em /metrics' : 'Não inicializado',
                size: this.cacheSize ? 'Disponível em /metrics' : 'Não inicializado'
            },
            streams: {
                returned: this.streamsReturned ? 'Disponível em /metrics' : 'Não inicializado',
                byQuality: this.streamsByQuality ? 'Disponível em /metrics' : 'Não inicializado',
                byType: this.streamsByType ? 'Disponível em /metrics' : 'Não inicializado'
            }
        };
    }
    isReady() {
        return this.isInitialized;
    }
}
export const metricsService = new MetricsService();
