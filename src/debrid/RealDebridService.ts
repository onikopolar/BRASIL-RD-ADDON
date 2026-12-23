import axios, { AxiosInstance, AxiosResponse, AxiosError } from 'axios';
import { config } from '../config/index.js';
import { Logger } from '../utils/logger.js';
import { TorboxTorrentInfo, TorboxFile } from '../types/index.js';
import { StaticResponseService, StaticResponse } from '../stream/StaticResponseService.js';
import { StreamStatusException } from '../stream/StreamStatusException.js';
import { EpisodeMatcher, EXTENSOES_VIDEO } from '../titulos/episodeMatcher.js';
import { analisarMagnet } from '../magnet/magnetHelper.js';
import { normalizarTexto, extrairAno, extrairRangeEpisodios, temporadaAlvoNoRange } from '../titulos/TechnicalWords.js';
import { QualityDetector } from '../lib/qualityDetector.js';
import { SimilarityCalculator } from '../titulos/SimilarityCalculator.js';

interface TorboxError {
  error?: string;
  detail?: string;
}

interface TorboxCreateTorrentResponse {
  data?: {
    torrent_id?: number;
    id?: number;
    hash?: string;
    queued_id?: number;
  };
  torrent_id?: number;
  id?: number;
  hash?: string;
}

interface TorboxListResponse {
  data?: TorboxTorrentInfo[];
  success?: boolean;
}

interface TorboxHashInfoResponse {
  data?: {
    hash?: string;
    name?: string;
    seeds?: number;
    peers?: number;
    size?: number;
  };
  success?: boolean;
}

// Erro customizado que carrega metadados pra classificação no retryableRequest.
// Evita depender do shape do AxiosError depois do interceptor transformar o erro.
interface TorboxClassifiedError extends Error {
  nonRetryable?: boolean;
  httpStatus?: number;
}

export class TorboxService {
  private static instance: TorboxService | null = null;

  private readonly logger: Logger;
  private readonly maxRetries: number = 3;
  private readonly baseDelay: number = 1000;
  private static queuedTorrentCache = new Map<string, string>();
  private readonly videoExtensions: readonly string[] = EXTENSOES_VIDEO;
  private staticResponseService: StaticResponseService;
  private readonly episodeMatcher = EpisodeMatcher.getInstance();
  private readonly qualityDetector = QualityDetector.getInstance();
  private readonly similarity = SimilarityCalculator.getInstance();

  private titleCache = new Map<string, string[]>();

  public static getInstance(baseUrl?: string): TorboxService {
    if (!TorboxService.instance) {
      TorboxService.instance = new TorboxService(baseUrl);
    } else if (baseUrl) {
      TorboxService.instance.staticResponseService.setBaseUrl(baseUrl);
    }
    return TorboxService.instance;
  }

  constructor(baseUrl?: string) {
    this.logger = new Logger('TorboxService');
    this.staticResponseService = new StaticResponseService(baseUrl);
  }

  public setStaticResponseBaseUrl(baseUrl: string): void {
    this.staticResponseService.setBaseUrl(baseUrl);
  }

  public setTitlesForHash(infoHash: string, titles: string[]): void {
    if (infoHash && titles.length > 0) {
      const uniqueTitles = Array.from(new Set(titles));
      this.titleCache.set(infoHash.toLowerCase(), uniqueTitles);
      this.logger.debug('Títulos registrados para seleção de arquivo', {
        infoHash: infoHash.toLowerCase(),
        count: uniqueTitles.length,
        amostra: uniqueTitles.slice(0, 3),
      });
    }
  }

  private createHttpClient(apiKey: string): AxiosInstance {
    if (!apiKey || apiKey.trim().length === 0) {
      throw new Error('Torbox API Key is required');
    }

    const client = axios.create({
      baseURL: config.torbox.baseUrl,
      timeout: config.torbox.timeout || 30000,
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json'
      }
    });

    client.interceptors.response.use(
      response => response,
      (error: AxiosError) => {
        const errorData = error.response?.data as TorboxError;
        const status = error.response?.status;
        const errorMessage = errorData?.detail || errorData?.error || error.message;

        if (status === 503) {
          throw new StreamStatusException(
            StaticResponse.FAILED_DOWNLOAD, 'error', undefined,
            'Torbox indisponível no momento'
          );
        }

        // 401/403 são permanentes — marca nonRetryable pra não gastar 3 tentativas.
        if (status === 401 || status === 403) {
          const authErr = new Error('Torbox authentication failed: Invalid or expired API token') as TorboxClassifiedError;
          authErr.nonRetryable = true;
          authErr.httpStatus = status;
          throw authErr;
        }

        const genericErr = new Error(`Torbox API Error (${status}): ${errorMessage}`) as TorboxClassifiedError;
        genericErr.httpStatus = status;
        // Preserva o response original pra quem for ler o status downstream.
        (genericErr as any).response = error.response;
        throw genericErr;
      }
    );

    return client;
  }

  async addMagnet(magnetLink: string, apiKey: string): Promise<string> {
    this.validateMagnetLink(magnetLink);
    const client = this.createHttpClient(apiKey);

    const dadosMagnet = await analisarMagnet(magnetLink);
    const hash = dadosMagnet?.infoHash?.toLowerCase() || 'unknown';
    const nome = dadosMagnet?.nome || this.titleCache.get(hash)?.[0] || '';

    this.logger.debug('addMagnet: início', { magnetHash: hash, nome });

    try {
      const body = new URLSearchParams();
      body.append('magnet', magnetLink);

      if (nome) {
        body.append('name', nome);
      }

      const response = await this.retryableRequest<TorboxCreateTorrentResponse>(
        () => client.post('/torrents/createtorrent', body.toString(), {
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' }
        }),
        'addMagnet'
      );

      const torrentId = response.data?.torrent_id
        || response.data?.id
        || response.data?.data?.torrent_id
        || response.data?.data?.id
        || response.data?.data?.queued_id;

      this.logger.debug('addMagnet: resposta recebida', { responseData: response.data, torrentId });

      if (torrentId) {
        if (hash !== 'unknown') {
          TorboxService.queuedTorrentCache.set(hash, String(torrentId));
        }

        this.logger.info('Magnet adicionado ao Torbox', {
          torrentId,
          magnetHash: hash,
          nomeMagnet: nome?.substring(0, 80) || 'N/A',
          campoEncontrado: response.data?.torrent_id ? 'torrent_id' :
            response.data?.id ? 'id' :
              response.data?.data?.torrent_id ? 'data.torrent_id' :
                response.data?.data?.id ? 'data.id' : 'data.queued_id'
        });

        return String(torrentId);
      }

      throw new Error('Formato de resposta inválido do createtorrent: ' + JSON.stringify(response.data));
    } catch (error) {
      if (error instanceof StreamStatusException) throw error;

      const msg = error instanceof Error ? error.message : '';
      if (/already queued/i.test(msg)) {
        const cachedId = hash !== 'unknown' ? TorboxService.queuedTorrentCache.get(hash) : undefined;
        if (cachedId) {
          this.logger.info('Magnet já na fila, usando ID cacheado', {
            torrentId: cachedId,
            magnetHash: hash?.substring(0, 16),
          });
          return cachedId;
        }
      }

      this.logger.error('Falha ao adicionar magnet ao Torbox', {
        error: msg || 'Erro',
        magnetHash: hash,
      });
      throw error;
    }
  }

  async getTorrentInfo(torrentId: string, apiKey: string): Promise<TorboxTorrentInfo> {
    this.validateTorrentId(torrentId);
    const client = this.createHttpClient(apiKey);
    this.logger.debug('getTorrentInfo: início', { torrentId });

    try {
      const response = await this.retryableRequest<TorboxListResponse>(
        () => client.get('/torrents/mylist', { params: { id: torrentId } }),
        'getTorrentInfo'
      );

      const data = response.data?.data;
      if (data) {
        if (Array.isArray(data)) {
          if (data.length === 0) throw new Error('Torrent não encontrado no Torbox');
          this.logger.debug('getTorrentInfo: retornou array', {
            count: data.length,
            primeiroId: data[0]?.id,
            primeiroNome: data[0]?.name?.substring(0, 80),
            fileCount: data[0]?.files?.length,
          });
          return data[0];
        }
        this.logger.debug('getTorrentInfo: retornou objeto', {
          id: (data as TorboxTorrentInfo).id,
          name: (data as TorboxTorrentInfo).name?.substring(0, 80),
          download_state: (data as TorboxTorrentInfo).download_state,
          progress: (data as TorboxTorrentInfo).progress,
          fileCount: (data as TorboxTorrentInfo).files?.length,
        })
        return data as TorboxTorrentInfo;
      }
      throw new Error('Torrent não encontrado no Torbox');
    } catch (error) {
      if (error instanceof StreamStatusException) throw error;
      this.logger.error('Falha ao obter info do torrent', { torrentId, message: (error as Error).message });
      throw error;
    }
  }

  // Consulta o /torrents/torrentinfo pra pegar seeds reais de qualquer hash.
  // Retorna:
  //   number > 0 → seeds reais
  //   0          → Torbox respondeu OK mas sem metadata (vazio de verdade)
  //   null       → erro de rede/timeout (não é "vazio", retry na próxima)
  async getTorrentInfoByHash(hash: string, apiKey: string, timeoutSec = 10): Promise<number | null> {
    if (!hash || hash.length < 32) return null;
    const client = this.createHttpClient(apiKey);
    const startTime = Date.now();
    try {
      const response = await client.get<TorboxHashInfoResponse>('/torrents/torrentinfo', {
        params: { hash, timeout: timeoutSec, use_cache_lookup: true },
        timeout: (timeoutSec + 5) * 1000,
      });
      const seeds = Number(response.data?.data?.seeds);
      const durationMs = Date.now() - startTime;
      if (!Number.isFinite(seeds) || seeds < 0) {
        this.logger.debug('getTorrentInfoByHash: seeds inválidos na resposta', {
          hash: hash.substring(0, 16),
          rawSeeds: response.data?.data?.seeds,
          durationMs,
        });
        return 0;
      }
      this.logger.debug('getTorrentInfoByHash: seeds obtidos', {
        hash: hash.substring(0, 16),
        seeds,
        durationMs,
      });
      return seeds;
    } catch (error) {
      // Diferencia "Torbox não tem metadata" de "rede caiu".
      // 500/timeout interno do Torbox = metadata indisponível agora, mas ele respondeu.
      const httpStatus = (error as any)?.response?.status;
      const durationMs = Date.now() - startTime;

      if (httpStatus === 500) {
        this.logger.debug('getTorrentInfoByHash: metadata indisponível (500)', {
          hash: hash.substring(0, 16),
          durationMs,
        });
        return 0;
      }

      this.logger.debug('getTorrentInfoByHash: erro de rede, retorna null', {
        hash: hash.substring(0, 16),
        error: (error as Error).message,
        durationMs,
      });
      return null;
    }
  }

  async unrestrictLink(_link: string, _apiKey: string): Promise<string> {
    throw new Error('Torbox não suporta unrestrictLink. Use getStreamLinkForTorrent.');
  }

  buildStreamPermalink(torrentId: string | number, fileId: number, apiKey: string): string {
    const url = `https://api.torbox.app/v1/api/torrents/requestdl?token=${encodeURIComponent(apiKey)}&torrent_id=${torrentId}&file_id=${fileId}&redirect=true`;
    this.logger.debug('buildStreamPermalink', { torrentId, fileId, url });
    return url;
  }

  async getStreamLinkForTorrent(
    torrentId: string,
    apiKey: string,
    targetSeason?: number,
    targetEpisode?: number,
    targetQuality?: string,
    cachedInfo?: TorboxTorrentInfo,
    targetTitles?: string[],
    episodeTitles?: Array<{ episodeNumber: number; namePt?: string; nameEn?: string }> | null,
    seasonEpisodeCounts?: Record<number, number> | null
  ): Promise<string | null> {

    this.logger.info('getStreamLinkForTorrent: início', {
      torrentId, targetSeason, targetEpisode, targetQuality,
      hasCachedInfo: !!cachedInfo,
      targetTitles: targetTitles || 'não informado',
    });

    try {
      const info = cachedInfo || await this.getTorrentInfo(torrentId, apiKey);

      this.logger.debug('getStreamLinkForTorrent: informações do torrent', {
        hash: info.hash,
        name: info.name,
        download_state: info.download_state,
        progress: info.progress,
        fileCount: info.files?.length,
      });

      const staticResponse = this.staticResponseService.getResponseForTorboxStatus(info.download_state);
      if (staticResponse) {
        throw new StreamStatusException(
          staticResponse,
          info.download_state,
          Math.round(info.progress * 100),
          `Status: ${info.download_state}`
        );
      }

      if (!this.isReadyStatus(info.download_state)) {
        throw new StreamStatusException(
          StaticResponse.DOWNLOADING,
          info.download_state,
          Math.round(info.progress * 100),
          'Aguardando download'
        );
      }

      const files = info.files || [];
      const minSize = (targetSeason !== undefined) ? 5 * 1024 * 1024 : 10 * 1024 * 1024;

      const candidateFiles = files.filter(f =>
        this.videoExtensions.some(ext => f.name.toLowerCase().endsWith(ext)) &&
        f.size >= minSize
      );

      this.logger.debug('getStreamLinkForTorrent: filtro aplicado', {
        totalFiles: files.length,
        videoCandidates: candidateFiles.length,
        minSize,
      });

      // Títulos: recupera do cache se não vieram do caller.
      if (!targetTitles || targetTitles.length === 0) {
        const hash = info.hash?.toLowerCase();
        if (hash && this.titleCache.has(hash)) {
          targetTitles = this.titleCache.get(hash)!;
          this.logger.debug('getStreamLinkForTorrent: títulos recuperados do titleCache', {
            hash,
            targetTitles,
          });
        }
      } else {
        targetTitles = Array.from(new Set(targetTitles));
        this.logger.debug('getStreamLinkForTorrent: títulos normalizados', {
          count: targetTitles.length,
          amostra: targetTitles.slice(0, 3),
        });
      }

      const targetQs: string[] = targetQuality
        ? this.qualityDetector.expandQualityRange(targetQuality)
        : [];
      const checarQualidade = targetQs.length > 0 && !targetQs.includes('HD');

      // Título+ano só para FILME. Séries usam EpisodeMatcher (mais preciso).
      const titlesParaFiltro: string[] =
        targetSeason === undefined && targetTitles ? targetTitles : [];
      const precisaFiltroTitulo = titlesParaFiltro.length > 0;

      // Anos-alvo: delegado ao extrairAno (somenteFinal:true → ano de estreia no
      // FINAL do título, evita "2001: A Space Odyssey"). Pré-calculado fora do
      // loop — não depende do arquivo.
      const anosAlvo = new Set<number>();
      if (precisaFiltroTitulo) {
        for (const titulo of titlesParaFiltro) {
          for (const ano of extrairAno(titulo, { somenteFinal: true }) ?? []) {
            anosAlvo.add(ano);
          }
        }
      }

      // Agregador de rejeições — 1 log no fim em vez de N linhas DEBUG.
      const rejeicoes = { episodio: 0, qualidade: 0, titulo: 0, ano: 0 };

      let bestFile: TorboxFile | null = null;

      for (const f of candidateFiles) {
        // 1. Temporada/episódio (regex barato; corta packs antes de qualidade).
        if (targetSeason !== undefined) {
          const pertence = targetEpisode !== undefined
            ? this.episodeMatcher.arquivoPertenceAoEpisodioComTitulos(
              f.name,
              targetSeason,
              targetEpisode,
              episodeTitles,
              seasonEpisodeCounts
            )
            : this.episodeMatcher.arquivoPertenceATemporada(f.name, targetSeason);

          if (!pertence) {
            rejeicoes.episodio++;
            continue;
          }
        }

        // 2. Qualidade.
        if (checarQualidade) {
          const escritas = this.qualityDetector.extractAllQualities(f.name);
          const semResolucao = escritas.length === 1 && escritas[0] === 'HD';
          const ok = semResolucao || targetQs.some(q => escritas.includes(q));
          if (!ok) {
            rejeicoes.qualidade++;
            continue;
          }
        }

        // 3. Título + ano — SÓ filme.
        if (precisaFiltroTitulo) {
          // 3a. Título via compararPorTamanho (tokensAnoCache já remove anos).
          const comparacao = this.similarity.compararPorTamanho(
            titlesParaFiltro,
            f.name,
            false   // ehColecao: arquivo individual de filme não é coleção
          );

          if (!comparacao.aceita) {
            rejeicoes.titulo++;
            continue;
          }

          // dentro do loop, no bloco 3b (ano)
          if (anosAlvo.size > 0) {
            // Só o basename (arquivo), não o caminho completo — pastas de coleção carregam range de anos ("2012-2023") que contaminaria a checagem.
            const basename = f.name.split('/').pop() ?? f.name;
            const anosArquivo = extrairAno(basename) ?? [];

            if (anosArquivo.length > 0 && !anosArquivo.some(a => anosAlvo.has(a))) {
              rejeicoes.ano++;
              continue;
            }
          }
        }

        // 4. Entre os aprovados, o maior.
        if (!bestFile || f.size > bestFile.size) {
          bestFile = f;
        }
      }

      this.logger.info('Arquivo escolhido', {
        name: bestFile?.name,
        size: bestFile?.size,
        candidatos: candidateFiles.length,
        escolhidoId: bestFile?.id ?? null,
        rejeicoes,
      });

      if (!bestFile) {
        const amostra = candidateFiles.slice(0, 5).map(f => f.name);
        const extras: Record<string, unknown> = {
          candidateCount: candidateFiles.length,
          targetSeason,
          targetEpisode,
          targetQuality,
          rejeicoes,
          amostra,
          anosAlvo: anosAlvo.size > 0 ? [...anosAlvo] : undefined,
        };

        // Para séries: mostra o que o pack contém.
        if (targetSeason !== undefined && candidateFiles.length > 0) {
          const porTemporada: Record<number, number> = {};
          let semPadrao = 0;
          for (const f of candidateFiles) {
            const m = f.name.match(/\bS(\d{1,2})E\d{1,3}\b/i);
            if (m) {
              const s = parseInt(m[1], 10);
              porTemporada[s] = (porTemporada[s] || 0) + 1;
            } else {
              semPadrao++;
            }
          }
          extras.porTemporada = porTemporada;
          if (semPadrao > 0) extras.semPadraoSE = semPadrao;
        }

        this.logger.warn('Nenhum arquivo compatível encontrado', extras);

        if (targetSeason !== undefined && targetEpisode !== undefined) {
          throw new StreamStatusException(
            StaticResponse.FAILED_UNEXPECTED,
            info.download_state,
            100,
            `Nenhum arquivo do episódio ${targetSeason}x${targetEpisode} encontrado no torrent`
          );
        }
        throw new StreamStatusException(
          StaticResponse.FAILED_RAR,
          info.download_state,
          100,
          'Nenhum arquivo de vídeo encontrado'
        );
      }

      const link = this.buildStreamPermalink(torrentId, bestFile.id, apiKey);
      this.logger.info('Link de stream gerado', { torrentId, fileId: bestFile.id, link });
      return link;
    } catch (error) {
      if (error instanceof StreamStatusException) throw error;
      this.logger.error('Falha ao obter stream', {
        torrentId,
        error: (error as Error).message,
      });
      return null;
    }
  }

  async getTorrentFiles(torrentId: string, apiKey: string): Promise<TorboxFile[]> {
    this.logger.debug('getTorrentFiles: início', { torrentId });
    return (await this.getTorrentInfo(torrentId, apiKey)).files || [];
  }

  async findExistingTorrent(magnetHash: string, apiKey: string): Promise<TorboxTorrentInfo | null> {
    const client = this.createHttpClient(apiKey);
    this.logger.debug('findExistingTorrent: início', { magnetHash: magnetHash.substring(0, 16) });
    try {
      const response = await this.retryableRequest<TorboxListResponse>(
        () => client.get('/torrents/mylist'),
        'findExistingTorrent'
      );
      const list = response.data?.data || [];
      this.logger.debug('findExistingTorrent: lista recebida', { count: list.length });
      const t = list.find((torrent: TorboxTorrentInfo) =>
        torrent.hash?.toLowerCase() === magnetHash.toLowerCase()
      );
      if (t) this.logger.info('Torrent existente encontrado no Torbox', { id: t.id, status: t.download_state });
      else this.logger.debug('Torrent não encontrado na lista');
      return t || null;
    } catch (error) {
      if (error instanceof StreamStatusException) throw error;
      this.logger.error('Falha ao buscar torrent existente', { magnetHash: magnetHash.substring(0, 16), error: (error as Error).message });
      return null;
    }
  }

  // Fluxo: cache local → addMagnet (único jeito confiável de obter torrent_id) → getTorrentInfo.
  // Retorna info junto pra evitar segundo getTorrentInfo em quem consome.
  async processTorrent(magnetLink: string, apiKey: string): Promise<{
    added: boolean;
    ready: boolean;
    status: string;
    torrentId?: string;
    progress?: number;
    info?: TorboxTorrentInfo;
  }> {
    const hash = await this.extrairMagnetHash(magnetLink);
    const hashLower = hash.toLowerCase();
    this.logger.debug('processTorrent: início', { magnetHash: hashLower.substring(0, 16) });
    try {
      const cachedId = hash !== 'unknown' ? TorboxService.queuedTorrentCache.get(hashLower) : undefined;
      if (cachedId) {
        this.logger.debug('processTorrent: ID cacheado encontrado', { torrentId: cachedId });
        try {
          const info = await this.getTorrentInfo(cachedId, apiKey);
          const ready = this.isReadyStatus(info.download_state);
          this.logger.info('Usando torrent cacheado', { torrentId: cachedId, status: info.download_state, ready });
          return { added: true, ready, status: info.download_state, torrentId: cachedId, progress: Math.round(info.progress * 100), info };
        } catch (err) {
          this.logger.warn('Falha ao obter info do cache, tentando adicionar novamente', { torrentId: cachedId, error: (err as Error).message });
        }
      }

      this.logger.debug('processTorrent: adicionando magnet');
      const id = await this.addMagnet(magnetLink, apiKey);
      try {
        const info = await this.getTorrentInfo(id, apiKey);
        const ready = this.isReadyStatus(info.download_state);
        this.logger.info('Magnet processado e info obtida', { torrentId: id, status: info.download_state, ready });
        return { added: true, ready, status: info.download_state, torrentId: id, progress: Math.round(info.progress * 100), info };
      } catch (infoErr) {
        this.logger.warn('getTorrentInfo falhou, torrent provavelmente em fila', {
          torrentId: id,
          error: infoErr instanceof Error ? infoErr.message : 'Erro',
        });
        return { added: true, ready: false, status: 'downloading', torrentId: id, progress: 0 };
      }
    } catch (error) {
      if (error instanceof StreamStatusException) throw error;
      this.logger.error('processTorrent: erro geral', { magnetHash: hashLower.substring(0, 16), error: (error as Error).message });
      return { added: false, ready: false, status: 'error' };
    }
  }

  private isReadyStatus(status: string): boolean {
    return this.staticResponseService.getResponseForTorboxStatus(status) === null;
  }

  private async retryableRequest<T>(
    requestFn: () => Promise<AxiosResponse<T>>, operation: string
  ): Promise<AxiosResponse<T>> {
    let lastError: Error;
    for (let attempt = 1; attempt <= this.maxRetries; attempt++) {
      this.logger.debug(`retryableRequest: tentativa ${attempt}/${this.maxRetries} para ${operation}`);
      try {
        return await requestFn();
      } catch (error) {
        lastError = error as Error;
        if (error instanceof StreamStatusException) throw error;

        // Erros marcados como nonRetryable (401/403) falham na hora, sem backoff.
        const classified = error as TorboxClassifiedError;
        if (classified.nonRetryable) {
          this.logger.debug(`retryableRequest: erro nonRetryable, abortando ${operation}`, { error: lastError.message });
          break;
        }

        const axiosErr = error as AxiosError;
        if (this.isRetryableError(axiosErr) && attempt < this.maxRetries) {
          const delay = this.baseDelay * Math.pow(2, attempt - 1);
          this.logger.warn(`Tentativa ${attempt}/${this.maxRetries} falhou, retry em ${delay}ms`);
          await this.delay(delay);
          continue;
        }
        this.logger.error(`retryableRequest: falha definitiva na operação ${operation}`, { error: lastError.message });
        break;
      }
    }
    throw lastError!;
  }

  private isRetryableError(error: AxiosError): boolean {
    // Respeita a flag de nonRetryable mesmo se veio envolvida noutro Error.
    if ((error as any)?.nonRetryable) return false;
    const status = error.response?.status;
    return status ? [429, 500, 502, 503, 504].includes(status) : !error.response;
  }

  private validateMagnetLink(link: string): void {
    if (!link?.startsWith('magnet:?') || !link.includes('xt=urn:btih:')) {
      throw new Error('Magnet link inválido');
    }
  }

  private validateTorrentId(id: string): void {
    if (!id?.trim()) throw new Error('Torrent ID obrigatório');
  }

  private async extrairMagnetHash(link: string): Promise<string> {
    const dados = await analisarMagnet(link);
    return dados ? dados.infoHash : 'unknown';
  }

  private delay(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
  }
}

