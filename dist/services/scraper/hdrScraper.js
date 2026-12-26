import axios from 'axios';
import * as cheerio from 'cheerio';
import https from 'https';
import tls from 'tls';
import parseTorrent from 'parse-torrent';
import { Logger } from '../../utils/logger.js';
import dns from 'dns';
import { transformarQueryParte } from '../../titulos/extrairNumeroParte.js';
import { extrairRangeEpisodios, normalizarTexto, isCollectionTitle, extrairIdioma, extrairTamanhoMagnets } from '../../titulos/TechnicalWords.js';
import { SimilarityCalculator } from '../../titulos/SimilarityCalculator.js';
import { QualityDetector } from '../../lib/qualityDetector.js';
const logger = new Logger('HdrScraper');
const similarity = new SimilarityCalculator();
dns.setServers(['8.8.8.8', '1.1.1.1']);
class DnsAgent extends https.Agent {
    createConnection(options, callback) {
        const nomedoHost = options.hostname || options.host || '';
        dns.resolve4(nomedoHost, function (err, endereco) {
            if (err)
                return callback(err);
            if (endereco[0]) {
                const ip = endereco[0];
                const socket = tls.connect({
                    host: ip,
                    port: options.port || 443,
                    servername: nomedoHost,
                    rejectUnauthorized: false
                }, function () {
                    callback(null, socket);
                });
                socket.on('error', callback);
            }
            ;
        });
        return undefined;
    }
    ;
}
;
const dnsAgent = new DnsAgent();
export const HDR_BASE = 'https://hdrtorrents.net';
const FONTE = 'hdr';
let querysParadas = new Map();
const tempoDefinidoMS = 30 * 60 * 1000;
export class searchHDR {
    async search(query, type, targetSeason, targetYear, searchQueries, imdbId, mediaType, targetEpisodio) {
        logger.info(`[HDR] search: "${query}" (${type}) imdb=${imdbId ?? '-'} S${targetSeason ?? '-'}E${targetEpisodio ?? '-'} ano=${targetYear ?? '-'} queries=${searchQueries?.length ?? 0}`);
        let magnetsEContexto = [];
        try {
            let linksDosPosts = [];
            const queriesParaBuscar = [];
            for (const queryBase of (searchQueries?.[1] ? [searchQueries[1]] : [])) {
                queriesParaBuscar.push(queryBase);
                const queryPorExtenso = transformarQueryParte(queryBase);
                if (queryPorExtenso !== queryBase)
                    queriesParaBuscar.push(queryPorExtenso);
            }
            for (let queryPrimaria of queriesParaBuscar) {
                const valorGuardado = querysParadas.get(queryPrimaria);
                if (valorGuardado !== undefined && valorGuardado > Date.now()) {
                    logger.info(`[HDR] QUERY CACHEADA — PULA`, { query: queryPrimaria });
                    continue;
                }
                else if (valorGuardado !== undefined) {
                    querysParadas.delete(queryPrimaria);
                }
                const queryOriginal = queryPrimaria;
                logger.debug("Que tem nas querys? ", queryOriginal);
                let deixarTudoMinusculo = queryOriginal.toLowerCase();
                let arrayDasQuerys = deixarTudoMinusculo.split(" ");
                let termoNormalizado = queryOriginal.toLowerCase().replace(/\s+/g, '_').replace(/[^\w-]/g, '');
                let urlBaseBludv = `https://hdrtorrents.net/pesquisa/${termoNormalizado}/`;
                let achouAlgoNestaQuery = false;
                let pagina = 1;
                const MAX_PAGINAS = 2;
                while (pagina <= MAX_PAGINAS) {
                    let urlCompleta = pagina === 1
                        ? urlBaseBludv
                        : `${urlBaseBludv}pagina/${pagina}/`;
                    logger.debug(urlCompleta);
                    const baixarUrlDaPagina = await axios.get(urlCompleta);
                    let verHtmlPagina = await baixarUrlDaPagina.data;
                    let $ = cheerio.load(baixarUrlDaPagina.data);
                    if ($('.col').length === 0) {
                        logger.debug(`Página ${pagina} vazia — fim da paginação`);
                        break;
                    }
                    $('.col').each(function (index, elemento) {
                        const htmlDoCard = $(elemento).html();
                        const posLink = htmlDoCard ? htmlDoCard.indexOf('href="') : -1;
                        let inicioLink = posLink >= 0 ? posLink + 6 : -1;
                        let fimLink = inicioLink >= 0 ? htmlDoCard.indexOf('"', inicioLink) : -1;
                        let link = htmlDoCard && inicioLink >= 0 && fimLink >= 0 ? htmlDoCard.substring(inicioLink, fimLink) : undefined;
                        const postTitulo = htmlDoCard ? htmlDoCard?.indexOf('itemprop="headline">') : -1;
                        let inicioTitulo = postTitulo >= 0 ? postTitulo + 20 : -1;
                        let fimTitulo = inicioTitulo >= 0 ? htmlDoCard.indexOf('<', inicioTitulo) : -1;
                        let tituloDoPost = htmlDoCard && inicioTitulo >= 0 && fimTitulo >= 0
                            ? htmlDoCard.substring(inicioTitulo, fimTitulo)
                            : undefined;
                        const postAno = htmlDoCard ? htmlDoCard?.indexOf('media-card-year">(') : -1;
                        let inicioAno = postAno >= 0 ? postAno + 18 : -1;
                        let fimDoANo = inicioAno >= 0 ? htmlDoCard.indexOf(')', inicioAno) : -1;
                        let anoFinal = htmlDoCard && inicioAno >= 0 && fimDoANo >= 0
                            ? htmlDoCard.substring(inicioAno, fimDoANo)
                            : undefined;
                        const normalizarTitulo = normalizarTexto(tituloDoPost ?? '');
                        const anoOficial = Number(anoFinal);
                        let verificarColeção = isCollectionTitle(normalizarTitulo, type);
                        const resultadoSimilarity = similarity.preFiltroContem(searchQueries ?? [], tituloDoPost ?? '');
                        if (verificarColeção === true && link !== undefined && resultadoSimilarity.match) {
                            achouAlgoNestaQuery = true;
                            if (!linksDosPosts.includes(link))
                                linksDosPosts.push(link);
                            logger.debug("achou coleção!!");
                            return;
                        }
                        if (targetYear === anoOficial && resultadoSimilarity.match) {
                            if (link) {
                                achouAlgoNestaQuery = true;
                                if (!linksDosPosts.includes(link)) {
                                    linksDosPosts.push(link);
                                }
                            }
                        }
                    });
                    if (achouAlgoNestaQuery) {
                        logger.debug(`Achou na página ${pagina}, parando paginação`);
                        break;
                    }
                    pagina++;
                }
                logger.debug("linkposts: ", linksDosPosts);
                if (achouAlgoNestaQuery === false) {
                    querysParadas.set(queryPrimaria, Date.now() + tempoDefinidoMS);
                    logger.info('HDR criou cache negativo', { query: queryPrimaria, expiraEm: Date.now() + tempoDefinidoMS });
                }
            }
            logger.debug("HDR ENTROU NO POST!");
            for (let links of linksDosPosts) {
                let baixarHTML = await axios.get(links, { httpsAgent: dnsAgent });
                logger.debug('Antes precisa verificar imdb, ano e titulo, se tudo passar! então ele vai para o magnet');
                let postHtmlFinal = undefined;
                let inicioTituloHtml = baixarHTML.data.indexOf('<h1 class="item-h1" itemprop="headline">');
                if (inicioTituloHtml < 0) {
                    inicioTituloHtml = undefined;
                }
                else {
                    let iniciohtmlPost = inicioTituloHtml + 45;
                    let finalTituloHtml = baixarHTML.data.indexOf("<", iniciohtmlPost);
                    let tituloHtmlCompleto = baixarHTML.data.substring(iniciohtmlPost, finalTituloHtml);
                    postHtmlFinal = tituloHtmlCompleto;
                }
                let tituloOriginalPost = undefined;
                let tituloPostInicio = baixarHTML.data.indexOf('Título Original');
                if (tituloPostInicio < 0) {
                    tituloPostInicio = undefined;
                }
                else {
                    let tituloPostCortado = tituloPostInicio + 24;
                    let tituloPostFinal = baixarHTML.data.indexOf('</dd>', tituloPostCortado);
                    let tituloPost = baixarHTML.data.substring(tituloPostCortado, tituloPostFinal);
                    tituloOriginalPost = tituloPost;
                }
                let ehColecao = postHtmlFinal !== undefined && isCollectionTitle(postHtmlFinal, type);
                logger.debug("verificar se tem coleção: ", ehColecao);
                const anoDaPagina = baixarHTML.data.indexOf('<dt>Lançamento</dt><dd><time datetime="');
                let acharInicioAno = anoDaPagina >= 0 ? anoDaPagina + 39 : -1;
                let finalAno = baixarHTML.data.indexOf("-", acharInicioAno);
                let anoCompleto = baixarHTML.data.substring(acharInicioAno, finalAno);
                if (ehColecao) {
                    if (targetYear !== undefined) {
                        anoCompleto = String(targetYear);
                    }
                }
                else if (targetYear !== undefined && Number(anoCompleto) !== targetYear) {
                    continue;
                }
                let imdbFinal = undefined;
                let seTiverValidarImdb = baixarHTML.data.indexOf("imdb.com");
                if (seTiverValidarImdb < 0) {
                    seTiverValidarImdb = undefined;
                }
                else {
                    let verificarFinalImdb = baixarHTML.data.indexOf('"', seTiverValidarImdb);
                    let imdbCompletoPost = baixarHTML.data.substring(seTiverValidarImdb, verificarFinalImdb);
                    imdbFinal = imdbCompletoPost;
                }
                if (imdbId !== undefined && imdbFinal === undefined) {
                }
                else if (ehColecao) {
                    logger.debug("ignora IMDB também!");
                }
                else if (imdbId !== undefined && !imdbFinal.includes(imdbId)) {
                    continue;
                }
                logger.debug("IMDB ok — vai procurar magnets");
                logger.debug('Vai Procurar magnets');
                let episodioCorreto;
                let episodioSalvoAtual;
                let seasonCorreto;
                let posicao = 0;
                while (true) {
                    let inicio = baixarHTML.data.indexOf('magnet:?xt=', posicao);
                    if (inicio < 0)
                        break;
                    let fim = baixarHTML.data.indexOf('"', inicio);
                    let acharMagnet = baixarHTML.data.substring(inicio, fim);
                    let proximoInicio = baixarHTML.data.indexOf('</a>', fim);
                    let acharContextoEpisodio = proximoInicio < 0
                        ? baixarHTML.data.substring(fim)
                        : baixarHTML.data.substring(fim, proximoInicio);
                    let verificarEpisodioCerto = extrairRangeEpisodios(acharContextoEpisodio);
                    if (verificarEpisodioCerto !== null) {
                        episodioSalvoAtual = verificarEpisodioCerto;
                    }
                    const rangeAtivo = verificarEpisodioCerto ?? episodioSalvoAtual;
                    if (rangeAtivo === undefined) {
                        seasonCorreto = undefined;
                    }
                    else if (targetSeason !== undefined && rangeAtivo.seasonStart > 0 && rangeAtivo.seasonStart !== targetSeason) {
                        posicao = fim;
                        continue;
                    }
                    else if (rangeAtivo.seasonStart > 0) {
                        seasonCorreto = rangeAtivo.seasonStart;
                    }
                    else {
                        seasonCorreto = targetSeason;
                    }
                    if (rangeAtivo === undefined) {
                        episodioCorreto = undefined;
                    }
                    else if (rangeAtivo.episodeStart === 0 && rangeAtivo.episodeEnd === 0) {
                        episodioCorreto = undefined;
                    }
                    else if (targetEpisodio != undefined && (targetEpisodio < rangeAtivo.episodeStart || targetEpisodio > rangeAtivo.episodeEnd)) {
                        posicao = fim;
                        continue;
                    }
                    else {
                        episodioCorreto = targetEpisodio;
                    }
                    const contextoEntreMagnets = acharContextoEpisodio;
                    let acharIdiomaContexto = extrairIdioma(contextoEntreMagnets);
                    if (acharIdiomaContexto === "desconhecido") {
                        const idiomaDoPost = extrairIdioma(postHtmlFinal ?? '');
                        acharIdiomaContexto = idiomaDoPost;
                    }
                    if (acharIdiomaContexto === "Legendado") {
                        posicao = fim;
                        continue;
                    }
                    const chamarDetectorQualidade = QualityDetector.getInstance();
                    let qualidadeFinal = chamarDetectorQualidade.extractQuality(contextoEntreMagnets);
                    let acharSize = extrairTamanhoMagnets(contextoEntreMagnets);
                    const limparMagnet = acharMagnet.replace(/&amp;/g, '&');
                    const puxarDnManget = await parseTorrent(limparMagnet);
                    logger.debug("Quero saber como acessar: ", puxarDnManget.name);
                    const puxarONomeDoDn = puxarDnManget.name ?? '';
                    const verificarDn = similarity.preFiltroContem(searchQueries ?? [], puxarONomeDoDn);
                    logger.debug("Ver similarity: ", verificarDn);
                    if (!verificarDn.match) {
                        posicao = fim;
                        continue;
                    }
                    magnetsEContexto.push({
                        magnet: acharMagnet.replace(/&amp;/g, '&'),
                        contexto: contextoEntreMagnets,
                        size: acharSize ?? 'N/A',
                        quality: qualidadeFinal,
                        episode: episodioCorreto,
                        season: seasonCorreto,
                        infoHash: puxarDnManget.infoHash,
                        canonicalName: puxarDnManget.dn,
                        provider: "HDR Torrents",
                        language: acharIdiomaContexto,
                        seeders: 0,
                        leechers: 0,
                        confidence: 0.7,
                        relevanceScore: 0,
                        sizeInBytes: 0,
                        type: type,
                        lastUpdated: new Date(),
                        year: Number(anoCompleto),
                        title: tituloOriginalPost,
                        htmlTitle: postHtmlFinal,
                    });
                    posicao = fim;
                }
            }
            return magnetsEContexto;
        }
        catch (erro) {
            logger.debug("ERRO: ", erro);
            return [];
        }
        finally {
        }
    }
}
