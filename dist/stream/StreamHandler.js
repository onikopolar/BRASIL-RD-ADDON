import { TorboxService } from '../debrid/RealDebridService.js';
import { CacheService } from '../debrid/CacheService.js';
import { Logger } from '../utils/logger.js';
import { Op } from 'sequelize';
import { Torrent } from '../database/models.js';
import { QualityDetector } from '../lib/qualityDetector.js';
import { CatalogProvider } from '../catalogo/catalogProvider.js';
import { StreamFormatter } from '../stream/streamFormatter.js';
import { StaticResponseService, StaticResponse } from './StaticResponseService.js';
import { StreamStatusException } from './StreamStatusException.js';
import { INDICADORES_INTERNACIONAL_TORRENTS } from '../titulos/TechnicalWords.js';
import { verificarQualidade } from '../lib/filtroQualidadeStream.js';
const LEGENDADO_REGEX = new RegExp('\\b(' + INDICADORES_INTERNACIONAL_TORRENTS
    .filter(w => /^leg/i.test(w))
    .join('|') + ')\\b', 'i');
export class StreamHandler {
    constructor(baseUrl) {
        this.seedsCheckedAt = new Map();
        this.SEEDS_TTL_SUCESSO = 60 * 60 * 1000;
        this.SEEDS_TTL_FALHA = 5 * 60 * 1000;
        this.SEEDS_BG_CONCURRENCY = 2;
        this.SEEDS_BG_TIMEOUT_SEC = 10;
        this.SEEDS_CACHE_MAX = 5000;
        this.stats = {
            totalRequests: 0,
            servedFromDatabase: 0,
            servedFromCatalog: 0,
            duplicatesRemoved: 0,
            servedInformativeStreams: 0
        };
        this.torboxService = TorboxService.getInstance(baseUrl);
        this.cacheService = new CacheService();
        this.logger = new Logger('StreamHandler');
        this.staticResponseService = new StaticResponseService(baseUrl);
        this.qualityDetector = QualityDetector.getInstance();
        this.streamFormatter = StreamFormatter.getInstance();
        this.catalogProvider = new CatalogProvider();
    }
    static getInstance(baseUrl) {
        if (!StreamHandler.instance) {
            StreamHandler.instance = new StreamHandler(baseUrl);
        }
        if (baseUrl && StreamHandler.instance.staticResponseService.getBaseUrl() !== baseUrl) {
            StreamHandler.instance.setStaticResponseBaseUrl(baseUrl);
        }
        return StreamHandler.instance;
    }
    get torbox() {
        return this.torboxService;
    }
    get catalog() {
        return this.catalogProvider;
    }
    setStaticResponseBaseUrl(baseUrl) {
        this.staticResponseService.setBaseUrl(baseUrl);
        this.torboxService.setStaticResponseBaseUrl(baseUrl);
    }
    async handleStreamRequest(request) {
        const requestId = request.id;
        this.stats.totalRequests++;
        if (!request.apiKey)
            return { streams: [] };
        try {
            const imdbId = this.extractImdbIdFromRequest(request);
            let tmdbTitles;
            let tmdbYear;
            if (imdbId) {
                try {
                    const tmdbData = await this.catalogProvider.getTmdbSearchData(imdbId);
                    if (tmdbData.imdbTitles?.allTitles?.length) {
                        tmdbTitles = tmdbData.imdbTitles.allTitles;
                    }
                    if (tmdbData.imdbTitles?.year) {
                        tmdbYear = tmdbData.imdbTitles.year;
                    }
                }
                catch {
                }
            }
            const dbResult = await this.getStreamsFromDatabase(request);
            if (dbResult.success && dbResult.StreamsAtuaisBanco > 0) {
                this.stats.servedFromDatabase++;
                const originalCount = dbResult.streams.length;
                const deduped = this.catalogProvider.removeDuplicatesByInfoHash(dbResult.streams);
                this.stats.duplicatesRemoved += originalCount - deduped.length;
                const sorted = this.streamFormatter.sortStreamsByQuality(deduped);
                this.registerTitlesForStreams(sorted, tmdbTitles, tmdbYear);
                return { streams: sorted };
            }
            const catalogResult = await this.getStreamsFromCatalog(request);
            if (catalogResult.success && catalogResult.streams.length > 0) {
                this.stats.servedFromCatalog++;
                const originalCount = catalogResult.streams.length;
                const deduped = this.catalogProvider.removeDuplicatesByInfoHash(catalogResult.streams);
                this.stats.duplicatesRemoved += originalCount - deduped.length;
                const sorted = this.streamFormatter.sortStreamsByQuality(deduped);
                this.registerTitlesForStreams(sorted, tmdbTitles, tmdbYear);
                return { streams: sorted };
            }
            this.logger.info('📭 Nada encontrado', {
                requestId,
                imdbId,
                type: request.type,
                dbStreams: dbResult.streams.length,
                catalogStreams: catalogResult.streams.length,
            });
            return { streams: [] };
        }
        catch (error) {
            this.logger.error('Falha no processamento', {
                requestId,
                error: error instanceof Error ? error.message : 'Erro desconhecido'
            });
            if (error instanceof StreamStatusException) {
                const informativeStream = this.createInformativeStreamFromException(error, requestId);
                this.stats.servedInformativeStreams++;
                return { streams: [informativeStream] };
            }
            const errorStream = this.staticResponseService.createInformativeStream(StaticResponse.FAILED_UNEXPECTED, requestId);
            return { streams: [this.convertToStreamFormat(errorStream)] };
        }
    }
    precisaChecarSeeds(hash, agora) {
        const entry = this.seedsCheckedAt.get(hash);
        if (!entry)
            return true;
        const ttl = entry.sucesso ? this.SEEDS_TTL_SUCESSO : this.SEEDS_TTL_FALHA;
        return (agora - entry.ts) > ttl;
    }
    evictSeedsCache() {
        if (this.seedsCheckedAt.size <= this.SEEDS_CACHE_MAX)
            return;
        const remover = this.seedsCheckedAt.size - this.SEEDS_CACHE_MAX;
        const iter = this.seedsCheckedAt.keys();
        for (let i = 0; i < remover; i++) {
            const next = iter.next();
            if (next.done)
                break;
            this.seedsCheckedAt.delete(next.value);
        }
    }
    fireAndForgetSeeders(torrents, apiKey) {
        const hashes = [...new Set(torrents
                .map(t => (t.infoHash || '').toLowerCase())
                .filter((h) => typeof h === 'string' && h.length >= 32))];
        const agora = Date.now();
        const paraChecar = hashes.filter(h => this.precisaChecarSeeds(h, agora));
        if (paraChecar.length === 0)
            return;
        void this.enrichSeedersEmBackground(paraChecar, apiKey).catch(() => { });
    }
    async enrichSeedersEmBackground(hashes, apiKey) {
        const start = Date.now();
        let atualizados = 0;
        let vazios = 0;
        let erros = 0;
        for (let i = 0; i < hashes.length; i += this.SEEDS_BG_CONCURRENCY) {
            const batch = hashes.slice(i, i + this.SEEDS_BG_CONCURRENCY);
            await Promise.all(batch.map(async (hash) => {
                try {
                    const seeds = await this.torboxService.getTorrentInfoByHash(hash, apiKey, this.SEEDS_BG_TIMEOUT_SEC);
                    if (seeds === null) {
                        erros++;
                    }
                    else if (seeds > 0) {
                        await Torrent.update({ seeders: seeds }, { where: { infoHash: hash } }).catch(() => { });
                        atualizados++;
                        this.seedsCheckedAt.set(hash, { ts: Date.now(), sucesso: true });
                    }
                    else {
                        vazios++;
                        this.seedsCheckedAt.set(hash, { ts: Date.now(), sucesso: false });
                    }
                }
                catch {
                    erros++;
                }
            }));
        }
        this.evictSeedsCache();
        this.logger.debug('SEEDERS_BG', {
            hashes: hashes.length,
            atualizados,
            vazios,
            erros,
            durationMs: Date.now() - start,
            cacheSize: this.seedsCheckedAt.size,
        });
    }
    registerTitlesForStreams(streams, titles, year) {
        if (!titles || titles.length === 0)
            return;
        const enrichedTitles = year
            ? titles.map(t => `${t} ${year}`)
            : titles;
        for (const stream of streams) {
            if (stream.infoHash) {
                try {
                    this.torboxService.setTitlesForHash(stream.infoHash, enrichedTitles);
                }
                catch {
                }
            }
        }
    }
    createInformativeStreamFromException(exception, requestId) {
        const informativeStream = this.staticResponseService.createInformativeStream(exception.staticResponse, requestId);
        return this.convertToStreamFormat(informativeStream);
    }
    convertToStreamFormat(informativeStream) {
        const infoHash = `info-${Date.now()}-${Math.random().toString(36).substring(7)}`;
        return {
            title: informativeStream.title || 'Brasil RD - Informacao',
            name: informativeStream.name || 'BrasilRD - Mensagem Informativa',
            description: informativeStream.description || 'Mensagem informativa do addon Brasil RD',
            url: informativeStream.url || 'data:text/plain,Brasil%20RD%20-%20Mensagem%20informativa',
            behaviorHints: { notWebReady: true, bingeGroup: 'br-info' },
            status: 'available',
            infoHash: infoHash,
            magnet: `brasilrd://info/${infoHash}`,
            sources: [`brasilrd://info/${infoHash}`]
        };
    }
    async getStreamsFromDatabase(request) {
        const startTime = Date.now();
        try {
            const imdbId = this.extractImdbIdFromRequest(request);
            if (!imdbId)
                return {
                    StreamsAtuaisBanco: 0,
                    success: false,
                    streams: [],
                    source: 'database',
                    processingTime: Date.now() - startTime
                };
            const where = {
                [Op.or]: [
                    { imdbId },
                    {
                        imdbIds: {
                            [Op.contains]: imdbId
                        }
                    },
                ],
            };
            if (request.type === 'series') {
                const seasonMatch = request.id.match(/tt\d+:(\d+):(\d+)/);
                if (seasonMatch) {
                    const season = parseInt(seasonMatch[1]);
                    const episode = parseInt(seasonMatch[2]);
                    where[Op.and] = [
                        {
                            [Op.or]: [
                                { imdbSeason: null },
                                {
                                    [Op.and]: [
                                        { imdbSeason: { [Op.lte]: season } },
                                        { imdbSeasonEnd: { [Op.gte]: season } },
                                    ],
                                },
                            ],
                        },
                        {
                            [Op.or]: [
                                { imdbEpisodeStart: null },
                                { imdbEpisodeEnd: null },
                                {
                                    imdbEpisodeStart: { [Op.lte]: episode },
                                    imdbEpisodeEnd: { [Op.gte]: episode },
                                },
                            ],
                        },
                    ];
                }
            }
            const totalNoBanco = await Torrent.count({ where });
            console.log('TotalNoBanco:', totalNoBanco);
            const filtrarQualidades = request.config?.quality;
            if (filtrarQualidades && filtrarQualidades.every(function (item) {
                const resultadoItem = verificarQualidade(item);
                return resultadoItem;
            })) {
                where.qualidade = [...filtrarQualidades, 'HD'];
            }
            const torrents = await Torrent.findAll({
                where,
                limit: request.type === 'movie' ? 20 : 30,
                order: [['seeders', 'DESC']],
                raw: true
            });
            if (request.apiKey && torrents.length > 0) {
                this.fireAndForgetSeeders(torrents, request.apiKey);
            }
            const streams = [];
            for (const t of torrents) {
                const idioma = (t.idioma || '').toLowerCase();
                if (idioma === 'legendado' || idioma === 'en' || idioma === 'es' || idioma === 'fr')
                    continue;
                const titleLower = (t.title || '').toLowerCase();
                if (LEGENDADO_REGEX.test(titleLower))
                    continue;
                const stream = await this.convertTorrentToStream(t, request);
                if (stream)
                    streams.push(stream);
            }
            return {
                success: true, streams,
                source: 'database',
                processingTime: Date.now() - startTime,
                StreamsAtuaisBanco: totalNoBanco
            };
        }
        catch (error) {
            this.logger.error('Erro na busca no banco', {
                error: error instanceof Error ? error.message : 'Erro desconhecido',
                tempo: Date.now() - startTime
            });
            return { success: false, streams: [], source: 'database', processingTime: Date.now() - startTime, StreamsAtuaisBanco: 0 };
        }
    }
    async convertTorrentToStream(torrent, request) {
        try {
            const quality = torrent.qualidade || this.qualityDetector.extractQualityFromFilename(torrent.title);
            let season;
            let episode;
            if (request.type === 'series') {
                const match = request.id.match(/tt\d+:(\d+):(\d+)/);
                if (match) {
                    season = parseInt(match[1]);
                    episode = parseInt(match[2]);
                }
            }
            const magnetCompleto = torrent.magnet || `magnet:?xt=urn:btih:${torrent.infoHash}`;
            const torrentWithMagnet = {
                ...torrent,
                magnet: magnetCompleto,
                magnet_link: magnetCompleto,
                quality,
                language: torrent.idioma || 'PT-BR',
            };
            const streams = await this.streamFormatter.createMultipleQualityStreams(torrentWithMagnet, request, null, request.type, season, episode, false, 0);
            return streams[0] || null;
        }
        catch (error) {
            this.logger.error('Erro ao converter torrent para stream', {
                error: error instanceof Error ? error.message : 'Erro desconhecido'
            });
            return null;
        }
    }
    async getStreamsFromCatalog(request) {
        const startTime = Date.now();
        try {
            const streams = await this.catalogProvider.getStreamsFromCatalog(request);
            return { success: true, streams, source: 'catalog', processingTime: Date.now() - startTime, StreamsAtuaisBanco: 0 };
        }
        catch (error) {
            return { success: false, streams: [], source: 'catalog', processingTime: Date.now() - startTime, StreamsAtuaisBanco: 0 };
        }
    }
    extractImdbIdFromRequest(request) {
        if (request.imdbId)
            return request.imdbId;
        const imdbMatch = request.id.match(/^(tt\d+)/);
        return imdbMatch ? imdbMatch[1] : null;
    }
    clearCache() {
        this.cacheService.clear();
        this.catalogProvider.clearTmdbCache();
        this.seedsCheckedAt.clear();
    }
    getStats() {
        return {
            totalRequests: this.stats.totalRequests,
            servedFromDatabase: this.stats.servedFromDatabase,
            servedFromCatalog: this.stats.servedFromCatalog,
            servedInformativeStreams: this.stats.servedInformativeStreams,
            duplicatesRemoved: this.stats.duplicatesRemoved,
            seedsCheckedHashes: this.seedsCheckedAt.size,
        };
    }
}
