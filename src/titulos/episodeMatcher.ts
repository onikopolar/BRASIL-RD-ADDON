import {
  extrairRangeEpisodios,
  normalizarTexto,
  temporadaAlvoNoRange,
  type EpisodeRange,
} from './TechnicalWords.js';

export interface EpisodeInfo {
  season: number;
  episode: number;
  rawMatch: string;
}

// Tudo que se sabe sobre um arquivo a partir do caminho.
interface ContextoArquivo {
  nomeArquivo: string;
  // Range do NOME do arquivo (episódio vem daqui).
  range: EpisodeRange | null;
  // Range que vale pra TEMPORADA: o do arquivo, se declara temporada;
  // senão o da pasta mais próxima que declara. null = ninguém declara.
  //
  // Nota: quando vem do arquivo, é o MESMO objeto de `range` (carrega
  // episodeStart/End junto). Só seasonStart/seasonEnd são semanticamente
  // relevantes aqui; os campos de episódio não devem ser lidos via
  // rangeTemporada (use `range` para isso).
  rangeTemporada: EpisodeRange | null;
}

// Mesma lista usada no TorboxService. Importe daqui lá pra não divergir.
export const EXTENSOES_VIDEO: readonly string[] = [
  '.mp4', '.mkv', '.avi', '.mov', '.wmv', '.flv', '.webm', '.m4v',
  '.mpg', '.mpeg', '.3gp', '.ts', '.mts', '.m2ts', '.vob',
];

// Evita que nomes vazios/curtos casem com qualquer arquivo via includes.
const TAMANHO_MINIMO_NOME = 4;

function compararNumeros(a: number, b: number): number {
  return a - b;
}

export class EpisodeMatcher {
  private static instance: EpisodeMatcher;

  public static getInstance(): EpisodeMatcher {
    if (!EpisodeMatcher.instance) {
      EpisodeMatcher.instance = new EpisodeMatcher();
    }
    return EpisodeMatcher.instance;
  }

  private readonly extensoesVideo: ReadonlySet<string> = new Set(EXTENSOES_VIDEO);

  //  Matchers públicos
  //  Todos resolvem ctx UMA vez e delegam aos helpers internos.

  arquivoPertenceATemporada(caminhoCompleto: string, temporadaAlvo: number): boolean {
    if (!this.ehArquivoDeVideo(caminhoCompleto)) return false;
    const ctx = this.resolverContexto(caminhoCompleto);
    return this.temporadaConfereComAlvo(ctx, temporadaAlvo);
  }

  arquivoPertenceAoEpisodio(
    caminhoCompleto: string,
    temporadaAlvo: number,
    episodioAlvo: number
  ): boolean {
    if (!this.ehArquivoDeVideo(caminhoCompleto)) return false;
    const ctx = this.resolverContexto(caminhoCompleto);
    return this.episodioSxxExxConfereComAlvo(ctx, temporadaAlvo, episodioAlvo);
  }

  arquivoPertenceAoEpisodioComTitulos(
    caminhoCompleto: string,
    temporadaAlvo: number,
    episodioAlvo: number,
    episodeTitles?: Array<{ episodeNumber: number; namePt?: string; nameEn?: string }> | null,
    seasonEpisodeCounts?: Record<number, number> | null
  ): boolean {
    if (!this.ehArquivoDeVideo(caminhoCompleto)) return false;

    const ctx = this.resolverContexto(caminhoCompleto);

    // Guard: temporada declarada precisa bater. Sem declaração, o canônico aprova.
    if (!this.temporadaConfereComAlvo(ctx, temporadaAlvo)) return false;

    // Tentativa 1: título do episódio (TMDB). Cobre packs com numeração
    // SxxExx divergente (ex.: Steven Universe S05E145).
    if (episodeTitles && episodeTitles.length > 0) {
      let epData: { episodeNumber: number; namePt?: string; nameEn?: string } | undefined;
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

    // Tentativa 2: SxxExx (temporada do arquivo ou da pasta).
    if (this.podeUsarSxxExx(ctx) &&
      this.episodioSxxExxConfereComAlvo(ctx, temporadaAlvo, episodioAlvo)) {
      return true;
    }

    // Tentativa 3: numeração absoluta (só quando ninguém declara temporada).
    if (seasonEpisodeCounts && ctx.rangeTemporada === null) {
      if (this.episodioAbsolutoConfereComAlvo(
        ctx, temporadaAlvo, episodioAlvo, seasonEpisodeCounts
      )) {
        return true;
      }
    }

    return false;
  }

  private nomeDoArquivoBateComEpisodio(
    nomeArquivoBruto: string,
    epData: { episodeNumber: number; namePt?: string; nameEn?: string }
  ): boolean {
    // normalizarTexto já faz lowercase, NFD, remove acento/pontuação.
    const nomeArquivo = normalizarTexto(nomeArquivoBruto.replace(/\.[^.]+$/, ''));
    if (nomeArquivo.length < TAMANHO_MINIMO_NOME) return false;

    const candidatos = [epData.namePt, epData.nameEn];
    for (let i = 0; i < candidatos.length; i++) {
      const candidato = candidatos[i];
      if (!candidato) continue;

      const nome = normalizarTexto(candidato);
      if (nome.length < TAMANHO_MINIMO_NOME) continue;

      // Word boundary (mesma semântica do preFiltroContem), sem depender do
      // SimilarityCalculator — EpisodeMatcher não o tem injetado.
      const escaped = nome.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const re = new RegExp(`(?:^|\\s)${escaped}(?:\\s|$)`);
      if (re.test(nomeArquivo)) {
        return true;
      }
    }
    return false;
  }

  //  Helpers internos (recebem ctx já resolvido; NÃO re-resolvem)
  // Predicado canônico "temporada declarada bate com alvo".
  // Se rangeTemporada === null, delega ao canônico (que aprova).
  private temporadaConfereComAlvo(ctx: ContextoArquivo, temporadaAlvo: number): boolean {
    return temporadaAlvoNoRange(ctx.rangeTemporada, temporadaAlvo);
  }

  // "SxxExx pode ser usado como autoridade?"
  // Exige episódio no filename E temporada declarada em algum lugar.
  private podeUsarSxxExx(ctx: ContextoArquivo): boolean {
    return !!ctx.range && ctx.range.episodeStart > 0 && ctx.rangeTemporada !== null;
  }

  // Confere temporada + episódio usando ctx.range/rangeTemporada.
  // Rejeita explicitamente quando não há temporada declarada (o predicado
  // canônico aprovaria às cegas, o que é errado para SxxExx).
  private episodioSxxExxConfereComAlvo(
    ctx: ContextoArquivo,
    temporadaAlvo: number,
    episodioAlvo: number
  ): boolean {
    if (!ctx.range || ctx.range.episodeStart === 0) return false;
    if (ctx.rangeTemporada === null) return false;
    if (!this.temporadaConfereComAlvo(ctx, temporadaAlvo)) return false;
    return episodioAlvo >= ctx.range.episodeStart && episodioAlvo <= ctx.range.episodeEnd;
  }

  private episodioAbsolutoConfereComAlvo(
    ctx: ContextoArquivo,
    temporadaAlvo: number,
    episodioAlvo: number,
    seasonEpisodeCounts: Record<number, number>
  ): boolean {
    const range = ctx.range;
    if (!range || range.episodeStart === 0) return false;
    // Só vale quando NEM arquivo NEM pasta declaram temporada.
    if (ctx.rangeTemporada !== null) return false;
    if (!seasonEpisodeCounts[temporadaAlvo]) return false;
    if (episodioAlvo > seasonEpisodeCounts[temporadaAlvo]) return false;

    // Soma os episódios das temporadas ANTERIORES à alvo (ignora S00/specials).
    let offset = 0;
    const temporadas = Object.keys(seasonEpisodeCounts).map(Number).sort(compararNumeros);
    for (const s of temporadas) {
      if (s <= 0 || s >= temporadaAlvo) continue;
      offset += seasonEpisodeCounts[s];
    }

    const absoluto = offset + episodioAlvo;
    return absoluto >= range.episodeStart && absoluto <= range.episodeEnd;
  }

  //  Contexto do caminho — split ÚNICO
  private resolverContexto(caminhoCompleto: string): ContextoArquivo {
    const partes = caminhoCompleto.split(/[\\/]/).filter(p => p.length > 0);
    const nomeArquivo = partes.length > 0 ? partes[partes.length - 1] : caminhoCompleto;

    const range = extrairRangeEpisodios(nomeArquivo);

    const rangeTemporada = range && range.seasonStart > 0
      ? range
      : this.extrairRangeTemporadaDasPartes(partes);

    return { nomeArquivo, range, rangeTemporada };
  }

  // Sobe da pasta mais próxima do arquivo até a raiz e devolve o primeiro
  // range que declara temporada. Recebe as partes já splittadas.
  private extrairRangeTemporadaDasPartes(partes: string[]): EpisodeRange | null {
    // partes.length >= 2: precisa de pelo menos 1 pasta acima do arquivo.
    // Se length === 1, o for começa em i = -1 e não itera (retorna null).
    for (let i = partes.length - 2; i >= 0; i--) {
      const rangePasta = extrairRangeEpisodios(partes[i]);
      if (rangePasta && rangePasta.seasonStart > 0) {
        return rangePasta;
      }
    }
    return null;
  }


  //  Utilitários de título (inalterados — fora do escopo de delegação)


  extractEpisodeInfo(filename: string): EpisodeInfo {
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

  extractSeasonFromTitle(title: string): number | null {
    const range = extrairRangeEpisodios(title);
    if (range && range.seasonStart > 0) {
      return range.seasonStart;
    }
    return null;
  }

  temIndicadorTemporada(titulo: string): boolean {
    const range = extrairRangeEpisodios(titulo);
    if (range && range.seasonStart > 0) {
      return true;
    }

    const lower = normalizarTexto(titulo);
    return /temporada|season|\btemp\b|\btodas as temporadas\b/i.test(lower);
  }

  temIndicadorEpisodio(titulo: string): boolean {
    const range = extrairRangeEpisodios(titulo);
    if (range && range.episodeStart > 0) {
      return true;
    }

    const lower = normalizarTexto(titulo);
    return /epis[oó]dio|\be\d{1,3}\b|episode/i.test(lower);
  }

  ehPackTemporadaCompleta(titulo: string): boolean {
    return this.temIndicadorTemporada(titulo) && !this.temIndicadorEpisodio(titulo);
  }

  temMultiplosEpisodios(titulo: string): { temMultiplos: boolean; episodioInicio?: number; episodioFim?: number } {
    const range = extrairRangeEpisodios(titulo);
    if (range && range.episodeStart > 0 && range.episodeEnd > range.episodeStart) {
      return { temMultiplos: true, episodioInicio: range.episodeStart, episodioFim: range.episodeEnd };
    }
    return { temMultiplos: false };
  }

  episodioEhCompativel(
    tituloTorrent: string,
    episodioTorrent: number | undefined,
    episodioAlvo: number,
    temporadaAlvo: number
  ): { compativel: boolean; motivo: string } {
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


  //  Helpers de arquivo


  private ehArquivoDeVideo(caminho: string): boolean {
    const lower = caminho.toLowerCase();
    for (const ext of this.extensoesVideo) {
      if (lower.endsWith(ext)) return true;
    }
    return false;
  }
}