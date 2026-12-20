import axios, { AxiosInstance, AxiosResponse, AxiosError } from 'axios';
import { config } from '../config/index.js';
import { Logger } from '../utils/logger.js';
import { TorboxTorrentInfo, TorboxFile } from '../types/index.js';
import { StaticResponseService, StaticResponse } from '../stream/StaticResponseService.js';
import { StreamStatusException } from '../stream/StreamStatusException.js';
import { EpisodeMatcher } from '../titulos/episodeMatcher.js';
import { analisarMagnet } from '../magnet/magnetHelper.js';
import { normalizarTexto, extrairAno, extrairRangeEpisodios } from '../titulos/TechnicalWords.js';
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
  private readonly videoExtensions: string[] = [
    '.mp4', '.mkv', '.avi', '.mov', '.wmv', '.flv', '.webm', '.m4v',
    '.mpg', '.mpeg', '.3gp', '.ts', '.mts', '.m2ts', '.vob'
  ];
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
      this.logger.debug('Títulos registrados para seleção de arquivo (únicos)', {
        infoHash: infoHash.toLowerCase(),
        titles: uniqueTitles,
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
          this.logger.debug('getTorrentInfo: retornou array, primeiro item', { torrent: data[0] });
          return data[0];
        }
        this.logger.debug('getTorrentInfo: retornou objeto', { torrent: data });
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
        fileCount: info.files?.length
      });

      const staticResponse = this.staticResponseService.getResponseForTorboxStatus(info.download_state);
      if (staticResponse) {
        throw new StreamStatusException(staticResponse, info.download_state, Math.round(info.progress * 100), `Status: ${info.download_state}`);
      }

      if (!this.isReadyStatus(info.download_state)) {
        throw new StreamStatusException(StaticResponse.DOWNLOADING, info.download_state, Math.round(info.progress * 100), 'Aguardando download');
      }

      const files = info.files || [];
      const minSize = (targetSeason !== undefined) ? 5 * 1024 * 1024 : 10 * 1024 * 1024;

      this.logger.debug('getStreamLinkForTorrent: filtro de candidatos', {
        totalFiles: files.length,
        minSize,
        videoExtensions: this.videoExtensions,
      });

      const candidateFiles = files.filter(f =>
        this.videoExtensions.some(ext => f.name.toLowerCase().endsWith(ext)) &&
        f.size >= minSize
      );

      this.logger.debug('getStreamLinkForTorrent: candidatos após filtro', {
        candidateCount: candidateFiles.length,
        candidates: candidateFiles.map(f => ({ id: f.id, name: f.name, size: f.size })),
      });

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
        this.logger.debug('getStreamLinkForTorrent: títulos normalizados (dedup)', {
          targetTitles,
        });
      }
      const targetYears = new Set((targetTitles || []).flatMap(title => extrairAno(title) ?? []));
      const titlesSemAno = (targetTitles || []).map(title => {
        const anosDoTitulo = extrairAno(title) ?? [];
        let tituloLimpo = title;
        for (const ano of anosDoTitulo) {
          const anoStr = String(ano);
          if (tituloLimpo.endsWith(` ${anoStr}`)) {
            tituloLimpo = tituloLimpo.slice(0, -(anoStr.length + 1));
          }
        }
        return normalizarTexto(tituloLimpo);
      }).filter(Boolean);

      this.logger.debug('getStreamLinkForTorrent: títulos e anos extraídos', {
        targetTitlesRaw: targetTitles,
        titlesSemAno,
        targetYears: Array.from(targetYears),
      });

      const targetQ = targetQuality
        ? this.qualityDetector.extractBestQuality(targetQuality)
        : undefined;

      this.logger.debug('getStreamLinkForTorrent: qualidade alvo extraída', {
        targetQualityRaw: targetQuality,
        targetQ,
        targetQIsDefined: targetQ !== undefined,
        qualityCheckWillRun: !!(targetQ && targetQ !== 'HD'),
      });

      let bestFile: TorboxFile | null = null;

      for (const f of candidateFiles) {
        this.logger.debug('getStreamLinkForTorrent: avaliando candidato', {
          fileId: f.id,
          fileName: f.name,
          fileSize: f.size,
        });

        // 1. Título (sem ano na comparação)
        if (titlesSemAno.length > 0) {
          const matchTitulo = this.similarity.preFiltroContem(titlesSemAno, f.name);
          this.logger.debug('getStreamLinkForTorrent: checagem de título', {
            fileId: f.id,
            fileName: f.name,
            titlesSemAno,
            match: matchTitulo.match,
          });
          if (!matchTitulo.match) continue;
        }

        // 2. Ano (validação reforçada)
        if (targetYears.size > 0) {
          const anosDoArquivo = extrairAno(f.name) ?? [];
          this.logger.debug('getStreamLinkForTorrent: checagem de ano', {
            fileId: f.id,
            fileName: f.name,
            anosDoArquivo,
            targetYears: Array.from(targetYears),
            validacaoAplicada: anosDoArquivo.length > 0,
          });
          if (anosDoArquivo.length > 0) {
            const anoBateu = anosDoArquivo.some(ano => targetYears.has(ano));
            this.logger.debug('getStreamLinkForTorrent: resultado checagem de ano', {
              fileId: f.id,
              anoBateu,
            });
            if (!anoBateu) continue;
          }
        }

        // 3. Qualidade
        if (targetQ && targetQ !== 'HD') {
          const fileQ = this.qualityDetector.extractQualityOrNull(f.name);
          this.logger.debug('getStreamLinkForTorrent: checagem de qualidade', {
            fileId: f.id,
            fileName: f.name,
            targetQ,
            fileQ,
            fileQIsNull: fileQ === null,
            match: fileQ === targetQ,
          });
          if (!fileQ || fileQ !== targetQ) continue;
        }

        // 4. Temporada/episódio
        if (targetSeason !== undefined) {
          const range = extrairRangeEpisodios(f.name);
          this.logger.debug('getStreamLinkForTorrent: checagem de temporada/episódio', {
            fileId: f.id,
            fileName: f.name,
            targetSeason,
            targetEpisode,
            range,
            rangeIsNull: range === null,
          });
          if (range) {
            if (range.seasonStart > 0 && range.seasonStart !== targetSeason) continue;
            if (targetEpisode !== undefined && range.episodeStart > 0 && (targetEpisode < range.episodeStart || targetEpisode > range.episodeEnd)) continue;
          }
        }

        this.logger.debug('getStreamLinkForTorrent: candidato aprovado em todos os filtros', {
          fileId: f.id,
          fileName: f.name,
          fileSize: f.size,
        });

        if (!bestFile || f.size > bestFile.size) {
          this.logger.debug('getStreamLinkForTorrent: novo bestFile', {
            previousBest: bestFile ? { id: bestFile.id, name: bestFile.name, size: bestFile.size } : null,
            newBest: { id: f.id, name: f.name, size: f.size },
          });
          bestFile = f;
        }
      }

      this.logger.info('Arquivo escolhido', {
        name: bestFile?.name,
        size: bestFile?.size,
        candidatos: candidateFiles.length,
      });

      if (!bestFile) {
        if (targetSeason !== undefined && targetEpisode !== undefined) {
          throw new StreamStatusException(
            StaticResponse.FAILED_UNEXPECTED,
            info.download_state,
            100,
            `Nenhum arquivo do episódio ${targetSeason}x${targetEpisode} encontrado no torrent`
          );
        }
        throw new StreamStatusException(StaticResponse.FAILED_RAR, info.download_state, 100, 'Nenhum arquivo de vídeo encontrado');
      }

      const link = this.buildStreamPermalink(torrentId, bestFile.id, apiKey);
      this.logger.info('Link de stream gerado', { torrentId, fileId: bestFile.id, link });
      return link;
    } catch (error) {
      if (error instanceof StreamStatusException) throw error;
      this.logger.error('Falha ao obter stream', { torrentId, error: (error as Error).message });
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