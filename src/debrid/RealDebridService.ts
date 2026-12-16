import axios, { AxiosInstance, AxiosResponse, AxiosError } from 'axios';
import { getAxiosNetworkConfig } from '../utils/proxyAgent.js';
import { config } from '../config/index.js';
import { Logger } from '../utils/logger.js';
import { TorboxTorrentInfo, TorboxFile } from '../types/index.js';
import { StaticResponseService, StaticResponse } from '../stream/StaticResponseService.js';
import { StreamStatusException } from '../stream/StreamStatusException.js';
import { EpisodeMatcher } from '../titulos/episodeMatcher.js';
import { analisarMagnet } from '../magnet/magnetHelper.js';
import { normalizarTexto, extrairAno } from '../titulos/TechnicalWords.js';
import { QualityDetector } from '../lib/qualityDetector.js';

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

interface TorboxCheckCachedResponse {
  success?: boolean;
  detail?: string;
  data?: Record<string, any> | Array<{ hash?: string }> | boolean | null;
}

interface CachedStatusEntry {
  cached: boolean;
  ts: number;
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
  private static hashCachedStatus = new Map<string, CachedStatusEntry>();
  private static readonly HASH_CACHE_TTL_MS = 5 * 60 * 1000; // 5 min
  private static readonly HASH_CACHE_MAX_ENTRIES = 10000;
  private readonly videoExtensions: string[] = [
    '.mp4', '.mkv', '.avi', '.mov', '.wmv', '.flv', '.webm', '.m4v',
    '.mpg', '.mpeg', '.3gp', '.ts', '.mts', '.m2ts', '.vob'
  ];
  private staticResponseService: StaticResponseService;
  private readonly episodeMatcher = EpisodeMatcher.getInstance();
  private readonly qualityDetector = QualityDetector.getInstance();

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
      ...getAxiosNetworkConfig(),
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

  async airlockTorrent(torrentId: string, apiKey: string, enabled: boolean): Promise<void> {
    const client = this.createHttpClient(apiKey);
    this.logger.debug('airlockTorrent: início', { torrentId, enabled });
    try {
      await this.retryableRequest(
        () => client.put('/torrents/edittorrent', {
          torrent_id: parseInt(torrentId),
          airlocked: enabled
        }),
        'airlockTorrent'
      );
      this.logger.info(`AirLock ${enabled ? 'ATIVADO' : 'DESATIVADO'}`, { torrentId });
    } catch (error) {
      this.logger.warn('Falha ao configurar AirLock', {
        torrentId,
        error: (error as Error).message
      });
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
        params: { hash, timeout: timeoutSec },
        timeout: (timeoutSec + 2) * 1000,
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

  /**
   * Verifica em lote se uma lista de infoHashes está em cache no TorBox.
   * Usa 1 única chamada GET /torrents/checkcached?hash=...&format=object com cache
   * em memória de 5 minutos por hash para evitar rate limit e manter latência baixa.
   * Nunca lança exceção — em caso de falha/timeout, os hashes não confirmados ficam como false.
   */
  async checkCachedHashes(hashes: string[], apiKey: string, timeoutMs = 4000): Promise<Map<string, boolean>> {
    const result = new Map<string, boolean>();
    if (!apiKey || apiKey.trim().length < 10 || hashes.length === 0) {
      return result;
    }

    const uniqueHashes = Array.from(
      new Set(
        hashes
          .map(h => (h || '').trim().toLowerCase())
          .filter(h => /^[a-f0-9]{40}$/.test(h))
      )
    );
    if (uniqueHashes.length === 0) return result;

    const now = Date.now();
    const toFetch: string[] = [];

    for (const hash of uniqueHashes) {
      const cached = TorboxService.hashCachedStatus.get(hash);
      if (cached && now - cached.ts <= TorboxService.HASH_CACHE_TTL_MS) {
        result.set(hash, cached.cached);
      } else {
        if (cached) TorboxService.hashCachedStatus.delete(hash);
        toFetch.push(hash);
      }
    }

    if (toFetch.length === 0) return result;

    const CHUNK_SIZE = 50;
    const startTime = Date.now();

    for (let i = 0; i < toFetch.length; i += CHUNK_SIZE) {
      const chunk = toFetch.slice(i, i + CHUNK_SIZE);
      try {
        const resp = await axios.get<TorboxCheckCachedResponse>(
          `${config.torbox.baseUrl}/torrents/checkcached`,
          {
            ...getAxiosNetworkConfig(),
            params: {
              hash: chunk.join(','),
              format: 'object',
              list_files: 'false',
            },
            headers: {
              Authorization: `Bearer ${apiKey}`,
              Accept: 'application/json',
            },
            timeout: timeoutMs,
          }
        );

        if (resp.data?.success) {
          const data = resp.data.data;
          const cachedSet = new Set<string>();

          if (Array.isArray(data)) {
            for (const entry of data) {
              if (entry?.hash) cachedSet.add(String(entry.hash).toLowerCase());
            }
          } else if (data && typeof data === 'object') {
            for (const [k, v] of Object.entries(data)) {
              if (v) cachedSet.add(k.toLowerCase());
            }
          }

          const ts = Date.now();
          for (const hash of chunk) {
            const isCached = cachedSet.has(hash);
            result.set(hash, isCached);
            this.saveHashCachedStatus(hash, isCached, ts);
          }

          this.logger.debug('checkCachedHashes OK', {
            consultados: chunk.length,
            cacheados: cachedSet.size,
            durationMs: Date.now() - startTime,
          });
        }
      } catch (err: any) {
        const status = err?.response?.status;
        this.logger.debug('checkCachedHashes falhou (fallback uncached)', {
          status: status || 'network',
          hashes: chunk.length,
          error: err?.message || 'erro',
          durationMs: Date.now() - startTime,
        });
      }
    }

    return result;
  }

  private saveHashCachedStatus(hash: string, cached: boolean, ts: number): void {
    if (TorboxService.hashCachedStatus.size >= TorboxService.HASH_CACHE_MAX_ENTRIES) {
      const oldest = TorboxService.hashCachedStatus.keys().next().value;
      if (oldest) TorboxService.hashCachedStatus.delete(oldest);
    }
    TorboxService.hashCachedStatus.set(hash, { cached, ts });
  }

  async selectFiles(_torrentId: string, _apiKey: string, _fileIds: string = 'all'): Promise<void> {
    this.logger.debug('selectFiles: método não suportado (noop)');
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
      torrentId,
      targetSeason,
      targetEpisode,
      targetQuality,
      hasCachedInfo: !!cachedInfo,
      targetTitles: targetTitles || 'não informado',
      episodeTitles: episodeTitles ? episodeTitles.length : 'não informado',
      seasonEpisodeCounts: seasonEpisodeCounts ? `${Object.keys(seasonEpisodeCounts).length} seasons` : 'AUSENTE'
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
        this.logger.debug('getStreamLinkForTorrent: status não ready', { status: info.download_state, staticResponse });
        throw new StreamStatusException(staticResponse, info.download_state, Math.round(info.progress * 100), `Status: ${info.download_state}`);
      }

      if (!this.isReadyStatus(info.download_state)) {
        this.logger.debug('getStreamLinkForTorrent: ainda baixando', { status: info.download_state, progress: info.progress });
        throw new StreamStatusException(StaticResponse.DOWNLOADING, info.download_state, Math.round(info.progress * 100), 'Aguardando download');
      }

      const files = info.files || [];
      const minSize = (targetSeason !== undefined) ? 5 * 1024 * 1024 : 10 * 1024 * 1024;

      this.logger.debug('getStreamLinkForTorrent: filtro de candidatos', {
        totalFiles: files.length,
        minSize,
        targetSeason,
        targetEpisode
      });

      let candidateFiles = files.filter(f =>
        this.videoExtensions.some(ext => f.name.toLowerCase().endsWith(ext)) &&
        f.size >= minSize
      );

      this.logger.debug('getStreamLinkForTorrent: após filtro de extensão/tamanho', {
        candidateCount: candidateFiles.length,
        candidates: candidateFiles.map(f => f.name)
      });

      if (targetSeason !== undefined && targetEpisode !== undefined) {
        const epData = episodeTitles?.find(ep => ep.episodeNumber === targetEpisode);
        const statusEp = !episodeTitles ? 'AUSENTE' : (episodeTitles.length === 0 ? 'VAZIO' : `${episodeTitles.length} eps`);

        this.logger.info('🎯 Episódio alvo', {
          alvo: `${targetSeason}x${targetEpisode}`,
          episodeTitles: statusEp,
          namePt: epData?.namePt || '-',
          nameEn: epData?.nameEn || '-',
          seasonEpisodeCounts: seasonEpisodeCounts ? `${Object.keys(seasonEpisodeCounts).length} seasons` : 'AUSENTE',
        });

        const episodeFiles = candidateFiles.filter(f =>
          this.episodeMatcher.arquivoPertenceAoEpisodioComTitulos(
            f.name, targetSeason, targetEpisode, episodeTitles, seasonEpisodeCounts
          )
        );

        this.logger.info('📁 Filtro episódio', {
          alvo: `${targetSeason}x${targetEpisode}`,
          antes: candidateFiles.length,
          depois: episodeFiles.length,
          match: episodeFiles.map(f => f.name.split(/[\\/]/).pop()).slice(0, 5),
        });

        if (episodeFiles.length === 0) {
          this.logger.warn('❌ Nenhum arquivo pro episódio', {
            alvo: `${targetSeason}x${targetEpisode}`,
            candidatos: candidateFiles.map(f => f.name.split(/[\\/]/).pop()).slice(0, 10),
          });

          throw new StreamStatusException(
            StaticResponse.FAILED_UNEXPECTED,
            info.download_state,
            100,
            `Nenhum arquivo do episódio ${targetSeason}x${targetEpisode} encontrado no torrent`
          );
        }

        candidateFiles = episodeFiles;
      }

      if (!targetTitles || targetTitles.length === 0) {
        const hash = info.hash?.toLowerCase();
        if (hash && this.titleCache.has(hash)) {
          targetTitles = this.titleCache.get(hash)!;
          this.logger.debug('Títulos recuperados do cache para seleção de arquivo', {
            hash,
            titles: targetTitles,
          });
        }
      } else {
        targetTitles = Array.from(new Set(targetTitles));
        this.logger.debug('Títulos alvo fornecidos diretamente (únicos)', { targetTitles });
      }

      let bestFile: TorboxFile | null = null;
      let bestScore = 0;
      const scoresLog: any[] = [];

      this.logger.debug(`Selecionando arquivo (candidatos: ${candidateFiles.length}, episódio: ${targetSeason}x${targetEpisode})`);

      for (const f of candidateFiles) {
        this.logger.debug('── Avaliando candidato ──', { fileName: f.name, size: f.size });

        let score = 0;
        let titleScore = 0;
        let qualityScore = 0;

        if (targetTitles && targetTitles.length > 0) {
          titleScore = this.calculateTitleMatchScore(f.name, targetTitles);
          this.logger.debug('   titleScore calculado:', { titleScore });
          if (titleScore === -1) {
            this.logger.debug('   Ano divergente, descartando arquivo');
            continue;
          }
          score += titleScore * 50_000_000_000;
          this.logger.debug('   score após titleScore * 50B:', { score });
        } else {
          this.logger.debug('   Nenhum título alvo fornecido, titleScore = 0');
        }

        if (targetQuality) {
          const fileQuality = this.qualityDetector.extractQualityOrNull(f.name);
          this.logger.debug('   Qualidade extraída do arquivo:', { fileQuality });
          if (fileQuality) {
            const normalizedTarget = this.normalizeQuality(targetQuality);
            const normalizedFile = this.normalizeQuality(fileQuality);
            this.logger.debug('   Qualidades normalizadas:', { target: normalizedTarget, file: normalizedFile });

            if (normalizedFile === normalizedTarget) {
              qualityScore = 100_000_000_000;
              this.logger.debug('   Qualidade exata, qualityScore = 100B');
            } else {
              const qualityRank = ['2160p', '1080p', '720p', '480p'];
              const targetRank = qualityRank.indexOf(normalizedTarget);
              const fileRank = qualityRank.indexOf(normalizedFile);
              this.logger.debug('   Ranks de qualidade:', { targetRank, fileRank });
              if (targetRank !== -1 && fileRank !== -1) {
                const diff = Math.abs(targetRank - fileRank);
                if (fileRank < targetRank) {
                  qualityScore = 80_000_000_000 - diff * 10_000_000_000;
                  this.logger.debug('   Qualidade superior à alvo, qualityScore:', { qualityScore });
                } else {
                  qualityScore = Math.max(0, 30_000_000_000 - diff * 15_000_000_000);
                  this.logger.debug('   Qualidade inferior à alvo, qualityScore:', { qualityScore });
                }
              }
            }
          } else {
            qualityScore = 5_000_000_000;
            this.logger.debug('   Qualidade não identificada, qualityScore = 5B');
          }
          score += qualityScore;
          this.logger.debug('   score após qualityScore:', { score });
        } else {
          this.logger.debug('   Nenhuma qualidade alvo fornecida');
        }

        score += f.size;
        this.logger.debug('   score final (com tamanho):', { finalScore: score, size: f.size });

        scoresLog.push({
          fileName: f.name,
          titleScore,
          qualityScore,
          size: f.size,
          totalScore: score
        });

        if (score > bestScore) {
          this.logger.debug('   Novo melhor candidato!', { score, previousBest: bestScore });
          bestScore = score;
          bestFile = f;
        }
      }

      this.logger.info('Resumo da avaliação de candidatos', {
        scores: scoresLog,
        bestFile: bestFile?.name,
        bestScore: bestScore
      });

      this.logger.debug('Arquivo escolhido detalhado', {
        name: bestFile?.name,
        score: bestScore,
        segments: bestFile?.name.split(/[\\/]/).filter(Boolean),
      });

      if (!bestFile) {
        this.logger.error('Nenhum arquivo de vídeo encontrado após avaliação');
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

  private calculateTitleMatchScore(fileName: string, targetTitles: string[]): number {
    this.logger.debug('── calculateTitleMatchScore ──', { fileName, targetTitles });

    const segments = fileName.split(/[\\/]/).filter(s => s.trim().length > 0);
    const basename = segments.length > 0 ? segments[segments.length - 1] : fileName;

    this.logger.debug('   Segmentos do caminho:', { segments });

    let bestSegment: string | null = null;
    let bestSegmentScore = -1;
    let bestSegmentDetails: any = null;

    const tokenize = (texto: string): string[] => {
      const normalized = normalizarTexto(texto);
      return normalized
        .split(' ')
        .filter(w => w.length > 2 || /^\d+$/.test(w));
    };

    for (let i = segments.length - 1; i >= 0; i--) {
      const seg = segments[i];
      this.logger.debug(`   Avaliando segmento [índice ${i}]: "${seg}"`);

      const segNormalized = normalizarTexto(seg);
      const segYears = extrairAno(seg) || [];
      const segTokens = tokenize(seg);
      this.logger.debug(`      Normalizado: "${segNormalized}", anos: [${segYears.join(', ')}], tokens: [${segTokens.join(', ')}]`);

      for (const title of targetTitles) {
        const titleNormalized = normalizarTexto(title);
        const titleYears = extrairAno(title) || [];
        const titleTokens = tokenize(title);

        this.logger.debug(`      Comparando com título alvo: "${title}" (normalizado: "${titleNormalized}", anos: [${titleYears.join(', ')}], tokens: [${titleTokens.join(', ')}])`);

        let wordScore = 0;
        const matchedWords: string[] = [];
        for (const tt of titleTokens) {
          if (segTokens.includes(tt)) {
            wordScore++;
            matchedWords.push(tt);
          }
        }
        this.logger.debug(`         wordScore: ${wordScore} (tokens correspondentes exatos: ${matchedWords.join(', ')})`);

        let yearBonus = 0;
        if (segYears.length > 0 && titleYears.length > 0) {
          const hasCommonYear = titleYears.some(ty => segYears.includes(ty));
          if (!hasCommonYear) {
            this.logger.debug(`         Anos divergentes (segmento: [${segYears.join(', ')}], título: [${titleYears.join(', ')}]), ignorando segmento`);
            continue;
          }
          yearBonus = 100;
        }

        const depthBonus = (i === segments.length - 1) ? 1000 : (i + 1) * 10;
        const total = wordScore * 1000 + depthBonus + yearBonus;

        this.logger.debug(`         depthBonus: ${depthBonus}, yearBonus: ${yearBonus}, score parcial: ${total}`);

        if (total > bestSegmentScore) {
          bestSegmentScore = total;
          bestSegment = seg;
          bestSegmentDetails = {
            segment: seg,
            wordScore,
            depthBonus,
            yearBonus,
            total,
            matchedWords,
            title,
            segYears,
            titleYears,
          };
        }
      }
    }

    if (!bestSegment) {
      this.logger.debug('   Nenhum segmento adequado, usando fallback no basename');
      bestSegment = basename;
      const fileTokens = tokenize(bestSegment);
      const fileYears = extrairAno(bestSegment) || [];
      let maxScore = 0;

      for (const title of targetTitles) {
        const titleYears = extrairAno(title) || [];
        if (fileYears.length > 0 && titleYears.length > 0) {
          const hasCommonYear = titleYears.some(ty => fileYears.includes(ty));
          if (!hasCommonYear) {
            this.logger.debug(`      Título "${title}" ignorado por ano divergente no fallback`);
            continue;
          }
        }

        const titleTokens = tokenize(title);
        let score = 0;
        for (const tt of titleTokens) {
          if (fileTokens.includes(tt)) score++;
        }
        if (score > maxScore) {
          maxScore = score;
          this.logger.debug(`      Título "${title}" obteve score ${score} no fallback`);
        }
      }

      this.logger.debug('   TitleMatch fallback (basename)', { fileName, basename, maxScore });
      return maxScore;
    }

    this.logger.debug('   TitleMatch path-aware: melhor segmento encontrado', bestSegmentDetails);
    return bestSegmentScore;
  }

  private normalizeQuality(quality: string): string {
    const q = quality.toLowerCase().replace(/\s/g, '');
    if (q === '4k' || q === 'uhd') return '2160p';
    if (q === 'fullhd' || q === '1080p') return '1080p';
    if (q === 'hd' || q === '720p') return '720p';
    if (q === 'sd' || q === '480p') return '480p';
    return q;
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