import axios from 'axios';
import * as cheerio from 'cheerio';
import dns from 'dns';
import https from 'https';
import tls from 'tls';
import { Logger } from '../utils/logger.js';
const logger = new Logger('TmdbHtmlScraper');
dns.setServers(['8.8.8.8', '1.1.1.1']);
class DnsAgent extends https.Agent {
    createConnection(options, cb) {
        const hostname = options.hostname || options.host || '';
        dns.resolve4(hostname, (err, addresses) => {
            if (err)
                return cb(err);
            const sock = tls.connect({ host: addresses[0], port: options.port || 443, servername: hostname, rejectUnauthorized: false }, () => cb(null, sock));
            sock.on('error', cb);
        });
        return undefined;
    }
}
const dnsAgent = new DnsAgent({ keepAlive: true });
const dnsLookup = (hostname, _opts, cb) => {
    dns.resolve4(hostname, (err, addresses) => {
        if (err)
            return cb(err);
        cb(null, addresses[0], 4);
    });
};
const axiosConfig = {
    timeout: 15000,
    httpsAgent: dnsAgent,
    lookup: dnsLookup,
    headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36',
        'Accept': 'text/html',
        'Accept-Language': 'pt-BR,pt;q=0.9',
    },
};
const axiosConfigEn = {
    ...axiosConfig,
    headers: { ...axiosConfig.headers, 'Accept-Language': 'en-US,en;q=0.9' },
};
function normalizeTitle(t) {
    return t
        .toLowerCase()
        .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
        .replace(/[^\w\s]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}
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
async function getTmdbViaFindEndpoint(imdbId) {
    try {
        const apiKey = process.env.TMDB_API_KEY;
        if (apiKey) {
            const resp = await axios.get(`https://api.themoviedb.org/3/find/${imdbId}`, {
                params: { api_key: apiKey, external_source: 'imdb_id', language: 'pt-BR' },
                timeout: 10000,
                headers: { 'User-Agent': 'BrasilRD/1.0' },
            });
            const results = resp.data;
            const movie = results?.movie_results?.[0];
            const tv = results?.tv_results?.[0];
            const item = movie || tv;
            if (item) {
                const mediaType = movie ? 'movie' : 'tv';
                const url = `https://www.themoviedb.org/${mediaType}/${item.id}?language=pt-BR`;
                const meta = await scrapeTmdbPage(url);
                if (meta) {
                    const allTitles = [normalizeTitle(meta.originalTitle)];
                    if (meta.portugueseTitle) {
                        const normPt = normalizeTitle(meta.portugueseTitle);
                        if (!allTitles.includes(normPt))
                            allTitles.push(normPt);
                    }
                    return {
                        originalTitle: meta.originalTitle,
                        portugueseTitle: meta.portugueseTitle,
                        portugueseTitleRaw: meta.portugueseTitleRaw,
                        allTitles,
                        foundInPortuguese: !!meta.portugueseTitle,
                        year: meta.year,
                        mediaType,
                        portuguesePriority: !!meta.portugueseTitle,
                    };
                }
            }
        }
    }
    catch { }
    try {
        for (const type of ['movie', 'tv']) {
            const url = `https://www.themoviedb.org/${type}/${imdbId}?language=pt-BR`;
            const meta = await scrapeTmdbPage(url);
            if (meta) {
                const allTitles = [normalizeTitle(meta.originalTitle)];
                if (meta.portugueseTitle) {
                    const normPt = normalizeTitle(meta.portugueseTitle);
                    if (!allTitles.includes(normPt))
                        allTitles.push(normPt);
                }
                return {
                    originalTitle: meta.originalTitle,
                    portugueseTitle: meta.portugueseTitle,
                    portugueseTitleRaw: meta.portugueseTitleRaw,
                    allTitles,
                    foundInPortuguese: !!meta.portugueseTitle,
                    year: meta.year,
                    mediaType: type,
                    portuguesePriority: !!meta.portugueseTitle,
                };
            }
        }
    }
    catch { }
    return null;
}
async function getCinemetaTitle(imdbId) {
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
            const yearStr = String(meta.year ?? '').trim();
            const year = /^\d{4}$/.test(yearStr) ? parseInt(yearStr, 10) : undefined;
            const type = tipo === 'series' ? 'tv' : 'movie';
            logger.debug(`Cinemeta: "${title}" (${yearStr || '?'}) [${type}]`);
            return { title, year, type };
        }
        catch {
        }
    }
    return null;
}
async function searchTmdbHtmlAll(query) {
    try {
        const searchUrl = `https://www.themoviedb.org/search?query=${encodeURIComponent(query)}`;
        const res = await axios.get(searchUrl, axiosConfig);
        const $ = cheerio.load(res.data);
        const results = [];
        $('a[href]').each((_i, el) => {
            const href = $(el).attr('href');
            if (!href)
                return;
            const movieMatch = href.match(/^\/(movie)\/(\d+)/);
            const tvMatch = href.match(/^\/(tv)\/(\d+)/);
            const match = movieMatch || tvMatch;
            if (!match)
                return;
            const mediaType = match[1];
            const fullUrl = `https://www.themoviedb.org${href}`;
            const card = $(el).closest('div, section, article');
            const titleEl = card.find('h2, .title, [class*="title"]').first();
            const title = titleEl.text().trim() || $(el).text().trim();
            if (title && title.length > 2) {
                const yearMatch = title.match(/\((\d{4})\)/);
                results.push({
                    tmdbUrl: fullUrl,
                    mediaType,
                    title: title.replace(/\s*\(\d{4}\)\s*/, '').trim(),
                    year: yearMatch ? parseInt(yearMatch[1]) : undefined,
                });
            }
        });
        const seen = new Set();
        return results.filter(r => {
            if (seen.has(r.tmdbUrl))
                return false;
            seen.add(r.tmdbUrl);
            return true;
        });
    }
    catch (err) {
        logger.warn(`TMDB search HTML falhou para "${query}": ${err.message}`);
        return [];
    }
}
async function scrapeTmdbPage(tmdbUrl) {
    try {
        const urlPt = tmdbUrl.includes('?') ? `${tmdbUrl}&language=pt-BR` : `${tmdbUrl}?language=pt-BR`;
        const urlEn = tmdbUrl.includes('?') ? `${tmdbUrl}&language=en-US` : `${tmdbUrl}?language=en-US`;
        const [resPt, resEn] = await Promise.all([
            axios.get(urlPt, axiosConfig),
            axios.get(urlEn, axiosConfigEn).catch(() => null),
        ]);
        const $pt = cheerio.load(resPt.data);
        const $en = resEn ? cheerio.load(resEn.data) : null;
        const ptH2 = $pt('h2').first().text().trim().replace(/\s+/g, ' ');
        const yearMatch = ptH2.match(/\(\s*(\d{4})\s*\)/);
        const year = yearMatch ? parseInt(yearMatch[1]) : undefined;
        const ptTitle = ptH2.replace(/\s*\(\s*\d{4}\s*\)\s*/, '').trim();
        let originalTitle = ptTitle;
        if ($en) {
            const enH2 = $en('h2').first().text().trim().replace(/\s+/g, ' ');
            const enTitle = enH2.replace(/\s*\(\s*\d{4}\s*\)\s*/, '').trim();
            if (enTitle && enTitle !== ptTitle)
                originalTitle = enTitle;
        }
        const isDifferent = normalizeTitle(ptTitle) !== normalizeTitle(originalTitle);
        logger.debug(`TMDB HTML: PT="${ptTitle}" | ORIG="${originalTitle}" | year=${year} | diff=${isDifferent}`);
        return {
            originalTitle,
            portugueseTitle: isDifferent ? ptTitle : null,
            portugueseTitleRaw: isDifferent ? ptTitle : null,
            year,
        };
    }
    catch (err) {
        logger.warn(`TMDB page scrape falhou para ${tmdbUrl}: ${err.message}`);
        return null;
    }
}
export async function getTmdbTitlesViaHtml(imdbId) {
    const startTime = Date.now();
    try {
        const imdbData = await getCinemetaTitle(imdbId);
        if (!imdbData) {
            logger.warn(`TmdbHtmlScraper: Cinemeta falhou, tentando TMDB find direto para ${imdbId}`);
            const directResult = await getTmdbViaFindEndpoint(imdbId);
            if (directResult) {
                const duration = Date.now() - startTime;
                logger.info(`TmdbHtmlScraper: "${directResult.originalTitle}" [${directResult.mediaType}] em ${duration}ms (via find)`);
                return directResult;
            }
            logger.warn(`TmdbHtmlScraper: Cinemeta falhou para ${imdbId}`);
            return null;
        }
        const searchResults = await searchTmdbHtmlAll(imdbData.title);
        if (searchResults.length === 0) {
            logger.warn(`TmdbHtmlScraper: TMDB search sem resultados para "${imdbData.title}"`);
            return null;
        }
        let bestResult = null;
        let bestMetadata = null;
        for (const r of searchResults) {
            if (imdbData.type && r.mediaType !== imdbData.type)
                continue;
            const meta = await scrapeTmdbPage(r.tmdbUrl);
            if (!meta)
                continue;
            if (imdbData.year && meta.year && Math.abs(imdbData.year - meta.year) > 2) {
                logger.debug(`TmdbHtmlScraper: pulando "${meta.originalTitle}" (${meta.year}) — ano diverge do Cinemeta (${imdbData.year})`);
                continue;
            }
            bestResult = r;
            bestMetadata = meta;
            break;
        }
        if (!bestResult || !bestMetadata) {
            const fallback = searchResults[0];
            bestResult = fallback;
            bestMetadata = await scrapeTmdbPage(fallback.tmdbUrl);
            if (!bestMetadata) {
                logger.warn(`TmdbHtmlScraper: TMDB page scrape falhou`);
                return null;
            }
        }
        const metadata = bestMetadata;
        const tmdbResult = bestResult;
        const finalYear = imdbData.year || metadata.year;
        const allTitles = [normalizeTitle(metadata.originalTitle)];
        if (metadata.portugueseTitle) {
            const normPt = normalizeTitle(metadata.portugueseTitle);
            if (!allTitles.includes(normPt))
                allTitles.push(normPt);
        }
        const duration = Date.now() - startTime;
        logger.info(`TmdbHtmlScraper: "${metadata.originalTitle}" [${tmdbResult.mediaType}] em ${duration}ms`);
        return {
            originalTitle: metadata.originalTitle,
            portugueseTitle: metadata.portugueseTitle,
            portugueseTitleRaw: metadata.portugueseTitleRaw,
            allTitles,
            foundInPortuguese: !!metadata.portugueseTitle,
            year: finalYear,
            mediaType: tmdbResult.mediaType,
            portuguesePriority: !!metadata.portugueseTitle,
        };
    }
    catch (err) {
        logger.error(`TmdbHtmlScraper erro geral para ${imdbId}: ${err.message}`);
        return null;
    }
}
