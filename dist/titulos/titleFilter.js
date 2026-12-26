import { Logger } from '../utils/logger.js';
import { SimilarityCalculator } from './SimilarityCalculator.js';
import { LanguageDetector } from './LanguageDetector.js';
import { EpisodeMatcher } from './episodeMatcher.js';
import { extrairRangeEpisodios, extrairAno, isCollectionTitle, temporadaAlvoNoRange } from './TechnicalWords.js';
export class TitleFilter {
    constructor() {
        this.logger = new Logger('TitleFilter');
        this.similarityCalculator = SimilarityCalculator.getInstance();
        this.languageDetector = LanguageDetector.getInstance();
        this.episodeMatcher = EpisodeMatcher.getInstance();
    }
    static getInstance() {
        if (!TitleFilter.instance)
            TitleFilter.instance = new TitleFilter();
        return TitleFilter.instance;
    }
    extrairMetadados(titulo) {
        const range = extrairRangeEpisodios(titulo);
        const isCompleteSeason = range
            ? (range.seasonStart > 0 && range.episodeStart === 0 && range.episodeEnd === 0)
            : this.episodeMatcher.ehPackTemporadaCompleta(titulo);
        return {
            season: range?.seasonStart ?? undefined,
            episode: range?.episodeStart ?? undefined,
            isCompleteSeason,
            hasEpisodeInfo: !!(range && (range.seasonStart > 0 || range.episodeStart > 0)),
            matchedPattern: undefined,
        };
    }
    conteudoEmPortugues(titulo) {
        return this.languageDetector.isPortugueseContent(titulo);
    }
    verificarIdiomaDetalhado(titulo) {
        return this.languageDetector.verificarIdioma(titulo);
    }
    async titulosCombinam(tituloTorrent, imdbId, temporadaAlvo, episodioAlvo, tituloParaIdioma, anoDoScraper, imdbTitles, htmlTitle, episodioTorrent, imdbConfirmed, years, tipoConteudo) {
        try {
            const metadados = this.extrairMetadados(tituloTorrent);
            const tituloParaRange = tituloTorrent || htmlTitle || tituloParaIdioma;
            let range = tituloParaRange ? extrairRangeEpisodios(tituloParaRange) : null;
            if (!range && htmlTitle) {
                range = extrairRangeEpisodios(htmlTitle);
            }
            if (!range && tituloParaIdioma) {
                range = extrairRangeEpisodios(tituloParaIdioma);
            }
            const anoDoTitulo = extrairAno(tituloTorrent)?.[0];
            const anoDoTituloParaIdioma = tituloParaIdioma ? extrairAno(tituloParaIdioma)?.[0] : undefined;
            const anoTorrent = anoDoScraper || anoDoTitulo || anoDoTituloParaIdioma;
            const isCollection = isCollectionTitle(tituloTorrent, tipoConteudo);
            const yearsDoTitulo = extrairAno(tituloTorrent);
            const yearsEfetivos = (years && years.length > 0) ? years : yearsDoTitulo;
            if (temporadaAlvo !== undefined) {
                if (range && range.seasonStart > 0 && !temporadaAlvoNoRange(range, temporadaAlvo)) {
                    return {
                        matches: false,
                        similarity: 0,
                        torrentMetadata: metadados,
                        reason: `Temporada diferente: S${range.seasonStart}-S${range.seasonEnd} vs S${temporadaAlvo}`
                    };
                }
            }
            let isYearInCollection = false;
            if (yearsEfetivos && imdbTitles?.year !== undefined) {
                if (yearsEfetivos.length > 1) {
                    const minYear = Math.min(...yearsEfetivos);
                    const maxYear = Math.max(...yearsEfetivos);
                    isYearInCollection = imdbTitles.year >= minYear && imdbTitles.year <= maxYear;
                }
                else if (yearsEfetivos.length === 1) {
                    isYearInCollection = Math.abs(yearsEfetivos[0] - imdbTitles.year) <= 1;
                }
            }
            if (!imdbConfirmed &&
                !isCollection &&
                !isYearInCollection &&
                anoTorrent !== undefined &&
                imdbTitles?.year !== undefined &&
                Math.abs(anoTorrent - imdbTitles.year) > 1) {
                return {
                    matches: false,
                    similarity: 0,
                    torrentMetadata: metadados,
                    reason: `Ano divergente: ${anoTorrent} vs ${imdbTitles.year}`
                };
            }
            if (isCollection && isYearInCollection) {
                const titulosComparar = imdbTitles?.allTitles?.filter(t => t && t.trim().length > 0) ?? [];
                if (titulosComparar.length === 0) {
                    return {
                        matches: false,
                        similarity: 0,
                        torrentMetadata: metadados,
                        reason: 'Coleção sem títulos TMDB para comparar'
                    };
                }
                const comparacao = this.similarityCalculator.compararPorTamanho(titulosComparar, tituloTorrent, true);
                if (!comparacao.aceita) {
                    return {
                        matches: false,
                        similarity: 0,
                        torrentMetadata: metadados,
                        reason: `Coleção sem match de título (${comparacao.motivo})`
                    };
                }
                return {
                    matches: true,
                    similarity: 0.8,
                    torrentMetadata: metadados,
                    reason: `Coleção com match de título (${comparacao.motivo})`
                };
            }
            if (isCollection &&
                yearsEfetivos &&
                yearsEfetivos.length > 1 &&
                imdbTitles?.year !== undefined &&
                !isYearInCollection) {
                return {
                    matches: false,
                    similarity: 0,
                    torrentMetadata: metadados,
                    reason: `Coleção ${yearsEfetivos.join('-')} não contém ${imdbTitles.year}`
                };
            }
            if (episodioAlvo !== undefined) {
                const temRange = range && range.episodeStart > 0 && range.episodeEnd > 0;
                if (temRange) {
                    if (episodioAlvo < range.episodeStart || episodioAlvo > range.episodeEnd) {
                        return {
                            matches: false,
                            similarity: 0,
                            torrentMetadata: metadados,
                            reason: `Episódio fora do range: E${episodioAlvo} vs E${range.episodeStart}-E${range.episodeEnd}`
                        };
                    }
                }
                else if (episodioTorrent !== undefined && episodioTorrent > 0) {
                    if (episodioTorrent !== episodioAlvo) {
                        return {
                            matches: false,
                            similarity: 0,
                            torrentMetadata: metadados,
                            reason: `Episódio diferente: E${episodioTorrent} vs alvo E${episodioAlvo}`
                        };
                    }
                }
            }
            if (range && temporadaAlvo !== undefined) {
                const dentro = temporadaAlvoNoRange(range, temporadaAlvo);
                if (!dentro) {
                    return {
                        matches: false,
                        similarity: 0,
                        torrentMetadata: metadados,
                        reason: `Temporada diferente: S${range.seasonStart}-S${range.seasonEnd} vs S${temporadaAlvo}`
                    };
                }
            }
            if (imdbConfirmed && !isCollection) {
                return {
                    matches: true,
                    similarity: 0.9,
                    torrentMetadata: metadados,
                    reason: 'IMDb confirmado no post'
                };
            }
            const titulosComparar = imdbTitles?.allTitles?.filter(t => t && t.trim().length > 0) ?? [];
            if (titulosComparar.length === 0) {
                return {
                    matches: false,
                    similarity: 0,
                    torrentMetadata: metadados,
                    reason: 'Sem títulos TMDB para comparar'
                };
            }
            const comparacao = this.similarityCalculator.compararPorTamanho(titulosComparar, tituloTorrent, isCollection);
            const mediaType = imdbTitles?.mediaType;
            if (mediaType === 'movie' && this.episodeMatcher.temIndicadorTemporada(tituloTorrent)) {
                return {
                    matches: false,
                    similarity: 0,
                    torrentMetadata: metadados,
                    reason: 'Torrent é série, mas TMDB diz que é filme'
                };
            }
            return {
                matches: comparacao.aceita,
                similarity: comparacao.aceita ? comparacao.pontuacao : 0,
                torrentMetadata: metadados,
                reason: comparacao.aceita
                    ? `Match: ${comparacao.motivo}`
                    : `Sem match: ${comparacao.motivo}`
            };
        }
        catch (erro) {
            this.logger.error('Erro na comparação', {
                tituloTorrent: tituloTorrent.substring(0, 60),
                imdbId,
                erro: erro instanceof Error ? erro.message : 'Erro'
            });
            return {
                matches: false,
                similarity: 0,
                torrentMetadata: this.extrairMetadados(tituloTorrent),
                reason: `Erro: ${erro instanceof Error ? erro.message : 'Erro'}`
            };
        }
    }
}
