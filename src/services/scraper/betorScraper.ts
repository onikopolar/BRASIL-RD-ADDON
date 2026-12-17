import axios from 'axios';
import { Logger } from '../../utils/logger.js';
import { getAxiosNetworkConfig } from '../../utils/proxyAgent.js';
import { analisarMagnet } from '../../magnet/magnetHelper.js';
import { QualityDetector } from '../../lib/qualityDetector.js';
import {
  extrairAno,
  extrairRangeEpisodios,
  TipoConteudo,
} from '../../titulos/TechnicalWords.js';
import { TorrentResult } from './torrentTypes.js';

const logger = new Logger('BetorScraper');

export const BETOR_BASE = (
  process.env.BETOR_SEARCH_URL || 'https://search.betor.top'
).replace(/\/+$/, '');

const BETOR_TIMEOUT_MS = 10000;
const BETOR_NEGATIVE_TTL_MS = 30 * 60 * 1000;
const BETOR_NEGATIVE_MAX = 5000;

interface BetorNegativeEntry {
  ts: number;
  ttlMs: number;
  hits: number;
}

const betorNegativeStore = new Map<string, BetorNegativeEntry>();

function negativeKey(key: string): string {
  return `betor|${key.trim().toLowerCase()}`;
}

function isNegativeCached(key: string): boolean {
  const entry = betorNegativeStore.get(key);
  if (!entry) return false;
  if (Date.now() - entry.ts > entry.ttlMs) {
    betorNegativeStore.delete(key);
    return false;
  }
  entry.hits++;
  return true;
}

function markNegative(key: string, ttlMs = BETOR_NEGATIVE_TTL_MS): void {
  if (betorNegativeStore.size >= BETOR_NEGATIVE_MAX) {
    const first = betorNegativeStore.keys().next().value;
    if (first) betorNegativeStore.delete(first);
  }
  betorNegativeStore.set(key, { ts: Date.now(), ttlMs, hits: 0 });
}

interface BetorApiItem {
  id?: string;
  provider_slug?: string;
  provider_url?: string;
  imdb_id?: string | null;
  tmdb_id?: string | null;
  item_type?: 'movie' | 'tv' | string;
  magnet_uri?: string;
  magnet_xt?: string;
  magnet_dn?: string;
  torrent_name?: string;
  torrent_num_peers?: number;
  torrent_num_seeds?: number;
  torrent_size?: number;
  languages?: string[];
  seasons?: number[];
  episodes?: Array<{ season?: number; episode?: number }>;
  inserted_at?: string;
}

interface BetorApiResponse {
  items?: BetorApiItem[];
  total?: number;
}

const PROVIDER_LABELS: Record<string, string> = {
  bludv: 'BeTor · BLUDV',
  'rede-torrent': 'BeTor · RedeTorrent',
  'sem-torrent': 'BeTor · SemTorrent',
  hdrtorrents: 'BeTor · HDR Torrent',
  'comando-torrents': 'BeTor · Comando',
};

function formatProviderName(slug?: string): string {
  if (!slug) return 'BeTor';
  const key = slug.toLowerCase().trim();
  if (PROVIDER_LABELS[key]) return PROVIDER_LABELS[key];
  return `BeTor · ${slug}`.substring(0, 50);
}

function formatBytesHuman(bytes?: number): string {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return 'N/A';
  if (bytes >= 1024 ** 4) return `${(bytes / 1024 ** 4).toFixed(2)} TB`;
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(2)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(2)} KB`;
  return `${Math.round(bytes)} B`;
}

function detectLanguage(item: BetorApiItem, name: string): string {
  const langs = Array.isArray(item.languages)
    ? item.languages.map(l => String(l).toLowerCase().trim()).filter(Boolean)
    : [];
  const lowerName = name.toLowerCase();

  const hasPt = langs.some(l => l === 'pt' || l === 'pt-br' || l.startsWith('pt-') || l.includes('portug') || l.includes('brazil'));
  const hasOther = langs.some(l => !(l === 'pt' || l === 'pt-br' || l.startsWith('pt-') || l.includes('portug') || l.includes('brazil')));

  if (hasPt && hasOther) return 'Dual Áudio';
  if (hasPt) {
    if (/\bdual\b/i.test(lowerName)) return 'Dual Áudio';
    return 'Dublado';
  }
  if (langs.length > 0 && !hasPt) {
    if (/\b(dual|dublad[oa]|nacional|pt[\s._-]?br)\b/i.test(lowerName)) {
      return /\bdual\b/i.test(lowerName) ? 'Dual Áudio' : 'Dublado';
    }
    return 'Legendado';
  }

  if (/\bdual\b/i.test(lowerName)) return 'Dual Áudio';
  if (/\b(dublad[oa]|nacional|pt[\s._-]?br)\b/i.test(lowerName)) return 'Dublado';
  if (/\blegendad[oa]s?\b/i.test(lowerName)) return 'Legendado';
  return 'PT-BR';
}

function normalizeKeywordQuery(q: string): string {
  return q.trim().replace(/\s+/g, '.');
}

async function fetchBetorItems(params: Record<string, string | number>): Promise<BetorApiItem[]> {
  const url = `${BETOR_BASE}/v1/search/`;
  const res = await axios.get<BetorApiResponse>(url, {
    ...getAxiosNetworkConfig(),
    params,
    timeout: BETOR_TIMEOUT_MS,
    headers: {
      'User-Agent': 'Mozilla/5.0 (compatible; BrasilRD/1.7)',
      Accept: 'application/json',
    },
  });
  return Array.isArray(res.data?.items) ? res.data.items : [];
}

export async function searchBetor(
  query: string,
  type: 'movie' | 'series' = 'movie',
  targetSeason?: number,
  searchQueries?: string[],
  imdbId?: string,
  _mediaType?: TipoConteudo
): Promise<TorrentResult[]> {
  const qualityDetector = QualityDetector.getInstance();
  const start = Date.now();

  const cacheKey = negativeKey(
    imdbId
      ? `imdb:${imdbId}|type:${type}|s:${targetSeason ?? ''}`
      : `q:${query}|type:${type}|s:${targetSeason ?? ''}`
  );
  if (isNegativeCached(cacheKey)) {
    logger.debug(`BeTor negative cache HIT | ${cacheKey}`);
    return [];
  }

  try {
    let items: BetorApiItem[] = [];

    if (imdbId) {
      const params: Record<string, string | number> = {
        imdb_id: imdbId,
        size: 50,
      };
      if (type === 'series' && targetSeason !== undefined) {
        params.season = targetSeason;
      }
      items = await fetchBetorItems(params);

      // Se filtrou por season e voltou vazio, tenta só por imdb_id (alguns packs completos não preenchem seasons[])
      if (items.length === 0 && type === 'series' && targetSeason !== undefined) {
        items = await fetchBetorItems({ imdb_id: imdbId, size: 50 });
      }
    } else {
      const candidateQuery = (searchQueries && searchQueries[0]) || query;
      if (candidateQuery && candidateQuery.trim().length > 2) {
        const params: Record<string, string | number> = {
          q: normalizeKeywordQuery(candidateQuery),
          size: 30,
        };
        if (type === 'series' && targetSeason !== undefined) {
          params.season = targetSeason;
        }
        items = await fetchBetorItems(params);
      }
    }

    if (items.length === 0) {
      markNegative(cacheKey);
      logger.debug(`BeTor: 0 resultados em ${Date.now() - start}ms | ${imdbId || query}`);
      return [];
    }

    const mapped = await Promise.all(
      items.map(async (item): Promise<TorrentResult | null> => {
        if (!item.magnet_uri || !item.magnet_uri.startsWith('magnet:')) return null;

        // Filtra tipo quando a API informa explicitamente
        if (type === 'movie' && item.item_type === 'tv') return null;
        if (type === 'series' && item.item_type === 'movie') return null;

        const parsedMagnet = await analisarMagnet(item.magnet_uri).catch(() => null);
        const infoHash = parsedMagnet?.infoHash?.toLowerCase();
        if (!infoHash) return null;

        const rawName = (
          item.torrent_name ||
          item.magnet_dn ||
          parsedMagnet?.nome ||
          ''
        ).trim();
        if (!rawName) return null;

        const quality = qualityDetector.extractQualityFromFilename(rawName) || 'HD';
        const range = extrairRangeEpisodios(rawName);
        const season =
          (Array.isArray(item.seasons) && item.seasons.length === 1 ? item.seasons[0] : undefined) ??
          range?.seasonStart ??
          undefined;
        const episode =
          (Array.isArray(item.episodes) && item.episodes.length === 1 ? item.episodes[0]?.episode : undefined) ??
          (range && range.episodeStart > 0 ? range.episodeStart : undefined);

        const years = extrairAno(rawName);
        const year = years && years.length > 0 ? years[0] : undefined;
        const sizeBytes =
          typeof item.torrent_size === 'number' && Number.isFinite(item.torrent_size) && item.torrent_size > 0
            ? Math.round(item.torrent_size)
            : 0;
        const language = detectLanguage(item, rawName);
        const imdbConfirmed = Boolean(
          imdbId && item.imdb_id && item.imdb_id.toLowerCase() === imdbId.toLowerCase()
        );

        return {
          title: rawName,
          canonicalName: rawName,
          magnet: item.magnet_uri,
          infoHash,
          seeders: typeof item.torrent_num_seeds === 'number' ? Math.max(0, Math.round(item.torrent_num_seeds)) : 0,
          leechers: typeof item.torrent_num_peers === 'number' ? Math.max(0, Math.round(item.torrent_num_peers)) : 0,
          size: formatBytesHuman(sizeBytes),
          sizeInBytes: sizeBytes,
          quality,
          provider: formatProviderName(item.provider_slug),
          language,
          type,
          season,
          episode,
          year,
          imdbConfirmed,
          relevanceScore: imdbConfirmed ? 1 : 0,
          confidence: imdbConfirmed ? 0.95 : 0.75,
          lastUpdated: item.inserted_at ? new Date(item.inserted_at) : new Date(),
        };
      })
    );

    const valid = mapped.filter((r): r is TorrentResult => r !== null);
    logger.info(`BeTor: ${valid.length} magnets em ${Date.now() - start}ms | ${imdbId || query}`);
    return valid;
  } catch (err: any) {
    logger.warn(`BeTor falhou: ${err?.code || err?.message || 'erro desconhecido'}`);
    return [];
  }
}
