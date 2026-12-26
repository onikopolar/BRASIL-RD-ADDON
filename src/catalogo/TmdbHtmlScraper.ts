// TmdbHtmlScraper — fallback de metadados via Cinemeta.
//
// O nome do arquivo/export foi mantido por compatibilidade, mas a implementação
// agora só consulta o Cinemeta (v3-cinemeta.strem.io). O scraping HTML do TMDB
// foi removido: o themoviedb.org está atrás de Cloudflare e devolve 403 para o
// egress do servidor em qualquer request. Como o ImdbScraperService já tenta a
// API JSON do TMDB antes de cair aqui, tentar a rota HTML em seguida é sempre
// desperdício — TMDB API devolve 200 vazio p/ DBZ (IMDb ID divergente no
// cadastro) e o HTML devolve 403 sempre.
//
// Cinemeta devolve 200 com name/year/videos[] — daí derivamos
// seasonEpisodeCounts e episodeTitles pra alimentar o fallback de numeração
// absoluta do EpisodeMatcher.

import axios from 'axios';
import { Logger } from '../utils/logger.js';
import { ImdbTitles } from './ImdbScraperService.js';

const logger = new Logger('CinemetaFallback');

async function retryAxios<T>(fn: () => Promise<T>, maxRetries: number, delayMs: number): Promise<T> {
  let lastErr: unknown;
  for (let i = 0; i < maxRetries; i++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (i < maxRetries - 1) {
        await new Promise(r => setTimeout(r, delayMs * (i + 1)));
      }
    }
  }
  throw lastErr;
}

// Mesmo normalizeTitle do ImdbScraperService (preserva hífen: "9-1-1",
// "Spider-Man"). Downstream (TitleFilter/Similarity) normaliza ASCII-only.
function normalizeTitle(title: string): string {
  return title
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\p{L}\p{N}\s\-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

interface CinemetaVideo {
  season?: number;
  episode?: number;
  number?: number;
  name?: string;
  title?: string;
}

interface CinemetaMeta {
  name?: string;
  year?: string | number;
  releaseInfo?: string;
  videos?: CinemetaVideo[];
}

interface CinemetaResult {
  title: string;
  year?: number;
  type: 'tv' | 'movie';
  seasonEpisodeCounts?: Record<number, number> | null;
  episodeTitles?: Array<{ episodeNumber: number; nameEn?: string }>;
}

async function fetchCinemeta(imdbId: string, season?: number): Promise<CinemetaResult | null> {
  for (const tipo of ['series', 'movie'] as const) {
    try {
      const url = `https://v3-cinemeta.strem.io/meta/${tipo}/${imdbId}.json`;
      const res = await retryAxios(() => axios.get(url, {
        timeout: 10000,
        headers: { 'User-Agent': 'BrasilRD/1.0' },
      }), 3, 1000);

      const meta: CinemetaMeta | undefined = res.data?.meta;
      if (!meta?.name) continue;

      const title = meta.name;
      const yearStr = String(meta.year ?? meta.releaseInfo ?? '').trim();
      // Extrai o primeiro ano de 4 dígitos — ranges "1996–2003" viram 1996.
      // Consistente com ImdbScraperService.getTitlesViaCinemeta.
      const yearMatch = yearStr.match(/(\d{4})/);
      const year = yearMatch ? parseInt(yearMatch[1], 10) : undefined;
      const type: 'tv' | 'movie' = tipo === 'series' ? 'tv' : 'movie';

      let seasonEpisodeCounts: Record<number, number> | null = null;
      let episodeTitles: Array<{ episodeNumber: number; nameEn?: string }> = [];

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

      logger.debug(`Cinemeta: "${title}" (${yearStr || '?'}) [${type}]`, {
        temporadas: seasonEpisodeCounts ? Object.keys(seasonEpisodeCounts).length : 0,
        episodeTitles: episodeTitles.length,
      });

      return { title, year, type, seasonEpisodeCounts, episodeTitles };
    } catch {
      // tenta o próximo tipo (series → movie)
    }
  }
  return null;
}


//  API PÚBLICA — mesmo contrato do ImdbScraperService.getTitlesFromImdbId

export async function getTmdbTitlesViaHtml(imdbId: string, season?: number): Promise<ImdbTitles | null> {
  const startTime = Date.now();

  const data = await fetchCinemeta(imdbId, season);
  if (!data) {
    logger.warn(`Cinemeta fallback: sem dados para ${imdbId}`);
    return null;
  }

  const normalized = normalizeTitle(data.title);
  const duration = Date.now() - startTime;

  logger.info(`Cinemeta fallback: "${data.title}" [${data.type}] em ${duration}ms`);

  return {
    originalTitle: normalized,
    portugueseTitle: null,
    portugueseTitleRaw: null,
    allTitles: [normalized],
    foundInPortuguese: false,
    year: data.year,
    mediaType: data.type,
    portuguesePriority: false,
    seasonEpisodeCounts: data.seasonEpisodeCounts ?? null,
    episodeTitles: data.episodeTitles ?? null,
  };
}