import { Stream, StreamRequest } from '../types/index.js';
import { analisarMagnet, gerarUrlResolve } from '../magnet/magnetHelper.js';
import { QualityDetector } from '../lib/qualityDetector.js';
import { Logger } from '../utils/logger.js';

const VIDEO_EXT_REGEX = /\.(mkv|mp4|avi|mov|wmv|flv|webm|m4v|mpg|mpeg|m2ts|ts)$/i;
const RELEASE_GROUP_SUFFIX_REGEX = /(-[A-Za-z0-9]{2,20})$/;

export class StreamFormatter {
  private readonly logger: Logger;
  private readonly qualityDetector: QualityDetector;

  private static instance: StreamFormatter;

  public static getInstance(): StreamFormatter {
    if (!StreamFormatter.instance) {
      StreamFormatter.instance = new StreamFormatter();
    }
    return StreamFormatter.instance;
  }

  constructor() {
    this.logger = new Logger('StreamFormatter');
    this.qualityDetector = QualityDetector.getInstance();
  }

  //  API PÚBLICA

  async createMultipleQualityStreams(
    torrent: any,
    request: StreamRequest,
    directLink: string | null,
    type: 'movie' | 'series',
    season?: number,
    episode?: number,
    isAvailableOnRD: boolean = false,
    fileIdx?: number,
    titles?: string[],
    imdbId?: string
  ): Promise<Stream[]> {
    const imdbIdFinal = imdbId ?? request.imdbId ?? this.extrairImdbIdDoRequest(request);
    return this.criarStreamsMultiplasQualidades(
      torrent, request, directLink, type,
      season, episode, isAvailableOnRD, fileIdx, titles, imdbIdFinal
    );
  }

  sortStreamsByQuality(streams: Stream[]): Stream[] {
    return this.ordenarStreamsPorQualidade(streams);
  }

  //  HELPERS DE EXTRAÇÃO

  private extrairImdbIdDoRequest(request: StreamRequest): string | undefined {
    if (request.imdbId) return request.imdbId;
    const match = request.id?.match(/^(tt\d+)/);
    return match ? match[1] : undefined;
  }

  //  NORMALIZAÇÃO DE QUALIDADE (compatível com AIOStreams RESOLUTIONS)

  private normalizarQualidade(qualidade: string): string {
    const q = (qualidade || '').trim();
    const lower = q.toLowerCase();
    if (!q || lower === 'desconhecido' || lower === 'unknown') return 'HD';
    if (lower === '4k' || lower === 'uhd' || lower === '2160p' || lower === '2160') return '2160p';
    if (lower === '2k' || lower === '1440p' || lower === '1440') return '1440p';
    if (lower === 'fhd' || lower === 'full hd' || lower === 'fullhd' || lower === '1080p' || lower === '1080') return '1080p';
    if (lower === '720p' || lower === '720') return '720p';
    if (lower === 'sd' || lower === '480p' || lower === '480') return '480p';
    if (lower === '360p' || lower === '360') return '360p';
    return q;
  }

  //  FORMATAÇÃO DE IDIOMA

  private formatarIdioma(idioma: string): string {
    if (!idioma || typeof idioma !== 'string') return 'PT-BR';

    const normalizado = idioma
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .trim();

    const invalidos = ['desconhecido', 'unknown', 'undefined', 'null', 'n/a', 'na', ''];
    if (invalidos.includes(normalizado)) return 'PT-BR';

    const mapa: Record<string, string> = {
      'pt-br': 'PT-BR',
      'pt': 'PT-BR',
      'portugues': 'PT-BR',
      'portuguese': 'PT-BR',
      'brazilian': 'PT-BR',
      'dublado': 'PT-BR',
      'dublada': 'PT-BR',
      'nacional': 'PT-BR',

      'en': 'EN',
      'english': 'EN',
      'eng': 'EN',
      'legendado': 'Leg',
      'legendada': 'Leg',
      'leg': 'Leg',
      'subtitled': 'Leg',

      'dual': 'Dual',
      'dual audio': 'Dual',
      'dualaudio': 'Dual',

      'multi': 'Multi',
      'multilanguage': 'Multi',

      'es': 'ES',
      'esp': 'ES',
      'espanhol': 'ES',
      'espanol': 'ES',
      'spanish': 'ES',

      'fr': 'FR',
      'frances': 'FR',
      'french': 'FR',
    };

    if (mapa[normalizado]) return mapa[normalizado];

    for (const [chave, valor] of Object.entries(mapa)) {
      const escaped = chave.replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&');
      const regex = new RegExp(`(^|\\s)${escaped}(\\s|$)`);
      if (regex.test(normalizado)) return valor;
    }

    return 'PT-BR';
  }

  /**
   * Converte o idioma normalizado em bandeiras reconhecidas nativamente pelo
   * AIOStreams (`convertFlagToLanguage`), sem usar o emoji 🌐 (que o AIOStreams
   * interpreta como prefixo de indexer).
   */
  private formatarBandeirasIdioma(idiomaNormalizado: string): string {
    switch (idiomaNormalizado) {
      case 'Dual':
        return '🇧🇷 / 🇬🇧';
      case 'Multi':
        return '🇧🇷 Multi';
      case 'EN':
      case 'Leg':
        return '🇬🇧';
      case 'ES':
        return '🇪🇸';
      case 'FR':
        return '🇫🇷';
      case 'PT-BR':
      default:
        return '🇧🇷';
    }
  }

  //  FORMATAÇÃO E CONVERSÃO DE TAMANHO (suporta vírgula decimal PT-BR e BIGINT)

  private tamanhoParaBytes(
    size: string | number | undefined | null,
    sizeInBytesFallback?: number
  ): number | undefined {
    if (size !== undefined && size !== null && size !== '') {
      if (typeof size === 'number') {
        if (Number.isFinite(size) && size > 0) return Math.round(size);
      } else if (typeof size === 'string') {
        const limpo = size.trim();
        if (!/^(n\/a|na|desconhecido|unknown|tamanho)/i.test(limpo)) {
          const match = limpo.match(/(\d+(?:[.,]\d+)?)\s*(TB|TiB|GB|GiB|G|MB|MiB|M|KB|KiB|K|B)\b/i);
          if (match) {
            const valor = parseFloat(match[1].replace(',', '.'));
            const unidade = match[2].toUpperCase();
            if (Number.isFinite(valor) && valor > 0) {
              if (unidade === 'TB' || unidade === 'TIB') return Math.round(valor * 1024 ** 4);
              if (unidade === 'GB' || unidade === 'GIB' || unidade === 'G') return Math.round(valor * 1024 ** 3);
              if (unidade === 'MB' || unidade === 'MIB' || unidade === 'M') return Math.round(valor * 1024 ** 2);
              if (unidade === 'KB' || unidade === 'KIB' || unidade === 'K') return Math.round(valor * 1024);
              return Math.round(valor);
            }
          }
          const num = Number(limpo);
          if (Number.isFinite(num) && num > 0) return Math.round(num);
        }
      }
    }

    // Só usa sizeInBytes se for positivo e o campo size não estiver explicitamente vazio/N/A
    if (
      typeof sizeInBytesFallback === 'number' &&
      Number.isFinite(sizeInBytesFallback) &&
      sizeInBytesFallback > 0 &&
      typeof size === 'string' &&
      !/^(n\/a|na|tamanho)/i.test(size.trim())
    ) {
      return Math.round(sizeInBytesFallback);
    }

    return undefined;
  }

  private formatarTamanho(
    size: string | number | undefined | null,
    sizeBytes?: number
  ): string | null {
    if (typeof sizeBytes === 'number' && Number.isFinite(sizeBytes) && sizeBytes > 0) {
      return this.bytesParaHumano(sizeBytes);
    }

    if (size === undefined || size === null || size === '') return null;

    if (typeof size === 'string') {
      const limpo = size.trim();
      const match = limpo.match(/(\d+(?:[.,]\d+)?)\s*(TB|GB|MB|KB)\b/i);
      if (match) {
        const valor = parseFloat(match[1].replace(',', '.'));
        if (Number.isFinite(valor) && valor > 0) {
          return `${valor.toFixed(2)} ${match[2].toUpperCase()}`;
        }
      }
      const num = Number(limpo);
      if (!Number.isFinite(num) || num <= 0) return null;
      return this.bytesParaHumano(num);
    }

    if (typeof size === 'number' && size > 0) {
      return this.bytesParaHumano(size);
    }

    return null;
  }

  private bytesParaHumano(bytes: number): string {
    if (bytes >= 1024 ** 4) return `${(bytes / 1024 ** 4).toFixed(2)} TB`;
    if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
    if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(2)} MB`;
    if (bytes >= 1024) return `${(bytes / 1024).toFixed(2)} KB`;
    return `${bytes} B`;
  }

  //  NORMALIZAÇÃO DO NOME DE RELEASE PARA PARSING NO AIOSTREAMS

  private inserirTokenAntesDoGrupo(nome: string, token: string): string {
    let base = nome.trim();
    let ext = '';
    const extMatch = base.match(VIDEO_EXT_REGEX);
    if (extMatch) {
      ext = extMatch[0];
      base = base.slice(0, -ext.length);
    }

    let grupo = '';
    const grupoMatch = base.match(RELEASE_GROUP_SUFFIX_REGEX);
    if (grupoMatch) {
      grupo = grupoMatch[1];
      base = base.slice(0, -grupo.length).trimEnd();
    }

    const separador = /\./.test(base) && !/\s/.test(base) ? '.' : ' ';
    const tokenNormalizado = separador === '.' ? token.replace(/\s+/g, '.') : token;
    return `${base}${separador}${tokenNormalizado}${grupo}${ext}`;
  }

  private prepararNomeRelease(
    tituloFonte: string,
    qualidade: string,
    idiomaNormalizado: string
  ): string {
    let nome = (tituloFonte || 'Video').replace(/\s+/g, ' ').trim();

    // Remove acento de "Dual Áudio" para que a regex ASCII do AIOStreams (dual[ .-_]?audio) dê match
    nome = nome.replace(/\bdual[\s._-]*[áa]udio\b/gi, 'Dual Audio');

    // Se o idioma detectado é Dual, garante token "Dual Audio" reconhecido pelo AIOStreams
    if (idiomaNormalizado === 'Dual') {
      if (!/\bdual[\s._-]*(audio|lang(uage)?|flac|ac3|aac2?)\b/i.test(nome)) {
        if (/\bdual\b/i.test(nome)) {
          nome = nome.replace(/\bdual\b/i, 'Dual Audio');
        } else {
          nome = this.inserirTokenAntesDoGrupo(nome, 'Dual Audio');
        }
      }
    } else if (idiomaNormalizado === 'Multi' && !/\bmulti\b/i.test(nome)) {
      nome = this.inserirTokenAntesDoGrupo(nome, 'Multi');
    }

    // Garante resolução explícita no filename quando o release não traz uma
    const resolucaoExplicita = /^(2160p|1440p|1080p|720p|576p|480p|360p)$/i.test(qualidade);
    if (resolucaoExplicita) {
      const jaTemResolucao =
        qualidade === '2160p'
          ? /\b(2160p?|4k|uhd)\b/i.test(nome)
          : new RegExp(`\\b${qualidade}\\b`, 'i').test(nome);
      if (!jaTemResolucao) {
        nome = this.inserirTokenAntesDoGrupo(nome, qualidade);
      }
    }

    return nome;
  }

  //  MONTAGEM DA DESCRIÇÃO (padrão compatível com AIOStreams StreamParser)

  private formatTitleCorreto(
    releaseDisplay: string,
    seeds: number,
    sizeFormatado: string | null,
    idiomaNormalizado: string,
    provider: string
  ): string {
    const linhas: string[] = [releaseDisplay.trim()];

    const linhaInfos: string[] = [];
    if (seeds > 0) linhaInfos.push(`👤 ${seeds}`);
    if (sizeFormatado) linhaInfos.push(`💾 ${sizeFormatado}`);
    if (provider) linhaInfos.push(`⚙️ ${provider}`);

    if (linhaInfos.length > 0) {
      linhas.push(linhaInfos.join(' '));
    }

    linhas.push(this.formatarBandeirasIdioma(idiomaNormalizado));

    return linhas.join('\n');
  }

  private sanitizarNomeArquivo(nomeArquivo: string, garantirExtensao = false): string {
    const limpo = nomeArquivo
      .replace(/[<>:"/\\|?*]/g, '_')
      .trim()
      .substring(0, garantirExtensao ? 250 : 255);

    if (garantirExtensao && !VIDEO_EXT_REGEX.test(limpo)) {
      return `${limpo}.mkv`;
    }
    return limpo;
  }

  private montarBehaviorHints(
    tipo: 'movie' | 'series' | undefined,
    qualidade: string,
    releaseFilename: string,
    meta: {
      videoSize?: number;
      seeders?: number;
      indexer?: string;
    },
    extras?: any
  ): any {
    const hints: any = {
      notWebReady: false,
      bingeGroup: `brasilrd-${tipo || 'movie'}-${qualidade}`,
      filename: this.sanitizarNomeArquivo(releaseFilename, true),
      streamQuality: qualidade,
      preferredAudioLanguage: 'por',
      service: 'torbox',
      cached: false,
      ...extras,
    };

    if (meta.videoSize && meta.videoSize > 0) {
      hints.videoSize = meta.videoSize;
    }
    if (meta.seeders !== undefined && meta.seeders > 0) {
      hints.seeders = Math.round(meta.seeders);
    }
    if (meta.indexer && meta.indexer.trim().length > 0) {
      hints.indexer = meta.indexer.trim();
    }

    return hints;
  }

  //  CRIAÇÃO DE STREAMS

  private async criarStreamsMultiplasQualidades(
    torrent: any,
    request: StreamRequest,
    linkDireto: string | null,
    tipo: 'movie' | 'series',
    temporada?: number,
    episodio?: number,
    disponivelNoRD: boolean = false,
    fileIdx?: number,
    titles?: string[],
    imdbId?: string
  ): Promise<Stream[]> {
    // R9: parseia o magnet uma única vez — serve pra extrair dn= e infoHash sem repetir chamada.
    const dadosMagnet = torrent.magnet
      ? await analisarMagnet(torrent.magnet).catch(() => null)
      : null;

    // Prioridade do título fonte: canonicalName do scraper (Catalog) > dn= do magnet (DB) > title do banco.
    // Não concatenamos htmlTitle aqui porque títulos de posts BR costumam listar múltiplas resoluções
    // (ex: "720p | 1080p | 2160p 4K"), o que confunde o parser de filename do AIOStreams.
    const tituloFonte = (torrent.canonicalName || dadosMagnet?.nome || torrent.title || 'Video').trim();

    const qualidades = this.determinarQualidades(torrent, tituloFonte);
    const fileIdxParaStream = fileIdx ?? 0;

    // Metadados comuns extraídos uma única vez.
    const seeds = Number(torrent.seeders) > 0 ? Math.round(Number(torrent.seeders)) : 0;
    const tamanho: string | number | undefined = torrent.size;
    const tamanhoBytes = this.tamanhoParaBytes(tamanho, torrent.sizeInBytes);
    const idiomaBruto = torrent.language || 'PT-BR';

    const streams: Stream[] = [];
    for (const qualidade of qualidades) {
      const stream = (disponivelNoRD && linkDireto)
        ? await this.criarStreamDireto({
          tituloFonte,
          linkDireto,
          qualidade,
          tipo,
          temporada,
          episodio,
          fileIdx: fileIdxParaStream,
          seeds,
          tamanho,
          tamanhoBytes,
          idiomaBruto,
          provider: torrent.provider || 'Torbox',
        })
        : await this.criarStreamLazy({
          tituloFonte,
          magnet: torrent.magnet,
          apiKey: request.apiKey!,
          provider: torrent.provider || 'Torrent',
          qualidade,
          tipo,
          temporada,
          episodio,
          fileIdx: fileIdxParaStream,
          titles,
          imdbId,
          seeds,
          tamanho,
          tamanhoBytes,
          idiomaBruto,
          requestId: request.id,
          dadosMagnet,
        });
      streams.push(stream);
    }

    return streams;
  }

  private determinarQualidades(torrent: any, tituloFonte: string): string[] {
    if (torrent.quality && torrent.quality !== 'HD' && torrent.quality !== 'Desconhecido') {
      return [this.normalizarQualidade(torrent.quality)];
    }
    const todas = this.qualityDetector.extractAllQualities(tituloFonte);
    return todas.length > 0 ? todas.map(q => this.normalizarQualidade(q)) : ['HD'];
  }

  // ── Criação do stream (caminho lazy) ────────────────────────────

  private async criarStreamLazy(params: {
    tituloFonte: string;
    magnet: string;
    apiKey: string;
    provider: string;
    qualidade: string;
    tipo?: 'movie' | 'series';
    temporada?: number;
    episodio?: number;
    fileIdx: number;
    titles?: string[];
    imdbId?: string;
    seeds: number;
    tamanho?: string | number;
    tamanhoBytes?: number;
    idiomaBruto: string;
    requestId: string;
    dadosMagnet?: { nome: string | null; infoHash: string } | null;
  }): Promise<Stream> {
    const {
      tituloFonte, magnet, apiKey, provider, qualidade,
      tipo, temporada, episodio, fileIdx, titles, imdbId,
      seeds, tamanho, tamanhoBytes, idiomaBruto, requestId, dadosMagnet,
    } = params;

    const dados = dadosMagnet ?? await analisarMagnet(magnet).catch(() => null);
    const magnetHash = dados?.infoHash;

    const qualidadeReal = this.normalizarQualidade(
      this.determinarQualidadeReal(qualidade, dados?.nome)
    );
    const idiomaNormalizado = this.formatarIdioma(idiomaBruto);
    const releaseName = this.prepararNomeRelease(tituloFonte, qualidadeReal, idiomaNormalizado);
    const sizeFormatado = this.formatarTamanho(tamanho, tamanhoBytes);

    const tituloFinal = this.formatTitleCorreto(
      releaseName, seeds, sizeFormatado, idiomaNormalizado, provider
    );

    let resolveUrl = '';
    try {
      const filename = this.sanitizarNomeArquivo(releaseName, true);
      resolveUrl = await gerarUrlResolve(
        magnet, apiKey, filename, fileIdx,
        tipo, temporada, episodio, qualidadeReal,
        magnetHash, titles, imdbId
      );
    } catch (error) {
      this.logger.error('ERRO_GERAR_URL_LAZY', {
        requestId,
        error: error instanceof Error ? error.message : 'Erro desconhecido',
      });
    }

    const stream: Stream = {
      name: `BrasilRD\n${qualidadeReal}`,
      description: tituloFinal,
      title: tituloFinal,
      fileIdx,
    };

    if (resolveUrl) stream.url = resolveUrl;
    else stream.infoHash = magnetHash || undefined;

    stream.behaviorHints = this.montarBehaviorHints(
      tipo,
      qualidadeReal,
      releaseName,
      {
        videoSize: tamanhoBytes,
        seeders: seeds,
        indexer: provider,
      },
      { bingeGroup: `brasilrd-${requestId}-${qualidadeReal}` }
    );

    return stream;
  }

  // ── Criação do stream (caminho direto) ──────────────────────────

  private async criarStreamDireto(params: {
    tituloFonte: string;
    linkDireto: string;
    qualidade: string;
    tipo?: 'movie' | 'series';
    temporada?: number;
    episodio?: number;
    fileIdx: number;
    seeds: number;
    tamanho?: string | number;
    tamanhoBytes?: number;
    idiomaBruto: string;
    provider: string;
  }): Promise<Stream> {
    const {
      tituloFonte, linkDireto, qualidade,
      tipo, fileIdx, seeds, tamanho, tamanhoBytes, idiomaBruto, provider,
    } = params;

    const qualidadeReal = this.normalizarQualidade(qualidade);
    const idiomaNormalizado = this.formatarIdioma(idiomaBruto);
    const releaseName = this.prepararNomeRelease(tituloFonte, qualidadeReal, idiomaNormalizado);
    const sizeFormatado = this.formatarTamanho(tamanho, tamanhoBytes);

    const tituloFinal = this.formatTitleCorreto(
      releaseName, seeds, sizeFormatado, idiomaNormalizado, provider
    );

    const stream: Stream = {
      name: `BrasilRD\n${qualidadeReal}`,
      description: tituloFinal,
      title: tituloFinal,
      infoHash: (await analisarMagnet(linkDireto))?.infoHash || undefined,
      fileIdx,
      url: linkDireto,
    };

    stream.behaviorHints = this.montarBehaviorHints(
      tipo,
      qualidadeReal,
      releaseName,
      {
        videoSize: tamanhoBytes,
        seeders: seeds,
        indexer: provider,
      },
      { cached: true }
    );

    return stream;
  }

  // A qualidade do scraper é soberana. Só cai pro dn/nome do magnet quando o scraper não trouxe qualidade real.
  private determinarQualidadeReal(qualidadeScraper: string, nomeMagnet?: string | null): string {
    const scraperTemQualidadeReal =
      !!qualidadeScraper &&
      qualidadeScraper !== 'HD' &&
      qualidadeScraper !== 'Desconhecido' &&
      this.qualityDetector.isValidQuality(qualidadeScraper);

    if (scraperTemQualidadeReal) {
      return qualidadeScraper;
    }

    if (nomeMagnet) {
      const qualidadeDoMagnet = this.qualityDetector.extractQualityFromFilename(nomeMagnet);
      if (qualidadeDoMagnet && qualidadeDoMagnet !== 'HD' && qualidadeDoMagnet !== 'Desconhecido') {
        this.logger.debug(
          `Qualidade do magnet (${qualidadeDoMagnet}) usada porque o scraper não trouxe qualidade real (${qualidadeScraper || 'vazio'})`
        );
        return qualidadeDoMagnet;
      }
    }

    return qualidadeScraper || 'HD';
  }

  //  ORDENAÇÃO

  private ordenarStreamsPorQualidade(streams: Stream[]): Stream[] {
    return streams.sort((a, b) => {
      const tierA = this.getTier(a);
      const tierB = this.getTier(b);
      if (tierA !== tierB) return tierA - tierB;

      const cachedA = a.behaviorHints?.cached === true ? 1 : 0;
      const cachedB = b.behaviorHints?.cached === true ? 1 : 0;
      if (cachedA !== cachedB) return cachedB - cachedA;

      const seedsA = this.extrairSeeds(a);
      const seedsB = this.extrairSeeds(b);
      if (seedsA !== seedsB) return seedsB - seedsA;

      const sizeA = this.extrairTamanhoEmGB(a);
      const sizeB = this.extrairTamanhoEmGB(b);
      if (sizeA !== sizeB) return sizeB - sizeA;

      return (a.description || a.title || '').localeCompare(b.description || b.title || '');
    });
  }

  private getTier(s: Stream): number {
    const q = (s.behaviorHints?.streamQuality || '').toLowerCase();
    if (q) {
      const normalized = this.qualityDetector.extractBestQuality(q);
      if (normalized && normalized !== 'unknown') {
        return this.qualityDetector.getQualityOrder(normalized);
      }
    }
    const match = (s.name || '').match(/\b(\d{3,4}p|4k|uhd|hd|sd)\b/i);
    if (match) {
      const normalized = this.qualityDetector.extractBestQuality(match[1]);
      if (normalized && normalized !== 'unknown') {
        return this.qualityDetector.getQualityOrder(normalized);
      }
    }
    return this.qualityDetector.getQualityOrder('HD');
  }

  private extrairSeeds(s: Stream): number {
    if (typeof s.behaviorHints?.seeders === 'number' && s.behaviorHints.seeders >= 0) {
      return s.behaviorHints.seeders;
    }
    const t = s.description || s.title || '';
    const m1 = t.match(/[👥👤🔗]\s*(\d+)/u);
    if (m1) return parseInt(m1[1], 10);
    const m2 = t.match(/(\d+)\s*seeds?/i);
    if (m2) return parseInt(m2[1], 10);
    return 0;
  }

  private extrairTamanhoEmGB(s: Stream): number {
    if (typeof s.behaviorHints?.videoSize === 'number' && s.behaviorHints.videoSize > 0) {
      return s.behaviorHints.videoSize / 1024 ** 3;
    }
    const text = s.description || s.title || '';
    const match = text.match(/💾\s*([\d.]+)\s*(TB|GB|MB)/i);
    if (match) {
      const value = parseFloat(match[1]);
      const unit = match[2].toUpperCase();
      if (unit === 'TB') return value * 1024;
      if (unit === 'MB') return value / 1024;
      return value;
    }
    return 0;
  }
}
