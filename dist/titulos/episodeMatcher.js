import { extrairRangeEpisodios, normalizarTexto, temporadaAlvoNoRange, } from './TechnicalWords.js';
export const EXTENSOES_VIDEO = [
    '.mp4', '.mkv', '.avi', '.mov', '.wmv', '.flv', '.webm', '.m4v',
    '.mpg', '.mpeg', '.3gp', '.ts', '.mts', '.m2ts', '.vob',
];
const TAMANHO_MINIMO_NOME = 4;
function compararNumeros(a, b) {
    return a - b;
}
export class EpisodeMatcher {
    constructor() {
        this.extensoesVideo = new Set(EXTENSOES_VIDEO);
    }
    static getInstance() {
        if (!EpisodeMatcher.instance) {
            EpisodeMatcher.instance = new EpisodeMatcher();
        }
        return EpisodeMatcher.instance;
    }
    arquivoPertenceATemporada(caminhoCompleto, temporadaAlvo) {
        if (!this.ehArquivoDeVideo(caminhoCompleto))
            return false;
        const ctx = this.resolverContexto(caminhoCompleto);
        return this.temporadaConfereComAlvo(ctx, temporadaAlvo);
    }
    arquivoPertenceAoEpisodio(caminhoCompleto, temporadaAlvo, episodioAlvo) {
        if (!this.ehArquivoDeVideo(caminhoCompleto))
            return false;
        const ctx = this.resolverContexto(caminhoCompleto);
        return this.episodioSxxExxConfereComAlvo(ctx, temporadaAlvo, episodioAlvo);
    }
    arquivoPertenceAoEpisodioComTitulos(caminhoCompleto, temporadaAlvo, episodioAlvo, episodeTitles, seasonEpisodeCounts) {
        if (!this.ehArquivoDeVideo(caminhoCompleto))
            return false;
        const ctx = this.resolverContexto(caminhoCompleto);
        if (!this.temporadaConfereComAlvo(ctx, temporadaAlvo))
            return false;
        if (episodeTitles && episodeTitles.length > 0) {
            let epData;
            for (let i = 0; i < episodeTitles.length; i++) {
                if (episodeTitles[i].episodeNumber === episodioAlvo) {
                    epData = episodeTitles[i];
                    break;
                }
            }
            if (epData && this.nomeDoArquivoBateComEpisodio(ctx.nomeArquivo, epData)) {
                return true;
            }
        }
        if (this.podeUsarSxxExx(ctx) &&
            this.episodioSxxExxConfereComAlvo(ctx, temporadaAlvo, episodioAlvo)) {
            return true;
        }
        if (seasonEpisodeCounts && ctx.rangeTemporada === null) {
            if (this.episodioAbsolutoConfereComAlvo(ctx, temporadaAlvo, episodioAlvo, seasonEpisodeCounts)) {
                return true;
            }
        }
        return false;
    }
    nomeDoArquivoBateComEpisodio(nomeArquivoBruto, epData) {
        const nomeArquivo = normalizarTexto(nomeArquivoBruto.replace(/\.[^.]+$/, ''));
        if (nomeArquivo.length < TAMANHO_MINIMO_NOME)
            return false;
        const candidatos = [epData.namePt, epData.nameEn];
        for (let i = 0; i < candidatos.length; i++) {
            const candidato = candidatos[i];
            if (!candidato)
                continue;
            const nome = normalizarTexto(candidato);
            if (nome.length < TAMANHO_MINIMO_NOME)
                continue;
            const escaped = nome.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const re = new RegExp(`(?:^|\\s)${escaped}(?:\\s|$)`);
            if (re.test(nomeArquivo)) {
                return true;
            }
        }
        return false;
    }
    temporadaConfereComAlvo(ctx, temporadaAlvo) {
        return temporadaAlvoNoRange(ctx.rangeTemporada, temporadaAlvo);
    }
    podeUsarSxxExx(ctx) {
        return !!ctx.range && ctx.range.episodeStart > 0 && ctx.rangeTemporada !== null;
    }
    episodioSxxExxConfereComAlvo(ctx, temporadaAlvo, episodioAlvo) {
        if (!ctx.range || ctx.range.episodeStart === 0)
            return false;
        if (ctx.rangeTemporada === null)
            return false;
        if (!this.temporadaConfereComAlvo(ctx, temporadaAlvo))
            return false;
        return episodioAlvo >= ctx.range.episodeStart && episodioAlvo <= ctx.range.episodeEnd;
    }
    episodioAbsolutoConfereComAlvo(ctx, temporadaAlvo, episodioAlvo, seasonEpisodeCounts) {
        const range = ctx.range;
        if (!range || range.episodeStart === 0)
            return false;
        if (ctx.rangeTemporada !== null)
            return false;
        if (!seasonEpisodeCounts[temporadaAlvo])
            return false;
        if (episodioAlvo > seasonEpisodeCounts[temporadaAlvo])
            return false;
        let offset = 0;
        const temporadas = Object.keys(seasonEpisodeCounts).map(Number).sort(compararNumeros);
        for (const s of temporadas) {
            if (s <= 0 || s >= temporadaAlvo)
                continue;
            offset += seasonEpisodeCounts[s];
        }
        const absoluto = offset + episodioAlvo;
        return absoluto >= range.episodeStart && absoluto <= range.episodeEnd;
    }
    resolverContexto(caminhoCompleto) {
        const partes = caminhoCompleto.split(/[\\/]/).filter(p => p.length > 0);
        const nomeArquivo = partes.length > 0 ? partes[partes.length - 1] : caminhoCompleto;
        const range = extrairRangeEpisodios(nomeArquivo);
        const rangeTemporada = range && range.seasonStart > 0
            ? range
            : this.extrairRangeTemporadaDasPartes(partes);
        return { nomeArquivo, range, rangeTemporada };
    }
    extrairRangeTemporadaDasPartes(partes) {
        for (let i = partes.length - 2; i >= 0; i--) {
            const rangePasta = extrairRangeEpisodios(partes[i]);
            if (rangePasta && rangePasta.seasonStart > 0) {
                return rangePasta;
            }
        }
        return null;
    }
    extractEpisodeInfo(filename) {
        const range = extrairRangeEpisodios(filename);
        if (range && range.seasonStart > 0 && range.episodeStart > 0) {
            return {
                season: range.seasonStart,
                episode: range.episodeStart,
                rawMatch: `S${String(range.seasonStart).padStart(2, '0')}E${String(range.episodeStart).padStart(2, '0')}`,
            };
        }
        const fallbackMatch = filename.match(/\d+/);
        const fallbackNumber = fallbackMatch ? parseInt(fallbackMatch[0]) : 0;
        const fallbackRawMatch = fallbackMatch ? fallbackMatch[0] : 'unknown';
        return {
            season: 1,
            episode: fallbackNumber,
            rawMatch: fallbackRawMatch,
        };
    }
    extractSeasonFromTitle(title) {
        const range = extrairRangeEpisodios(title);
        if (range && range.seasonStart > 0) {
            return range.seasonStart;
        }
        return null;
    }
    temIndicadorTemporada(titulo) {
        const range = extrairRangeEpisodios(titulo);
        if (range && range.seasonStart > 0) {
            return true;
        }
        const lower = normalizarTexto(titulo);
        return /temporada|season|\btemp\b|\btodas as temporadas\b/i.test(lower);
    }
    temIndicadorEpisodio(titulo) {
        const range = extrairRangeEpisodios(titulo);
        if (range && range.episodeStart > 0) {
            return true;
        }
        const lower = normalizarTexto(titulo);
        return /epis[oó]dio|\be\d{1,3}\b|episode/i.test(lower);
    }
    ehPackTemporadaCompleta(titulo) {
        return this.temIndicadorTemporada(titulo) && !this.temIndicadorEpisodio(titulo);
    }
    temMultiplosEpisodios(titulo) {
        const range = extrairRangeEpisodios(titulo);
        if (range && range.episodeStart > 0 && range.episodeEnd > range.episodeStart) {
            return { temMultiplos: true, episodioInicio: range.episodeStart, episodioFim: range.episodeEnd };
        }
        return { temMultiplos: false };
    }
    episodioEhCompativel(tituloTorrent, episodioTorrent, episodioAlvo, temporadaAlvo) {
        if (this.ehPackTemporadaCompleta(tituloTorrent)) {
            return { compativel: true, motivo: 'Pack de temporada (sem episódio específico)' };
        }
        const range = extrairRangeEpisodios(tituloTorrent);
        if (range && range.episodeStart > 0 && range.episodeEnd > 0) {
            if (episodioAlvo >= range.episodeStart && episodioAlvo <= range.episodeEnd) {
                return { compativel: true, motivo: `Episódio ${episodioAlvo} no range ${range.episodeStart}-${range.episodeEnd}` };
            }
            return { compativel: false, motivo: `Episódio ${episodioAlvo} fora do range ${range.episodeStart}-${range.episodeEnd}` };
        }
        if (episodioTorrent === undefined) {
            if (this.temIndicadorTemporada(tituloTorrent) && !this.temIndicadorEpisodio(tituloTorrent)) {
                return { compativel: true, motivo: 'Provável pack de temporada (sem episódio)' };
            }
            return { compativel: false, motivo: 'Episódio não especificado' };
        }
        if (episodioTorrent === episodioAlvo) {
            return { compativel: true, motivo: `Episódio específico ${episodioAlvo} corresponde` };
        }
        return { compativel: false, motivo: `Episódio diferente: Torrent E${episodioTorrent} vs E${episodioAlvo}` };
    }
    ehArquivoDeVideo(caminho) {
        const lower = caminho.toLowerCase();
        for (const ext of this.extensoesVideo) {
            if (lower.endsWith(ext))
                return true;
        }
        return false;
    }
}
