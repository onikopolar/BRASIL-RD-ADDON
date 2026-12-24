import axios from 'axios';
import { analisarMagnet } from '../magnet/magnetHelper.js';
import { TorboxService } from '../debrid/RealDebridService.js';
import { RdTorrentCacheService } from '../debrid/RdTorrentCacheService.js';
import { CacheService } from '../debrid/CacheService.js';
import { StaticResponseService, StaticResponse } from '../stream/StaticResponseService.js';
import { Logger } from '../utils/logger.js';
import { getStatusMessage } from './statusHelpers.js';
import { StreamHandler } from '../stream/StreamHandler.js';
import { Torrent, ImdbTitleCache } from '../database/models.js';

function sendStatusVideo(res: any, resolveLogger: Logger, requestId: string, videoUrl: string) {
    const filename = videoUrl.split('/').pop() || 'downloading_v2.mp4';
    resolveLogger.info('🎬 ENVIANDO vídeo de status DIRETO (redirect)', { requestId, filename });
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
    res.redirect(302, `/static/videos/${filename}`);
}

// Colapsa a cadeia de 2 redirects do Torbox (api.torbox.app 307 → cdn) num
// único 302 pro CDN. Evita que o player perca o header Range no meio da
// cadeia (Range perdido → CDN devolve 200 em vez de 206 → player não lê o
// header de duração do AVI → "00:00").
async function resolveTorboxRedirect(streamLink: string, log: Logger): Promise<string> {
    try {
        const headRes = await axios.head(streamLink, {
            maxRedirects: 0,
            validateStatus: () => true,
            timeout: 5000,
        });
        if (headRes.status >= 300 && headRes.status < 400 && headRes.headers.location) {
            log.debug('Redirect Torbox resolvido server-side', {
                apiStatus: headRes.status,
                cdnHost: new URL(headRes.headers.location).host,
            });
            return headRes.headers.location;
        }
    } catch (e) {
        log.warn('Falha ao pré-resolver redirect Torbox, usando URL original', {
            error: (e as Error).message,
        });
    }
    return streamLink;
}

const logger = new Logger('ResolveRoutes');
const cacheService = new CacheService();
const rdTorrentCacheService = new RdTorrentCacheService();
const torboxService = TorboxService.getInstance();
const CACHE_TTL = 24 * 60 * 60 * 1000;
// URL assinada do CDN expira bem antes de 24h. 10min é suficiente pra
// reaproveitar em rajadas de Range sem arriscar 403 do CDN.
const CDN_URL_TTL_MS = 10 * 60 * 1000;
const resolveLogger = new Logger('🔄RESOLVE');

const emVoo = new Map<string, Promise<any>>();

const titlesCache = new Map<string, string[]>();
const episodeTitlesCache = new Map<string, Array<{ episodeNumber: number; namePt?: string; nameEn?: string }> | null>();
const seasonEpisodeCountsCache = new Map<string, Record<number, number> | null>();

const pendingTorrentCache = new Map<string, { timestamp: number; status: string; torrentId?: string }>();
const PENDING_TTL_MS = 5 * 60 * 1000;

const DB_TITLE_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

function createStreamFromStaticResponse(
    staticResponseService: StaticResponseService,
    staticResponse: StaticResponse,
    requestId: string,
    season?: number,
    episode?: number
): any {
    const informativeStream = staticResponseService.createInformativeStream(staticResponse, requestId);
    let titleSuffix = '';
    if (season !== undefined && episode !== undefined) {
        titleSuffix = ` S${season.toString().padStart(2, '0')}E${episode.toString().padStart(2, '0')}`;
    }
    return {
        title: `${informativeStream.title}${titleSuffix}`,
        name: `${informativeStream.name}${titleSuffix}`,
        description: informativeStream.description,
        url: informativeStream.url,
        behaviorHints: { notWebReady: false, bingeGroup: `br-info-${staticResponse}` },
        status: 'pending',
        infoHash: undefined,
        magnet: undefined,
        sources: []
    };
}

function createStatusStreamForTorboxResult(
    baseUrl: string,
    tbResult: { success: boolean; status: string; message?: string; streamLink?: string },
    requestId: string,
    season?: number,
    episode?: number
): any {
    const staticResponseService = new StaticResponseService(baseUrl);
    let staticResponse = StaticResponse.FAILED_UNEXPECTED;
    let extraInfo = '';

    if (tbResult.success) {
        const readyStatuses = ['ready', 'completed', 'cached', 'uploading', 'seeding'];
        if (readyStatuses.some(s => (tbResult.status || '').toLowerCase().includes(s)) && tbResult.streamLink) {
            return null;
        }

        const progressStatuses = ['downloading', 'stalled', 'metadl', 'queued', 'checkingresumedata', 'paused', 'checking'];
        const statusLower = tbResult.status?.toLowerCase() || '';
        if (progressStatuses.some(s => statusLower.includes(s))) {
            staticResponse = StaticResponse.DOWNLOADING;
        } else if (['error', 'dead', 'missingfiles'].some(s => statusLower.includes(s))) {
            staticResponse = StaticResponse.FAILED_DOWNLOAD;
        } else {
            staticResponse = StaticResponse.FAILED_UNEXPECTED;
            extraInfo = `\nStatus desconhecido: ${tbResult.status}`;
        }
    } else {
        const errorMessage = tbResult.message || 'Falha no Torbox';
        if (errorMessage.includes('infringing')) {
            staticResponse = StaticResponse.FAILED_INFRINGEMENT;
            extraInfo = '\nConteúdo bloqueado (direitos autorais)';
        } else if (errorMessage.includes('hoster_unavailable')) {
            staticResponse = StaticResponse.FAILED_DOWNLOAD;
            extraInfo = '\nServidor RD indisponível';
        } else {
            logger.error('Erro na resolução', { error: errorMessage });
            extraInfo = `\nErro: ${errorMessage}`;
        }
    }

    const stream = createStreamFromStaticResponse(staticResponseService, staticResponse, requestId, season, episode);
    stream.description += extraInfo;
    return stream;
}

async function gravarSeeders(infoHash: string, seeds: number | undefined): Promise<void> {
    if (seeds === undefined || seeds === null) return;
    try {
        await Torrent.update({ seeders: seeds }, { where: { infoHash: infoHash.toLowerCase() } });
        resolveLogger.debug('SEEDERS_GRAVADOS', { infoHash: infoHash.substring(0, 16), seeds });
    } catch {
        // silencioso
    }
}

async function getEnrichedTitlesForHash(
    infoHash: string,
    externalImdbId?: string,
    externalSeason?: number
): Promise<{
    titles: string[] | undefined;
    episodeTitles?: Array<{ episodeNumber: number; namePt?: string; nameEn?: string }> | null;
    seasonEpisodeCounts?: Record<number, number> | null;
}> {
    const cached = titlesCache.get(infoHash);
    if (cached !== undefined) {
        const cachedEpisodes = episodeTitlesCache.get(infoHash);
        const cachedCounts = seasonEpisodeCountsCache.get(infoHash) ?? null;
        resolveLogger.info('💾 TÍTULOS DO CACHE LOCAL (memória)', {
            infoHash,
            titles: cached.join(', '),
            episodeTitles: cachedEpisodes?.length || 0,
            seasonEpisodeCounts: cachedCounts ? `${Object.keys(cachedCounts).length} seasons` : 'AUSENTE',
        });
        return {
            titles: cached.length > 0 ? cached : undefined,
            episodeTitles: cachedEpisodes,
            seasonEpisodeCounts: cachedCounts,
        };
    }

    try {
        let imdbId: string | undefined = externalImdbId;
        let season: number | undefined = externalSeason;

        if (!imdbId) {
            const torrent = await Torrent.findOne({
                where: { infoHash: infoHash.toLowerCase() },
                attributes: ['imdbId', 'imdbSeason'],
                raw: true
            });
            if (torrent?.imdbId) {
                imdbId = torrent.imdbId;
                season = torrent.imdbSeason ?? undefined;
                resolveLogger.info(' imdbId obtido do banco Torrent', { infoHash, imdbId, season });
            } else {
                titlesCache.set(infoHash, []);
                episodeTitlesCache.set(infoHash, null);
                seasonEpisodeCountsCache.set(infoHash, null);
                return { titles: undefined, episodeTitles: undefined, seasonEpisodeCounts: null };
            }
        } else {
            resolveLogger.info('🎯 imdbId recebido da URL de resolução', { infoHash, imdbId, season });
        }

        const seasonKey = season ?? 0;

        const cachedTitle = await ImdbTitleCache.findOne({
            where: { imdbId, season: seasonKey },
            attributes: ['titlesPt', 'titlesEn', 'year', 'episodeTitles', 'seasonEpisodeCounts', 'updatedAt'],
            raw: true
        });

        if (cachedTitle) {
            const ageMs = Date.now() - new Date(cachedTitle.updatedAt).getTime();
            const needsEpisodeTitles = season !== undefined;
            const hasEpisodeTitles = cachedTitle.episodeTitles ? true : false;
            if (ageMs < DB_TITLE_CACHE_TTL_MS && (!needsEpisodeTitles || hasEpisodeTitles)) {
                const titlesPtArr = Array.isArray(cachedTitle.titlesPt) ? cachedTitle.titlesPt : [];
                const titlesEnArr = Array.isArray(cachedTitle.titlesEn) ? cachedTitle.titlesEn : [];
                const year = cachedTitle.year;
                const allTitles = [...titlesPtArr, ...titlesEnArr];
                const enriched = year ? allTitles.map(t => `${t} ${year}`) : allTitles;
                titlesCache.set(infoHash, enriched);
                const episodeTitlesCached = cachedTitle.episodeTitles;
                const seasonCountsCached = cachedTitle.seasonEpisodeCounts || null;
                episodeTitlesCache.set(infoHash, episodeTitlesCached);
                seasonEpisodeCountsCache.set(infoHash, seasonCountsCached);
                resolveLogger.info('TÍTULOS DO BANCO (cache DB)', {
                    infoHash,
                    imdbId,
                    season: seasonKey,
                    titles: enriched.join(', '),
                    age: `${Math.round(ageMs / 3600000)}h`,
                    seasonEpisodeCounts: seasonCountsCached ? `${Object.keys(seasonCountsCached).length} seasons` : 'AUSENTE',
                });
                return {
                    titles: enriched.length > 0 ? enriched : undefined,
                    episodeTitles: episodeTitlesCached,
                    seasonEpisodeCounts: seasonCountsCached,
                };
            }
            resolveLogger.info('⏳ Cache DB expirado, atualizando da API...', { imdbId, season: seasonKey });
        }

        const fallback = {
            titlesPt: [] as string[],
            titlesEn: [] as string[],
            year: null as number | null,
            seasonEpisodeCounts: null as Record<number, number> | null,
        };

        if (cachedTitle) {
            fallback.titlesPt = Array.isArray(cachedTitle.titlesPt) ? cachedTitle.titlesPt : [];
            fallback.titlesEn = Array.isArray(cachedTitle.titlesEn) ? cachedTitle.titlesEn : [];
            fallback.year = cachedTitle.year ?? null;
            fallback.seasonEpisodeCounts = cachedTitle.seasonEpisodeCounts ?? null;
        }

        const needsCrossSeason =
            (fallback.titlesPt.length === 0 && fallback.titlesEn.length === 0) ||
            !fallback.seasonEpisodeCounts;
        if (needsCrossSeason) {
            try {
                const otherRow = await ImdbTitleCache.findOne({
                    where: { imdbId },
                    attributes: ['titlesPt', 'titlesEn', 'year', 'seasonEpisodeCounts', 'updatedAt'],
                    order: [['updatedAt', 'DESC']],
                    raw: true,
                });
                if (otherRow) {
                    if (fallback.titlesPt.length === 0 && fallback.titlesEn.length === 0) {
                        fallback.titlesPt = Array.isArray(otherRow.titlesPt) ? otherRow.titlesPt : [];
                        fallback.titlesEn = Array.isArray(otherRow.titlesEn) ? otherRow.titlesEn : [];
                    }
                    if (fallback.year === null) fallback.year = otherRow.year ?? null;
                    if (!fallback.seasonEpisodeCounts) {
                        fallback.seasonEpisodeCounts = otherRow.seasonEpisodeCounts ?? null;
                    }
                    resolveLogger.info('Fallback cross-season do DB', {
                        imdbId,
                        seasonTarget: seasonKey,
                        hasCounts: !!otherRow.seasonEpisodeCounts,
                        countsKeys: otherRow.seasonEpisodeCounts
                            ? Object.keys(otherRow.seasonEpisodeCounts)
                            : [],
                    });
                }
            } catch {
                // fallback opcional — silencioso
            }
        }

        let tmdbData: any = null;
        try {
            const streamHandler = StreamHandler.getInstance();
            tmdbData = await streamHandler.catalog.getTmdbSearchData(imdbId, season);
        } catch (apiErr) {
            resolveLogger.warn('⚠️ API TMDB falhou — usando fallback DB', {
                error: (apiErr as Error).message,
            });
        }

        const apiTitles = tmdbData?.imdbTitles?.allTitles || [];
        const apiYear = tmdbData?.imdbTitles?.year;
        const apiEpisodeTitles = tmdbData?.imdbTitles?.episodeTitles || null;
        const apiSeasonEpisodeCounts = tmdbData?.imdbTitles?.seasonEpisodeCounts || null;

        resolveLogger.debug('🔎 EPISODE_TITLES_FLOW', {
            imdbId,
            season,
            episodeTitles: apiEpisodeTitles,
            hasEpisodes: !!apiEpisodeTitles,
            seasonEpisodeCounts: apiSeasonEpisodeCounts
                ? `${Object.keys(apiSeasonEpisodeCounts).length} seasons`
                : 'AUSENTE',
        });

        let finalTitlesPt: string[];
        let finalTitlesEn: string[];
        let finalYear: number | null;
        let finalEpisodeTitles: Array<{ episodeNumber: number; namePt?: string; nameEn?: string }> | null;
        let finalSeasonEpisodeCounts: Record<number, number> | null;

        if (apiTitles.length > 0) {
            finalTitlesPt = apiTitles;
            finalTitlesEn = apiTitles;
            finalYear = apiYear ?? null;
            finalEpisodeTitles = apiEpisodeTitles;
            finalSeasonEpisodeCounts = apiSeasonEpisodeCounts ?? fallback.seasonEpisodeCounts;
        } else {
            finalTitlesPt = fallback.titlesPt;
            finalTitlesEn = fallback.titlesEn;
            finalYear = fallback.year;
            finalEpisodeTitles = apiEpisodeTitles ?? (cachedTitle?.episodeTitles ?? null);
            finalSeasonEpisodeCounts = fallback.seasonEpisodeCounts;
        }

        const finalTitles = [...finalTitlesPt, ...finalTitlesEn];

        if (finalTitles.length === 0) {
            titlesCache.set(infoHash, []);
            episodeTitlesCache.set(infoHash, null);
            seasonEpisodeCountsCache.set(infoHash, finalSeasonEpisodeCounts);
            resolveLogger.warn('⚠️ Sem títulos nem fallback — DB preservado', {
                imdbId,
                season: seasonKey,
            });
            return {
                titles: undefined,
                episodeTitles: finalEpisodeTitles,
                seasonEpisodeCounts: finalSeasonEpisodeCounts,
            };
        }

        const enriched = finalYear ? finalTitles.map(t => `${t} ${finalYear}`) : finalTitles;
        titlesCache.set(infoHash, enriched);
        episodeTitlesCache.set(infoHash, finalEpisodeTitles);
        seasonEpisodeCountsCache.set(infoHash, finalSeasonEpisodeCounts);

        await ImdbTitleCache.upsert({
            imdbId,
            season: seasonKey,
            titlesPt: finalTitlesPt,
            titlesEn: finalTitlesEn,
            year: finalYear ?? null,
            episodeTitles: finalEpisodeTitles,
            seasonEpisodeCounts: finalSeasonEpisodeCounts,
            updatedAt: new Date()
        } as any);

        resolveLogger.info('🌐 TÍTULOS DA API (TMDB) salvos no banco', {
            infoHash,
            imdbId,
            season: seasonKey,
            titles: enriched.join(', '),
            source: apiTitles.length > 0 ? 'API' : 'DB-fallback',
        });
        return {
            titles: enriched,
            episodeTitles: finalEpisodeTitles,
            seasonEpisodeCounts: finalSeasonEpisodeCounts,
        };
    } catch (error) {
        resolveLogger.error('❌ Erro ao obter títulos enriquecidos', {
            infoHash,
            error: error instanceof Error ? error.message : 'Erro desconhecido'
        });
        titlesCache.set(infoHash, []);
        seasonEpisodeCountsCache.set(infoHash, null);
        return { titles: undefined, episodeTitles: undefined, seasonEpisodeCounts: null };
    }
}

async function processMagnetWithTorbox(
    magnet: string, apiKey: string, infoHash: string,
    season?: number, episode?: number, type: string = 'movie', quality?: string,
    titles?: string[],
    episodeTitles?: Array<{ episodeNumber: number; namePt?: string; nameEn?: string }> | null,
    seasonEpisodeCounts?: Record<number, number> | null
): Promise<{ success: boolean; streamLink?: string; status: string; message?: string; torrentId?: string }> {
    try {
        const hashKey = infoHash.toLowerCase();

        const pending = pendingTorrentCache.get(hashKey);
        if (pending && Date.now() - pending.timestamp < PENDING_TTL_MS) {
            resolveLogger.info('⏳ Torrent em processamento recente (cache local)', {
                infoHash: hashKey,
                status: pending.status,
                torrentId: pending.torrentId,
            });
            return {
                success: true,
                status: pending.status,
                torrentId: pending.torrentId,
                message: 'Torrent está em processamento',
            };
        }

        if (titles && titles.length > 0) {
            torboxService.setTitlesForHash(infoHash, titles);
        }

        const resultado = await torboxService.processTorrent(magnet, apiKey);

        if (!resultado.added) {
            return { success: false, status: 'error', message: 'Falha ao processar magnet' };
        }

        const torrentId = resultado.torrentId;
        if (!torrentId) {
            return { success: false, status: 'error', message: 'Falha ao processar magnet' };
        }

        const status = resultado.status;
        const ready = resultado.ready;

        if (!ready) {
            pendingTorrentCache.set(hashKey, {
                timestamp: Date.now(),
                status,
                torrentId,
            });

            return {
                success: true,
                status,
                torrentId,
                message: 'Torrent na fila do Torbox, aguardando processamento',
            };
        }

        const info = resultado.info ?? await torboxService.getTorrentInfo(torrentId, apiKey);

        void gravarSeeders(infoHash, info.seeds);

        let streamLink: string | undefined;

        if (titles && titles.length > 0) {
            const link = await torboxService.getStreamLinkForTorrent(
                torrentId, apiKey, season, episode, quality, info, titles, episodeTitles, seasonEpisodeCounts
            );
            streamLink = link || undefined;
        } else {
            const linkResult = await rdTorrentCacheService.getStreamLink(
                torrentId, apiKey, season, episode, torboxService, quality, info
            );
            streamLink = linkResult.streamLink || undefined;
        }

        return {
            success: true,
            status,
            streamLink,
            torrentId,
            message: getStatusMessage(status, Math.round(info.progress * 100)),
        };
    } catch (error) {
        const errorMessage = error instanceof Error ? error.message : 'Erro desconhecido';

        if (/already queued|already exists|already added/i.test(errorMessage)) {
            pendingTorrentCache.set(infoHash.toLowerCase(), {
                timestamp: Date.now(),
                status: 'downloading',
            });
            return { success: true, status: 'downloading', message: 'Torrent já está na fila do Torbox' };
        }

        return { success: false, status: 'error', message: errorMessage };
    }
}

export const setupResolveRoutes = (app: any) => {
    app.get('/resolve/torbox/:apiKey/:infoHash/:seasonEpisode/:fileIndex/:filename', async (req: any, res: any) => {
        const apiKey = req.params.apiKey;
        const infoHash = req.params.infoHash;
        const fileIndex = parseInt(req.params.fileIndex) || 0;
        const filename = decodeURIComponent(req.params.filename);
        let season: number | undefined;
        let episode: number | undefined;

        const seasonEpisodeParam = req.params.seasonEpisode as string;
        if (seasonEpisodeParam && seasonEpisodeParam !== 'null' && seasonEpisodeParam !== 'movie') {
            const match = seasonEpisodeParam.match(/^s(\d+)e(\d+)$/i);
            if (match) {
                season = parseInt(match[1]);
                episode = parseInt(match[2]);
            }
        }

        if (season === undefined) {
            season = req.query.season ? parseInt(req.query.season as string) : undefined;
        }
        if (episode === undefined) {
            episode = req.query.episode ? parseInt(req.query.episode as string) : undefined;
        }
        const quality = req.query.quality as string | undefined;
        const type = req.query.type as string || (season !== undefined ? 'series' : 'movie');
        const imdbId = req.query.imdbId as string | undefined;
        const magnetFromUrl = typeof req.query.magnet === 'string' ? req.query.magnet : undefined;

        const protocol = req.get('x-forwarded-proto') || 'https';
        const host = req.get('host') || 'localhost:7000';
        const baseUrl = `${protocol}://${host}`;

        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
        res.setHeader('Pragma', 'no-cache');
        res.setHeader('Expires', '0');

        const cacheKey = `resolve:torrentio:${apiKey.substring(0, 8)}:${infoHash}:${fileIndex}:${season || 'all'}:${episode || 'all'}:${type}`;
        const cachedDirectLink = cacheService.get<string>(cacheKey);
        if (cachedDirectLink) {
            res.setHeader('Access-Control-Allow-Origin', '*');
            return res.redirect(302, cachedDirectLink);
        }

        const dedupKey = `${apiKey.substring(0, 8)}:${infoHash}:${season || 'all'}:${episode || 'all'}`;
        let promiseEmVoo = emVoo.get(dedupKey);
        if (!promiseEmVoo) {
            promiseEmVoo = (async () => {
                try {
                    resolveLogger.info('🔄 RESOLVE CACHE MISS - Processando magnet no Torbox', {
                        requestId: req._ultraDebugId,
                        infoHash,
                    });

                    if (!apiKey || apiKey.length < 10 || !infoHash || infoHash.length < 40) {
                        throw new Error('Parâmetros inválidos');
                    }

                    const magnetLink = magnetFromUrl || `magnet:?xt=urn:btih:${infoHash.toLowerCase()}`;

                    const enrichedTitles = await getEnrichedTitlesForHash(infoHash, imdbId, season);
                    const titles = enrichedTitles.titles;
                    const episodeTitles = enrichedTitles.episodeTitles;
                    const seasonEpisodeCounts = enrichedTitles.seasonEpisodeCounts;
                    if (titles) {
                        resolveLogger.info('🔤 Títulos obtidos para seleção de arquivo', {
                            infoHash,
                            titles: titles.join(', '),
                            seasonEpisodeCounts: seasonEpisodeCounts ? `${Object.keys(seasonEpisodeCounts).length} seasons` : 'AUSENTE',
                        });
                    }

                    return await processMagnetWithTorbox(
                        magnetLink, apiKey, infoHash, season, episode, type, quality,
                        titles, episodeTitles, seasonEpisodeCounts
                    );
                } finally {
                    emVoo.delete(dedupKey);
                }
            })();
            emVoo.set(dedupKey, promiseEmVoo);
        } else {
            resolveLogger.info('🔄 RESOLVE DEDUP - Aguardando requisição em voo', {
                requestId: req._ultraDebugId,
                infoHash,
            });
        }

        let streamResponse: any = null;

        try {
            const tbResult = await promiseEmVoo;

            resolveLogger.info('📊 RESULTADO TORBOX', {
                requestId: req._ultraDebugId,
                success: tbResult.success,
                status: tbResult.status,
                hasStreamLink: !!tbResult.streamLink,
                message: tbResult.message?.substring(0, 150),
            });

            if (tbResult.success && tbResult.streamLink) {
                // Colapsa 307 do Torbox → CDN num único 302 direto pro CDN
                const finalUrl = await resolveTorboxRedirect(tbResult.streamLink, resolveLogger);
                cacheService.set(cacheKey, finalUrl, CDN_URL_TTL_MS);
                res.setHeader('Access-Control-Allow-Origin', '*');
                return res.redirect(302, finalUrl);
            }

            streamResponse = createStatusStreamForTorboxResult(baseUrl, tbResult, `resolve-${Date.now()}`, season, episode);
        } catch (error) {
            const staticResponseService = new StaticResponseService(baseUrl);
            const errorMessage = error instanceof Error ? error.message : 'Erro desconhecido';
            logger.error('Exceção inesperada', { error: errorMessage, infoHash });
            streamResponse = createStreamFromStaticResponse(staticResponseService, StaticResponse.FAILED_UNEXPECTED, `resolve-${Date.now()}`, season, episode);
            streamResponse.description += `\nErro: ${errorMessage}`;
        }

        if (!streamResponse) {
            const staticResponseService = new StaticResponseService(baseUrl);
            streamResponse = createStreamFromStaticResponse(staticResponseService, StaticResponse.FAILED_UNEXPECTED, `resolve-fallback-${Date.now()}`, season, episode);
        }

        return sendStatusVideo(res, resolveLogger, req._ultraDebugId, streamResponse.url);
    });

    app.get('/resolve/:magnet', async (req: any, res: any) => {
        const apiKey = req.query.apiKey as string;
        const season = req.query.season ? parseInt(req.query.season as string) : undefined;
        const episode = req.query.episode ? parseInt(req.query.episode as string) : undefined;
        const type = req.query.type as string || (season !== undefined ? 'series' : 'movie');
        const imdbId = req.query.imdbId as string | undefined;

        const protocol = req.get('x-forwarded-proto') || 'https';
        const host = req.get('host') || 'localhost:7000';
        const baseUrl = `${protocol}://${host}`;

        let streamResponse: any = null;

        try {
            const magnet = Buffer.from(req.params.magnet, 'base64').toString();
            if (!apiKey) throw new Error('API key obrigatória');

            const magnetHash = (await analisarMagnet(magnet))?.infoHash;
            if (!magnetHash) throw new Error('Magnet inválido');

            const enrichedTitles = await getEnrichedTitlesForHash(magnetHash, imdbId, season);
            const titles = enrichedTitles.titles;
            const episodeTitles = enrichedTitles.episodeTitles;
            const seasonEpisodeCounts = enrichedTitles.seasonEpisodeCounts;
            const tbResult = await processMagnetWithTorbox(
                magnet, apiKey, magnetHash, season, episode, type, undefined,
                titles, episodeTitles, seasonEpisodeCounts
            );

            if (tbResult.success && tbResult.streamLink) {
                const finalUrl = await resolveTorboxRedirect(tbResult.streamLink, logger);
                res.setHeader('Access-Control-Allow-Origin', '*');
                res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
                return res.redirect(302, finalUrl);
            }

            streamResponse = createStatusStreamForTorboxResult(baseUrl, tbResult, `resolve-${Date.now()}`, season, episode);
        } catch (error) {
            const staticResponseService = new StaticResponseService(baseUrl);
            const errorMessage = error instanceof Error ? error.message : 'Erro desconhecido';
            streamResponse = createStreamFromStaticResponse(staticResponseService, StaticResponse.FAILED_UNEXPECTED, `resolve-${Date.now()}`, season, episode);
            streamResponse.description += `\nErro: ${errorMessage}`;
        }

        if (!streamResponse) {
            const staticResponseService = new StaticResponseService(baseUrl);
            streamResponse = createStreamFromStaticResponse(staticResponseService, StaticResponse.FAILED_UNEXPECTED, `resolve-fallback-${Date.now()}`, season, episode);
        }

        return sendStatusVideo(res, logger, req._ultraDebugId, streamResponse.url);
    });

    app.get('/resolve/:magnet/status', async (req: any, res: any) => {
        try {
            const magnet = Buffer.from(req.params.magnet, 'base64').toString();
            const apiKey = req.query.apiKey as string;
            if (!apiKey) return res.status(400).json({ success: false, error: 'API key obrigatória' });

            const magnetHash = (await analisarMagnet(magnet))?.infoHash;
            if (!magnetHash) return res.status(400).json({ success: false, error: 'Magnet inválido' });

            const existing = await torboxService.findExistingTorrent(magnetHash, apiKey);
            if (!existing?.id) return res.json({ success: true, status: 'not_found', progress: 0, downloaded: false, message: 'Não encontrado' });

            const info = await torboxService.getTorrentInfo(String(existing.id), apiKey);
            const ready = info.download_state === 'completed' || info.download_state === 'cached';
            return res.json({ success: true, status: info.download_state, progress: Math.round(info.progress * 100), downloaded: ready, message: getStatusMessage(info.download_state, Math.round(info.progress * 100)), torrentId: existing.id });
        } catch (error) {
            res.status(500).json({ success: false, error: error instanceof Error ? error.message : 'Erro' });
        }
    });

    app.get('/resolve/cache/stats', async (req: any, res: any) => {
        res.json({ success: true, serviceVersion: '2.0.0', cacheStats: rdTorrentCacheService.getStats() });
    });
};