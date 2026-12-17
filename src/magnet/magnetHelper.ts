import { Logger } from '../utils/logger.js';

// ── Carregamento lazy do parse-torrent (ESM) ──────────────────────────

let analisadorTorrent: any = null;

const logger = new Logger('MagnetHelper');

async function carregarAnalisador() {
  if (!analisadorTorrent) {
    const modulo = await import('parse-torrent');
    analisadorTorrent = modulo.default;
  }
  return analisadorTorrent;
}

// ── Decode HTML entities via cheerio (tag <span> é válida) ────────────

function decodeHtmlEntities(text: string): string {
  const cheerio = require('cheerio');
  return cheerio.load(`<span>${text}</span>`)('span').text();
}

// ── Tipos ─────────────────────────────────────────────────────────────

export interface DadosMagnet {
  infoHash: string;
  nome: string | null;
  anuncios: string[];
}

// ── API UNICA de analise de magnets ───────────────────────────────────

export async function analisarMagnet(magnet: string): Promise<DadosMagnet | null> {
  try {
    const analisador = await carregarAnalisador();
    const resultado = await analisador(magnet);
    if (!resultado || !resultado.infoHash) return null;
    return {
      infoHash: resultado.infoHash.toLowerCase(),
      nome: resultado.name ? decodeHtmlEntities(resultado.name) : null,
      anuncios: Array.isArray(resultado.announce) ? resultado.announce : []
    };
  } catch {
    return null;
  }
}

// ── URL base dinâmica (fallback quando BASE_URL não está definida) ────

let runtimeBaseUrl: string | undefined;

export function setRuntimeBaseUrl(url: string): void {
  if (url && url.trim().length > 0) {
    runtimeBaseUrl = url.replace(/\/+$/, '');
  }
}

// ── Geracao de URL de resolucao ───────────────────────────────────────

export async function gerarUrlResolve(
  magnet: string,
  chaveApi: string,
  nomeArquivo: string = 'video.mkv',
  indiceArquivo: number = 0,
  tipo?: 'movie' | 'series',
  temporada?: number,
  episodio?: number,
  qualidade?: string,
  infoHashPreParsed?: string,
  titles?: string[],
  imdbId?: string
): Promise<string> {
  const infoHash = infoHashPreParsed || (await analisarMagnet(magnet))?.infoHash;
  if (!infoHash) {
    throw new Error('Nao foi possivel extrair infoHash do magnet');
  }

  const arquivoCodificado = encodeURIComponent(nomeArquivo);

  const baseUrl = (process.env.BASE_URL || '').trim().replace(/\/+$/, '')
    || runtimeBaseUrl
    || (process.env.RAILWAY_STATIC_URL
      ? `https://${process.env.RAILWAY_STATIC_URL}`
      : `http://localhost:${process.env.PORT || 7000}`);

  const seasonEpisodePath = tipo === 'series' && temporada !== undefined && episodio !== undefined
    ? `s${temporada}e${episodio}`
    : (tipo === 'movie' ? 'movie' : 'null');

  let url = `${baseUrl}/resolve/torbox/${chaveApi}/${infoHash}/${seasonEpisodePath}/${indiceArquivo}/${arquivoCodificado}`;

  const parametros = new URLSearchParams();
  if (tipo) parametros.append('type', tipo);
  if (tipo === 'series' && temporada !== undefined) {
    parametros.append('season', temporada.toString());
    if (episodio !== undefined) parametros.append('episode', episodio.toString());
  }
  if (qualidade) parametros.append('quality', qualidade);
  if (imdbId) parametros.append('imdbId', imdbId);
  if (titles && titles.length > 0) {
    parametros.append('titles', titles.join(','));
  }
  // Inclui o magnet completo na URL
  parametros.append('magnet', magnet);

  const consulta = parametros.toString();
  if (consulta) url += `?${consulta}`;

  return url;
}