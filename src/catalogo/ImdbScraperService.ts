import { Logger } from '../utils/logger.js';
import axios from 'axios';
import * as cheerio from 'cheerio';
import dns from 'dns';
import https from 'https';
import tls from 'tls';
import { getTmdbTitlesViaHtml } from './TmdbHtmlScraper.js';
import { ImdbTitleCache } from '../database/models.js';

const logger = new Logger('TMDBScraper');

dns.setServers(['8.8.8.8', '1.1.1.1']);
class DnsAgent extends https.Agent {
  createConnection(options: any, cb: any): any {
    const hostname = options.hostname || options.host || '';
    dns.resolve4(hostname, (err, addresses) => {
      if (err) return cb(err);
      const sock = tls.connect({ host: addresses[0], port: options.port || 443, servername: hostname, rejectUnauthorized: false }, () => cb(null, sock));
      sock.on('error', cb);
    });
    return undefined;
  }
}
const dnsAgent = new DnsAgent({ keepAlive: true });
const lookupImdb = (hostname: string, _opts: any, cb: any) => {
  dns.resolve4(hostname, (err, addresses) => {
    if (err) return cb(err);
    cb(null, addresses[0], 4);
  });
};

export interface ImdbTitles {
  originalTitle: string;
  portugueseTitle: string | null;
  portugueseTitleRaw: string | null;
  allTitles: string[];
  foundInPortuguese: boolean;
  year?: number;
  mediaType?: 'movie' | 'tv';
  portuguesePriority: boolean;
  episodeTitles?: Array<{ episodeNumber: number; namePt?: string; nameEn?: string }> | null;
  seasonEpisodeCounts?: Record<number, number> | null;
}

interface GlobalCacheEntry {
  data: ImdbTitles;
  timestamp: number;
  tmdbId?: number;
  mediaType?: 'movie' | 'tv';
}

export class ImdbScraperService {
  private readonly tmdbBaseUrl = 'https://api.themoviedb.org/3';
  private readonly tmdbApiKey: string;
  private readonly language = 'pt-BR';

  private static globalCache = new Map<string, GlobalCacheEntry>();

  private readonly cacheTTL = 5 * 60 * 1000;
  private static readonly CACHE_TTL_MS = 5 * 60 * 1000;
  private static readonly MAX_CACHE_SIZE = 1000;
  private static cleanupTimer: ReturnType<typeof setInterval> | null = null;
  private static readonly CACHE_CLEANUP_INTERVAL = 5 * 60 * 1000;

  private static readonly DB_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

  private static instance: ImdbScraperService;

  public static getInstance(): ImdbScraperService {
    if (!ImdbScraperService.instance) {
      ImdbScraperService.instance = new ImdbScraperService();
    }
    return ImdbScraperService.instance;
  }

  constructor() {
    this.tmdbApiKey = process.env.TMDB_API_KEY || '';
    logger.debug('🔑 TMDB_API_KEY carregada?', { exists: !!this.tmdbApiKey, length: this.tmdbApiKey.length, cwd: process.cwd() });

    if (!this.tmdbApiKey) {
      logger.warn('TMDB_API_KEY não configurada! Metadados em português não estarão disponíveis. Obtenha uma key gratuita em: https://www.themoviedb.org/settings/api');
    }

    ImdbScraperService.startCleanupTimer();
    logger.debug('TMDB Scraper ready');
  }

  private static startCleanupTimer(): void {
    if (ImdbScraperService.cleanupTimer) return;

    ImdbScraperService.cleanupTimer = setInterval(() => {
      const now = Date.now();

      for (const [key, entry] of ImdbScraperService.globalCache.entries()) {
        if (now - entry.timestamp > ImdbScraperService.CACHE_TTL_MS) {
          ImdbScraperService.globalCache.delete(key);
        }
      }

      if (ImdbScraperService.globalCache.size === 0) return;

      logger.debug(`🧹 TMDB cache cleanup: ${ImdbScraperService.globalCache.size} entradas restantes`);
    }, ImdbScraperService.CACHE_CLEANUP_INTERVAL);

    if (ImdbScraperService.cleanupTimer.unref) {
      ImdbScraperService.cleanupTimer.unref();
    }
  }

  private static getFromCache(key: string): GlobalCacheEntry | undefined {
    const cached = ImdbScraperService.globalCache.get(key);
    if (!cached) return undefined;

    if (Date.now() - cached.timestamp > ImdbScraperService.CACHE_TTL_MS) {
      ImdbScraperService.globalCache.delete(key);
      return undefined;
    }

    return cached;
  }

  private static setCache(key: string, entry: GlobalCacheEntry): void {
    if (ImdbScraperService.globalCache.size >= ImdbScraperService.MAX_CACHE_SIZE) {
      const firstKey = ImdbScraperService.globalCache.keys().next().value;
      if (firstKey) ImdbScraperService.globalCache.delete(firstKey);
    }

    ImdbScraperService.globalCache.set(key, entry);
  }

  private async getFromDbCache(imdbId: string, season: number): Promise<ImdbTitles | null> {
    try {
      const row: any = await ImdbTitleCache.findOne({
        where: { imdbId, season },
        attributes: ['titlesPt', 'titlesEn', 'year', 'episodeTitles', 'seasonEpisodeCounts', 'updatedAt'],
        raw: true,
      });

      if (!row) return null;

      const ageMs = Date.now() - new Date(row.updatedAt).getTime();
      if (ageMs > ImdbScraperService.DB_CACHE_TTL_MS) return null;

      if (season > 0 && !row.episodeTitles) return null;

      if (this.temMojibake(row.episodeTitles) || this.temMojibake(row.titlesPt) || this.temMojibake(row.titlesEn)) {
        logger.debug('DB_CACHE_MOJIBAKE_SKIP', { imdbId, season });
        return null;
      }

      if (this.ehEntradaLegacy(row.titlesPt, row.titlesEn)) {
        logger.debug('DB_CACHE_LEGACY_SKIP', { imdbId, season });
        return null;
      }

      return this.reconstruirImdbTitles(row);
    } catch (err) {
      logger.debug('DB_CACHE_READ_FAIL', { imdbId, season, error: err instanceof Error ? err.message : 'Erro' });
      return null;
    }
  }

  private ehEntradaLegacy(titlesPt: any, titlesEn: any): boolean {
    if (!Array.isArray(titlesPt) || !Array.isArray(titlesEn)) return false;
    if (titlesPt.length === 0 && titlesEn.length === 0) return false;
    if (titlesPt.length !== titlesEn.length) return false;
    return titlesPt.every((t: string, i: number) => t === titlesEn[i]);
  }

  private reconstruirImdbTitles(row: any): ImdbTitles {
    const pt: string[] = Array.isArray(row.titlesPt) ? row.titlesPt : [];
    const en: string[] = Array.isArray(row.titlesEn) ? row.titlesEn : [];

    const portugueseTitle = pt[0] || null;
    const originalTitle = en[0] || portugueseTitle || '';

    const allTitles: string[] = [];
    if (portugueseTitle) allTitles.push(portugueseTitle);
    if (originalTitle && originalTitle !== portugueseTitle) allTitles.push(originalTitle);
    for (const t of pt) if (t && !allTitles.includes(t)) allTitles.push(t);
    for (const t of en) if (t && !allTitles.includes(t)) allTitles.push(t);

    const hasPortuguese = !!portugueseTitle && portugueseTitle !== originalTitle;

    return {
      originalTitle,
      portugueseTitle: hasPortuguese ? portugueseTitle : null,
      portugueseTitleRaw: hasPortuguese ? portugueseTitle : null,
      allTitles,
      foundInPortuguese: hasPortuguese,
      year: row.year ?? undefined,
      mediaType: undefined,
      portuguesePriority: hasPortuguese,
      episodeTitles: row.episodeTitles || null,
      seasonEpisodeCounts: row.seasonEpisodeCounts || null,
    };
  }

  private temMojibake(value: any): boolean {
    if (!value) return false;
    const str = typeof value === 'string' ? value : JSON.stringify(value);
    return /Ã[^\s]/.test(str);
  }

  private corrigirMojibake(value: any): any {
    if (!value) return value;
    if (Array.isArray(value)) return value.map(v => this.corrigirMojibake(v));
    if (typeof value === 'object') {
      const out: any = {};
      for (const k of Object.keys(value)) out[k] = this.corrigirMojibake(value[k]);
      return out;
    }
    if (typeof value === 'string' && /Ã[^\s]/.test(value)) {
      try {
        return Buffer.from(value, 'latin1').toString('utf8');
      } catch {
        return value;
      }
    }
    return value;
  }

  private async saveToDbCache(imdbId: string, season: number, data: ImdbTitles): Promise<void> {
    if (!data.allTitles || data.allTitles.length === 0) return;

    try {
      const origClean = this.corrigirMojibake(data.originalTitle || '');
      const ptClean = data.portugueseTitle ? this.corrigirMojibake(data.portugueseTitle) : null;
      const allClean = (data.allTitles || []).map(t => this.corrigirMojibake(t));

      const titlesPt: string[] = ptClean ? [ptClean] : [];

      const titlesEnRaw = [origClean, ...allClean];
      const titlesEn: string[] = [];
      for (const t of titlesEnRaw) {
        if (!t) continue;
        if (t === ptClean) continue;
        if (titlesEn.includes(t)) continue;
        titlesEn.push(t);
      }

      const episodeTitlesLimpos = this.corrigirMojibake(data.episodeTitles ?? null);
      const seasonCountsLimpos = data.seasonEpisodeCounts ?? null;

      await ImdbTitleCache.upsert({
        imdbId,
        season,
        titlesPt,
        titlesEn,
        year: data.year ?? null,
        episodeTitles: episodeTitlesLimpos,
        seasonEpisodeCounts: seasonCountsLimpos,
        updatedAt: new Date(),
      } as any);
    } catch (err) {
      logger.debug('DB_CACHE_WRITE_FAIL', { imdbId, season, error: err instanceof Error ? err.message : 'Erro' });
    }
  }

  private async getTitlesViaCinemeta(imdbId: string, season?: number): Promise<ImdbTitles | null> {
    for (const tipo of ['series', 'movie'] as const) {
      try {
        const r = await axios.get(`https://v3-cinemeta.strem.io/meta/${tipo}/${imdbId}.json`, { timeout: 10000 });
        const meta = r.data?.meta;
        if (!meta?.name) continue;

        const nome = this.normalizeTitle(meta.name);
        if (!nome) continue;

        const ano = parseInt(String(meta.year || meta.releaseInfo || '').substring(0, 4), 10) || undefined;

        let seasonEpisodeCounts: Record<number, number> | null = null;
        let episodeTitles: Array<{ episodeNumber: number; namePt?: string; nameEn?: string }> = [];

        if (tipo === 'series' && Array.isArray(meta.videos)) {
          const counts: Record<number, number> = {};
          for (const v of meta.videos) {
            const s = Number(v.season);
            if (s > 0) counts[s] = (counts[s] || 0) + 1;
          }
          if (Object.keys(counts).length > 0) seasonEpisodeCounts = counts;

          if (season !== undefined && season > 0) {
            for (const v of meta.videos) {
              if (Number(v.season) !== season) continue;
              const episodeNumber = Number(v.episode ?? v.number);
              const nameEn = v.name || v.title;
              if (episodeNumber && nameEn) episodeTitles.push({ episodeNumber, nameEn });
            }
          }
        }

        logger.debug('Cinemeta títulos/contagens obtidos', { imdbId, tipo, temporadas: seasonEpisodeCounts ? Object.keys(seasonEpisodeCounts).length : 0 });

        return {
          originalTitle: nome,
          portugueseTitle: null,
          portugueseTitleRaw: null,
          allTitles: [nome],
          foundInPortuguese: false,
          portuguesePriority: false,
          year: ano,
          mediaType: tipo === 'series' ? 'tv' : 'movie',
          episodeTitles,
          seasonEpisodeCounts,
        };
      } catch {
        // tenta o próximo tipo
      }
    }
    return null;
  }

  async getTitlesFromImdbId(imdbId: string, season?: number): Promise<ImdbTitles> {
    try {
      const cacheKey = season ? `${imdbId}:s${season}` : imdbId;
      const cached = ImdbScraperService.getFromCache(cacheKey);
      if (cached) {
        return cached.data;
      }

      const seasonKey = season ?? 0;
      const fromDb = await this.getFromDbCache(imdbId, seasonKey);
      if (fromDb) {
        ImdbScraperService.setCache(cacheKey, { data: fromDb, timestamp: Date.now() });
        return fromDb;
      }

      const tmdbInfo = await this.findInTMDB(imdbId);

      if (!tmdbInfo) {
        logger.debug('TMDB API offline, usando fallback HTML', { imdbId });
        const htmlResult = await getTmdbTitlesViaHtml(imdbId);
        if (htmlResult) {
          if (!htmlResult.seasonEpisodeCounts || (season && season > 0 && !htmlResult.episodeTitles?.length)) {
            const cine = await this.getTitlesViaCinemeta(imdbId, season);
            if (cine && cine.mediaType === 'tv') {
              if (!htmlResult.seasonEpisodeCounts) htmlResult.seasonEpisodeCounts = cine.seasonEpisodeCounts;
              if (season && season > 0 && !htmlResult.episodeTitles?.length) htmlResult.episodeTitles = cine.episodeTitles;
            }
          }
          ImdbScraperService.setCache(cacheKey, { data: htmlResult, timestamp: Date.now() });
          await this.saveToDbCache(imdbId, seasonKey, htmlResult);
          return htmlResult;
        }

        const cineResult = await this.getTitlesViaCinemeta(imdbId, season);
        if (cineResult) {
          ImdbScraperService.setCache(cacheKey, { data: cineResult, timestamp: Date.now() });
          await this.saveToDbCache(imdbId, seasonKey, cineResult);
          return cineResult;
        }

        logger.debug('TMDB HTML fallback falhou, tentando IMDb HTML', { imdbId });
        const imdbResult = await this.scrapeImdbTitle(imdbId);
        ImdbScraperService.setCache(cacheKey, { data: imdbResult, timestamp: Date.now() });
        await this.saveToDbCache(imdbId, seasonKey, imdbResult);
        return imdbResult;
      }

      const { tmdbId: tmdbIdNum, mediaType } = tmdbInfo;

      const resolved = await this.resolveTitleFromTMDB(tmdbIdNum, mediaType, imdbId, season);

      let finalOriginal = resolved.originalTitle;
      if (finalOriginal && !/^[a-z0-9\s\-\.':,!]+$/i.test(finalOriginal)) {
        finalOriginal = await this.getEnglishTitle(tmdbIdNum, mediaType) || finalOriginal;
      }

      const normalizedOriginal = this.normalizeTitle(finalOriginal);
      const normalizedPortuguese = resolved.portugueseTitle ? this.normalizeTitle(resolved.portugueseTitle) : '';

      const hasPortuguese = !!normalizedPortuguese && normalizedPortuguese !== normalizedOriginal;
      const portuguesePriority = hasPortuguese;

      const allTitles: string[] = [];

      if (hasPortuguese) {
        allTitles.push(normalizedPortuguese);
        allTitles.push(normalizedOriginal);
      } else {
        allTitles.push(normalizedOriginal);
      }

      const englishTitle = await this.getEnglishTitleFromOmdb(imdbId);
      if (englishTitle) {
        const normalizedEn = this.normalizeTitle(englishTitle);
        if (normalizedEn && normalizedEn !== normalizedOriginal && normalizedEn !== normalizedPortuguese) {
          allTitles.push(normalizedEn);
        }
      }

      const uniqueTitles = Array.from(new Set(allTitles.filter(title => title.trim().length > 0)));

      const result: ImdbTitles = {
        originalTitle: normalizedOriginal,
        portugueseTitle: hasPortuguese ? normalizedPortuguese : null,
        portugueseTitleRaw: hasPortuguese ? resolved.portugueseTitle : null,
        allTitles: uniqueTitles,
        foundInPortuguese: hasPortuguese,
        year: resolved.year,
        mediaType,
        portuguesePriority,
        episodeTitles: mediaType === 'tv' && season !== undefined && season > 0
          ? await this.fetchEpisodeTitles(tmdbIdNum, season).catch(() => [])
          : [],
        seasonEpisodeCounts: mediaType === 'tv' ? (resolved.seasonEpisodeCounts ?? null) : null,
      };

      ImdbScraperService.setCache(cacheKey, {
        data: result,
        timestamp: Date.now(),
        tmdbId: tmdbIdNum,
        mediaType,
      });

      await this.saveToDbCache(imdbId, seasonKey, result);

      logger.debug('Títulos TMDB obtidos', {
        imdbId,
        tmdbId: tmdbIdNum,
        year: resolved.year,
        mediaType,
        season,
        portugues: hasPortuguese ? 'SIM' : 'NÃO',
        tituloOriginal: normalizedOriginal.substring(0, 50),
      });

      return result;
    } catch (error) {
      logger.error('TMDB erro geral', {
        imdbId,
        season,
        error: error instanceof Error ? error.message : 'Erro desconhecido',
      });

      const empty = this.createEmptyResult(imdbId);
      const cacheKey = season ? `${imdbId}:s${season}` : imdbId;
      ImdbScraperService.setCache(cacheKey, { data: empty, timestamp: Date.now() });
      return empty;
    }
  }

  private async resolveTitleFromTMDB(
    tmdbId: number,
    mediaType: 'movie' | 'tv',
    imdbId: string,
    season?: number
  ): Promise<{
    originalTitle: string;
    portugueseTitle: string | null;
    year?: number;
    seasonEpisodeCounts?: Record<number, number> | null;
  }> {
    if (mediaType === 'movie') {
      const details = await this.fetchDetailsFromTMDB(tmdbId, 'movie');
      if (details) {
        return {
          originalTitle: details.original_title || details.title || '',
          portugueseTitle: details.title || null,
          year: details.release_date ? parseInt(details.release_date.substring(0, 4)) : undefined,
        };
      }
    }

    if (mediaType === 'tv') {
      let year: number | undefined;
      if (season !== undefined && season > 0) {
        try {
          const seasonData = await this.fetchSeasonFromTMDB(tmdbId, season);
          if (seasonData?.air_date) {
            year = parseInt(seasonData.air_date.substring(0, 4));
          }
        } catch (seasonError) {
          logger.warn('TMDB erro temporada, usando dados da série', { imdbId, season, error: seasonError instanceof Error ? seasonError.message : 'Erro' });
        }
      }

      const seriesDetails = await this.fetchDetailsFromTMDB(tmdbId, 'tv');
      if (seriesDetails) {
        const seasonEpisodeCounts: Record<number, number> = {};
        for (const s of seriesDetails.seasons || []) {
          if (typeof s?.season_number === 'number' && s.season_number > 0 && typeof s.episode_count === 'number') {
            seasonEpisodeCounts[s.season_number] = s.episode_count;
          }
        }

        return {
          originalTitle: seriesDetails.original_name || seriesDetails.name || '',
          portugueseTitle: seriesDetails.name || null,
          year: year ?? (seriesDetails.first_air_date ? parseInt(seriesDetails.first_air_date.substring(0, 4)) : undefined),
          seasonEpisodeCounts: Object.keys(seasonEpisodeCounts).length > 0 ? seasonEpisodeCounts : null,
        };
      }
    }

    return { originalTitle: '', portugueseTitle: null };
  }

  private async getEnglishTitle(tmdbId: number, mediaType: 'movie' | 'tv'): Promise<string | null> {
    const enDetails = await this.fetchDetailsFromTMDB(tmdbId, mediaType, 'en-US');
    if (!enDetails) return null;

    return mediaType === 'tv' ? enDetails.name : enDetails.title;
  }

  private async getEnglishTitleFromOmdb(imdbId: string): Promise<string> {
    try {
      const omdbUrl = `http://www.omdbapi.com/?i=${imdbId}&apikey=${process.env.OMDB_API_KEY || 'trilogy'}`;
      const omdbResp = await axios.get(omdbUrl, { timeout: 5000 });
      if (omdbResp.data?.Response === 'True' && omdbResp.data?.Title) {
        return omdbResp.data.Title;
      }
    } catch {
      // OMDB offline, sem problema.
    }
    return '';
  }

  private async findInTMDB(imdbId: string): Promise<{ tmdbId: number; mediaType: 'movie' | 'tv' } | null> {
    try {
      const response = await axios.get(`${this.tmdbBaseUrl}/find/${imdbId}`, {
        params: {
          api_key: this.tmdbApiKey,
          external_source: 'imdb_id',
          language: this.language,
        },
        timeout: 10000,
      });

      if (response.data.movie_results && response.data.movie_results.length > 0) {
        return { tmdbId: response.data.movie_results[0].id, mediaType: 'movie' };
      }

      if (response.data.tv_results && response.data.tv_results.length > 0) {
        return { tmdbId: response.data.tv_results[0].id, mediaType: 'tv' };
      }

      logger.debug('TMDB /find vazio, tentando fallback Cinemeta', { imdbId });
      return await this.findViaCinemetaFallback(imdbId);
    } catch (error) {
      logger.debug('TMDB find falhou, tentando fallback Cinemeta', { imdbId, error: error instanceof Error ? error.message : 'Erro' });
      return await this.findViaCinemetaFallback(imdbId);
    }
  }

  private async findViaCinemetaFallback(imdbId: string): Promise<{ tmdbId: number; mediaType: 'movie' | 'tv' } | null> {
    try {
      let title: string | null = null;
      let mediaType: 'movie' | 'tv' = 'tv';

      for (const tipo of ['series', 'movie'] as const) {
        try {
          const r = await axios.get(`https://v3-cinemeta.strem.io/meta/${tipo}/${imdbId}.json`, { timeout: 10000 });
          if (r.data?.meta?.name) {
            title = r.data.meta.name;
            mediaType = tipo === 'series' ? 'tv' : 'movie';
            break;
          }
        } catch { /* tenta o próximo tipo */ }
      }

      if (!title) {
        logger.debug('Cinemeta fallback: sem título', { imdbId });
        return null;
      }

      const searchRes = await axios.get(
        `https://www.themoviedb.org/search?query=${encodeURIComponent(title)}`,
        {
          timeout: 15000,
          headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
            'Accept-Language': 'pt-BR,pt;q=0.9',
          },
        }
      );

      const wanted = mediaType === 'tv' ? 'tv' : 'movie';
      const re = new RegExp(`\\/${wanted}\\/(\\d+)`, 'i');
      const m = searchRes.data.match(re);
      if (!m) {
        logger.debug('Cinemeta fallback: search sem match', { imdbId, title, wanted });
        return null;
      }

      const tmdbId = parseInt(m[1], 10);
      logger.debug('Cinemeta fallback OK', { imdbId, title, tmdbId, mediaType });
      return { tmdbId, mediaType };
    } catch (error) {
      logger.debug('Cinemeta fallback falhou', { imdbId, error: error instanceof Error ? error.message : 'Erro' });
      return null;
    }
  }

  private async fetchDetailsFromTMDB(tmdbId: number, mediaType: 'movie' | 'tv', langOverride?: string): Promise<any> {
    try {
      const endpoint = mediaType === 'movie' ? 'movie' : 'tv';
      const response = await axios.get(`${this.tmdbBaseUrl}/${endpoint}/${tmdbId}`, {
        params: { api_key: this.tmdbApiKey, language: langOverride || this.language },
        timeout: 10000,
      });
      return response.data;
    } catch (error) {
      logger.debug('TMDB detalhes falhou', { tmdbId, mediaType, error: error instanceof Error ? error.message : 'Erro' });
      return null;
    }
  }

  private async fetchSeasonFromTMDB(tmdbId: number, season: number, langOverride?: string): Promise<any> {
    try {
      const response = await axios.get(`${this.tmdbBaseUrl}/tv/${tmdbId}/season/${season}`, {
        params: { api_key: this.tmdbApiKey, language: langOverride || this.language },
        timeout: 10000,
      });
      return response.data;
    } catch (error) {
      logger.debug('TMDB temporada falhou', { tmdbId, season, error: error instanceof Error ? error.message : 'Erro' });
      throw error;
    }
  }

  private async fetchEpisodeTitles(tmdbId: number, season: number): Promise<Array<{ episodeNumber: number; namePt?: string; nameEn?: string }>> {
    const result: Array<{ episodeNumber: number; namePt?: string; nameEn?: string }> = [];
    try {
      const [ptData, enData] = await Promise.all([
        this.fetchSeasonFromTMDB(tmdbId, season, 'pt-BR').catch(() => null),
        this.fetchSeasonFromTMDB(tmdbId, season, 'en-US').catch(() => null),
      ]);

      const episodes = ptData?.episodes || enData?.episodes || [];
      for (const ep of episodes) {
        const episodeNumber = ep.episode_number;
        if (!episodeNumber) continue;
        const namePt = ptData?.episodes?.find((e: any) => e.episode_number === episodeNumber)?.name;
        const nameEn = enData?.episodes?.find((e: any) => e.episode_number === episodeNumber)?.name;
        if (namePt || nameEn) {
          result.push({ episodeNumber, namePt, nameEn });
        }
      }
    } catch (error) {
      logger.warn('TMDB episódios falhou', { tmdbId, season, error: error instanceof Error ? error.message : 'Erro' });
    }
    return result;
  }

  private async scrapeImdbTitle(imdbId: string): Promise<ImdbTitles> {
    try {
      const url = `https://www.imdb.com/title/${imdbId}/`;
      const res = await axios.get(url, {
        timeout: 10000,
        httpsAgent: dnsAgent,
        lookup: lookupImdb,
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
          'Accept-Language': 'pt-BR,pt;q=0.9,en;q=0.5',
        },
      });

      const $ = cheerio.load(res.data);
      const rawTitle = $('title').text().replace(/\s*-\s*IMDb\s*$/i, '').trim();
      const yearMatch = rawTitle.match(/\((\d{4})\)/);
      const year = yearMatch ? parseInt(yearMatch[1]) : undefined;
      const cleanTitle = rawTitle.replace(/\s*\(\d{4}\)\s*/, '').trim();
      const normalized = this.normalizeTitle(cleanTitle);

      if (!normalized || normalized.length < 2) {
        return this.createEmptyResult(imdbId);
      }

      logger.debug('IMDb HTML fallback OK', { imdbId, title: cleanTitle.substring(0, 50), year });

      return {
        originalTitle: normalized,
        portugueseTitle: null,
        portugueseTitleRaw: null,
        allTitles: [normalized],
        foundInPortuguese: false,
        portuguesePriority: false,
        year,
        mediaType: undefined,
      };
    } catch (err: any) {
      logger.warn('IMDb HTML fallback falhou', { imdbId, error: err.message });
      return this.createEmptyResult(imdbId);
    }
  }

  private createEmptyResult(imdbId: string): ImdbTitles {
    logger.debug('Resultado vazio gerado', { imdbId });
    return {
      originalTitle: `Unknown Title (${imdbId})`,
      portugueseTitle: null,
      portugueseTitleRaw: null,
      allTitles: [],
      foundInPortuguese: false,
      portuguesePriority: false,
    };
  }

  // Normaliza pra comparação e busca — lowercase, sem acento, sem pontuação exceto hífen.
  // Hífen é preservado porque é parte estrutural do título (ex: "9-1-1", "Spider-Man").
  // Removê-lo colapsa "9-1-1" em "9 1 1" (três tokens comuns) e destrói a busca no
  // WordPress/Starck/HDR — o site original tem o hífen e a query sem ele retorna genéricos.
  // Downstream (TitleFilter/Similarity) usa normalizarTexto (ASCII-only) que strippa hífen
  // pra comparação — então preservar aqui não afeta matching, só query.
  private normalizeTitle(title: string): string {
    return title
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^\p{L}\p{N}\s\-]/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  async getTitleFromImdbId(imdbId: string): Promise<string | null> {
    try {
      const titles = await this.getTitlesFromImdbId(imdbId);
      return titles.portugueseTitle || titles.originalTitle || null;
    } catch (error) {
      logger.error('TMDB erro compatibilidade', { imdbId, error: error instanceof Error ? error.message : 'Erro' });
      return null;
    }
  }

  static clearGlobalCache(): void {
    ImdbScraperService.globalCache.clear();
    logger.info('TMDB cache limpo');
  }

  static getGlobalCacheStats() {
    return {
      size: ImdbScraperService.globalCache.size,
      entries: Array.from(ImdbScraperService.globalCache.keys()),
    };
  }

  clearInstanceCache(): void {
    ImdbScraperService.clearGlobalCache();
  }

}