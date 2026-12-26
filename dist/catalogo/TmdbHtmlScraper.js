import axios from 'axios';
import { Logger } from '../utils/logger.js';
const logger = new Logger('CinemetaFallback');
async function retryAxios(fn, maxRetries, delayMs) {
    let lastErr;
    for (let i = 0; i < maxRetries; i++) {
        try {
            return await fn();
        }
        catch (err) {
            lastErr = err;
            if (i < maxRetries - 1) {
                await new Promise(r => setTimeout(r, delayMs * (i + 1)));
            }
        }
    }
    throw lastErr;
}
function normalizeTitle(title) {
    return title
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^\p{L}\p{N}\s\-]/gu, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}
async function fetchCinemeta(imdbId, season) {
    for (const tipo of ['series', 'movie']) {
        try {
            const url = `https://v3-cinemeta.strem.io/meta/${tipo}/${imdbId}.json`;
            const res = await retryAxios(() => axios.get(url, {
                timeout: 10000,
                headers: { 'User-Agent': 'BrasilRD/1.0' },
            }), 3, 1000);
            const meta = res.data?.meta;
            if (!meta?.name)
                continue;
            const title = meta.name;
            const yearStr = String(meta.year ?? meta.releaseInfo ?? '').trim();
            const yearMatch = yearStr.match(/(\d{4})/);
            const year = yearMatch ? parseInt(yearMatch[1], 10) : undefined;
            const type = tipo === 'series' ? 'tv' : 'movie';
            let seasonEpisodeCounts = null;
            let episodeTitles = [];
            if (tipo === 'series' && Array.isArray(meta.videos)) {
                const counts = {};
                for (const v of meta.videos) {
                    const s = Number(v.season);
                    if (s > 0)
                        counts[s] = (counts[s] || 0) + 1;
                }
                if (Object.keys(counts).length > 0)
                    seasonEpisodeCounts = counts;
                if (season !== undefined && season > 0) {
                    for (const v of meta.videos) {
                        if (Number(v.season) !== season)
                            continue;
                        const episodeNumber = Number(v.episode ?? v.number);
                        const nameEn = v.name || v.title;
                        if (episodeNumber && nameEn)
                            episodeTitles.push({ episodeNumber, nameEn });
                    }
                }
            }
            logger.debug(`Cinemeta: "${title}" (${yearStr || '?'}) [${type}]`, {
                temporadas: seasonEpisodeCounts ? Object.keys(seasonEpisodeCounts).length : 0,
                episodeTitles: episodeTitles.length,
            });
            return { title, year, type, seasonEpisodeCounts, episodeTitles };
        }
        catch {
        }
    }
    return null;
}
export async function getTmdbTitlesViaHtml(imdbId, season) {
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
