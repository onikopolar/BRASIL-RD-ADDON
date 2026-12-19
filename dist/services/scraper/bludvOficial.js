"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.BludvScraper = void 0;
const dns_1 = __importDefault(require("dns"));
const https_1 = __importDefault(require("https"));
const tls_1 = __importDefault(require("tls"));
const playwright_1 = require("playwright");
const cheerio = __importStar(require("cheerio"));
const axios_1 = __importDefault(require("axios"));
const TechnicalWords_1 = require("../../titulos/TechnicalWords");
const qualityDetector_js_1 = require("../../lib/qualityDetector.js");
const logger_js_1 = require("../../utils/logger.js");
const logger = new logger_js_1.Logger('BLUDV');
dns_1.default.setServers(['8.8.8.8', '1.1.1.1']);
class DnsAgent extends https_1.default.Agent {
    createConnection(options, callback) {
        const nomedoHost = options.hostname || options.host || '';
        dns_1.default.resolve4(nomedoHost, function (err, endereco) {
            if (err)
                return callback(err);
            if (endereco[0]) {
                const ip = endereco[0];
                const socket = tls_1.default.connect({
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
let querysParadas = new Map();
const tempoDefinidoMS = 30 * 60 * 1000;
class BludvScraper {
    async search(query, type, targetSeason, targetYear, searchQueries, imdbId, mediaType, targetEpisodio) {
        logger.info(`[BLUDV] search: "${query}" (${type}) imdb=${imdbId ?? '-'} S${targetSeason ?? '-'}E${targetEpisodio ?? '-'} ano=${targetYear ?? '-'} queries=${searchQueries?.length ?? 0}`);
        let magnetsEContexto = [];
        try {
            let linksDosPosts = [];
            for (let queryPrimaria of searchQueries ?? []) {
                const valorGuardado = querysParadas.get(queryPrimaria);
                if (valorGuardado !== undefined && valorGuardado > Date.now()) {
                    logger.info(`[BLUDV] QUERY CACHEADA — PULA`, { query: queryPrimaria });
                    continue;
                }
                else if (valorGuardado !== undefined) {
                    querysParadas.delete(queryPrimaria);
                }
                let urlBaseBludv = "https://bludv3.com/?s=";
                const queryOriginal = queryPrimaria;
                logger.debug("Que tem nas querys? ", queryOriginal);
                let deixarTudoMinusculo = queryOriginal.toLowerCase();
                let arrayDasQuerys = deixarTudoMinusculo.split(" ");
                let urlCompleta = urlBaseBludv + encodeURIComponent(queryOriginal);
                logger.debug(urlCompleta);
                const baixarUrlDaPagina = await axios_1.default.get(urlCompleta);
                let verHtmlPagina = await baixarUrlDaPagina.data;
                let $ = cheerio.load(baixarUrlDaPagina.data);
                let achouAlgoNestaQuery = false;
                $('article').each(function (index, elemento) {
                    let link = $(elemento).find('a').eq(0).attr('href');
                    logger.debug("Ver o link: ", link);
                    let verCollction = $(elemento).find('a').eq(0).text();
                    let coleçãoDetectada = (0, TechnicalWords_1.isCollectionTitle)(verCollction, type);
                    const textoDoLink = $(elemento).text();
                    let imdbPost = $(elemento).find(".bp-imdb a").attr('href');
                    logger.debug("Imdb do post é esse aqui: ", imdbPost, "mas o imdb pedido foi esse: ", imdbId);
                    if (coleçãoDetectada === true && link !== undefined) {
                        achouAlgoNestaQuery = true;
                        if (!linksDosPosts.includes(link)) {
                            linksDosPosts.push(link);
                        }
                    }
                    if (imdbId && imdbPost?.includes(imdbId) && link !== undefined) {
                        achouAlgoNestaQuery = true;
                        if (!linksDosPosts.includes(link)) {
                            linksDosPosts.push(link);
                        }
                    }
                    else if (imdbPost === undefined) {
                        logger.debug("Sem imdb no article — vai validar pelo ano");
                        const textoPagina = $(elemento).text();
                        let acharInicioAno = textoPagina.indexOf("Lançamento:");
                        if (acharInicioAno < 0) {
                            logger.debug("Não achou 'Lançamento:' no article — pula");
                            acharInicioAno = undefined;
                        }
                        else {
                            let anoDoPost = textoPagina.substring(acharInicioAno, acharInicioAno + 150);
                            logger.debug("Texto do ano no article: ", anoDoPost);
                            let anos = (0, TechnicalWords_1.extrairAno)(anoDoPost);
                            logger.debug("Anos extraídos do article: ", anos);
                            if (anos !== undefined) {
                                let anoMinimo = Math.min(...anos);
                                let anoMaximo = Math.max(...anos);
                                logger.debug(`Range de ano do article: ${anoMinimo} - ${anoMaximo} | targetYear: ${targetYear}`);
                                if (targetYear !== undefined && targetYear <= anoMaximo && targetYear >= anoMinimo && link !== undefined) {
                                    logger.debug("Ano bateu — push do link: ", link);
                                    achouAlgoNestaQuery = true;
                                    if (!linksDosPosts.includes(link)) {
                                        linksDosPosts.push(link);
                                    }
                                }
                                else {
                                    logger.debug("Ano NÃO bateu — pula article");
                                    return;
                                }
                            }
                            else {
                                logger.debug("Não extraiu ano nenhum — pula article");
                                return;
                            }
                        }
                    }
                });
                logger.debug("linkposts: ", linksDosPosts);
                if (achouAlgoNestaQuery === false) {
                    querysParadas.set(queryPrimaria, Date.now() + tempoDefinidoMS);
                    logger.info('BLUDV criou cache negativo', { query: queryPrimaria, expiraEm: Date.now() + tempoDefinidoMS });
                }
            }
            logger.debug("ENTROU NO FOR! ENTROU NO POST!!");
            logger.debug("ENTROU NO FOR! ENTROU NO POST!!");
            for (let links of linksDosPosts) {
                let pegarAxios = await axios_1.default.get(links, { httpsAgent: dnsAgent });
                const analisarOAxios = await pegarAxios.data;
                let baixarHTML = await axios_1.default.get(links, { httpsAgent: dnsAgent });
                let posicao = 0;
                logger.debug('Antes precisa verificar imdb, ano e titulo, se tudo passar! então ele vai para o magnet');
                let postHtmlFinal = undefined;
                let inicioTituloHtml = baixarHTML.data.indexOf('<h1 class="post-titulo">');
                if (inicioTituloHtml < 0) {
                    inicioTituloHtml = undefined;
                }
                else {
                    let iniciohtmlPost = inicioTituloHtml + 24;
                    let finalTituloHtml = baixarHTML.data.indexOf("</h1>", iniciohtmlPost);
                    let tituloHtmlCompleto = baixarHTML.data.substring(iniciohtmlPost, finalTituloHtml);
                    postHtmlFinal = tituloHtmlCompleto;
                }
                logger.debug(postHtmlFinal);
                let tituloOriginalPost = undefined;
                let tituloPostInicio = baixarHTML.data.indexOf('<div class="bp-titulo">');
                if (tituloPostInicio < 0) {
                    tituloPostInicio = undefined;
                }
                else {
                    let tituloPostCortado = tituloPostInicio + 23;
                    let tituloPostFinal = baixarHTML.data.indexOf('</div>', tituloPostCortado);
                    let tituloPost = baixarHTML.data.substring(tituloPostCortado, tituloPostFinal);
                    tituloOriginalPost = tituloPost;
                }
                logger.debug(tituloOriginalPost);
                let ehColecao = tituloOriginalPost !== undefined && (0, TechnicalWords_1.isCollectionTitle)(tituloOriginalPost, type);
                const textoPagina = cheerio.load(baixarHTML.data)('body').text();
                let anoPostOriginal;
                let acharInicioAno = textoPagina.indexOf("Lançamento:");
                if (acharInicioAno < 0) {
                    acharInicioAno = undefined;
                }
                else {
                    let anoDoPost = textoPagina.substring(acharInicioAno, acharInicioAno + 150);
                    let anos = (0, TechnicalWords_1.extrairAno)(anoDoPost);
                    if (anos !== undefined) {
                        let anoMinimo = Math.min(...anos);
                        let anoMaximo = Math.max(...anos);
                        if (targetYear !== undefined && targetYear <= anoMaximo && targetYear >= anoMinimo) {
                            anoPostOriginal = targetYear;
                        }
                        else {
                            continue;
                        }
                    }
                    else {
                        continue;
                    }
                }
                logger.debug("Ver ano post: ", anoPostOriginal);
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
                if (ehColecao || imdbFinal === undefined || imdbFinal.includes(imdbId)) {
                }
                else {
                    continue;
                }
                logger.debug(imdbFinal);
                logger.debug('Vai Procurar magnets');
                let acharLegendas = baixarHTML.data.matchAll(/<div class="bp-dl-cab"[^<]*?LEGENDAD./g);
                let arrayLegendas = acharLegendas.next().value;
                logger.debug(`tem legenda? ${arrayLegendas ? 'sim' : 'não'}`);
                let rangesLegendas = [];
                while (arrayLegendas !== undefined) {
                    let inicioLegenda = arrayLegendas.index;
                    let fimLegenda = baixarHTML.data.indexOf('<div class="bp-dl-grupo"', inicioLegenda);
                    if (fimLegenda < 0) {
                        fimLegenda = baixarHTML.data.length;
                    }
                    rangesLegendas.push({ inicio: inicioLegenda, fim: fimLegenda });
                    arrayLegendas = acharLegendas.next().value;
                }
                let episodioCorreto;
                let episodioSalvoAtual;
                while (true) {
                    let inicioProtetor = baixarHTML.data.indexOf('magnet" href="https://bludv3.', posicao);
                    let inicio = baixarHTML.data.indexOf('magnet:?xt=', posicao);
                    if (inicioProtetor === -1 && inicio === -1)
                        break;
                    let fim = baixarHTML.data.indexOf('"', inicio);
                    let acharMagnet = baixarHTML.data.substring(inicio, fim);
                    let acharContextoEpisodio = baixarHTML.data.substring(posicao, inicioProtetor !== -1 ? inicioProtetor : inicio);
                    if (posicao === 0) {
                        let valorContextoMaior = Math.max(posicao, inicioProtetor !== -1 ? inicioProtetor : inicio);
                        let contextoDiminuido = Math.max(0, valorContextoMaior - 200);
                        acharContextoEpisodio = baixarHTML.data.substring(contextoDiminuido, inicioProtetor !== -1 ? inicioProtetor : inicio);
                    }
                    logger.debug('contexto episodio:', acharContextoEpisodio);
                    let rangeLegendaAtual = rangesLegendas.find(function (valorRange) {
                        return (inicio >= valorRange.inicio && inicio < valorRange.fim) || (inicioProtetor >= valorRange.inicio && inicioProtetor < valorRange.fim);
                    });
                    if (rangeLegendaAtual !== undefined) {
                        posicao = rangeLegendaAtual.fim;
                        continue;
                    }
                    let verificarEpisodioCerto = (0, TechnicalWords_1.extrairRangeEpisodios)(acharContextoEpisodio);
                    if (verificarEpisodioCerto !== null) {
                        episodioSalvoAtual = verificarEpisodioCerto;
                    }
                    const rangeAtivo = verificarEpisodioCerto ?? episodioSalvoAtual;
                    if (rangeAtivo === undefined) {
                        episodioCorreto = undefined;
                    }
                    else if (rangeAtivo !== undefined && rangeAtivo.episodeStart === 0 && rangeAtivo.episodeEnd === 0) {
                        episodioCorreto = undefined;
                    }
                    else if (rangeAtivo !== undefined && targetEpisodio != undefined && (targetEpisodio < rangeAtivo.episodeStart || targetEpisodio > rangeAtivo.episodeEnd)) {
                        posicao = inicioProtetor !== -1 ? inicioProtetor + 14 : fim;
                        continue;
                    }
                    else {
                        episodioCorreto = targetEpisodio;
                    }
                    if (inicioProtetor !== -1) {
                        let acharLinhaProtetor = inicioProtetor + 14;
                        logger.debug("Quero ver esse protetor + 14 ai: ", acharLinhaProtetor);
                        inicio = acharLinhaProtetor;
                        let fimProtetor = baixarHTML.data.indexOf('"', inicio);
                        let acharProtetor = baixarHTML.data.substring(fimProtetor, inicio);
                        let magnetOficial;
                        let esperaONavegadorAbrir;
                        try {
                            esperaONavegadorAbrir = await playwright_1.chromium.launch({
                                headless: true,
                                args: ['--headless=new', '--disable-gpu', '--no-sandbox']
                            });
                            let esperarAbrirAba = await esperaONavegadorAbrir.newPage();
                            let irParaOLink = await esperarAbrirAba.goto(acharProtetor);
                            logger.debug('[BLUDV] pós-goto protetor', {
                                url: esperarAbrirAba.url(),
                                titulo: await esperarAbrirAba.title().catch(() => '(sem título)'),
                            });
                            let botãoDoPrimeiroLInk = "a.btn--principal";
                            let abrirPrimeiroBotao = esperarAbrirAba.locator(botãoDoPrimeiroLInk);
                            let pegarLink = await abrirPrimeiroBotao.getAttribute('href');
                            if (pegarLink === null)
                                throw new Error('Link do primeiro botão não encontrado');
                            let entrarNoLik = await esperarAbrirAba.goto(pegarLink);
                            let textoSegundoBotao = "a.uix-cta";
                            let esperar10segundos = await esperarAbrirAba.waitForTimeout(3000);
                            let pegarLinkSegundoBotao = undefined;
                            let abrirSegundoroBotao = esperarAbrirAba.locator(textoSegundoBotao);
                            const RETRY_TOQUE_MS = 20000;
                            const MAX_TOQUE_MS = 180000;
                            const MAX_AGUARDE_MS = 180000;
                            let cliques = 0;
                            let ultimoClique = 0;
                            let ultimoTexto = '';
                            let viuAguarde = false;
                            let aguardeInicio = 0;
                            const inicioLoop = Date.now();
                            while (!pegarLinkSegundoBotao) {
                                const elapsed = Date.now() - inicioLoop;
                                if (!viuAguarde && elapsed > MAX_TOQUE_MS) {
                                    logger.debug('[BLUDV] TIMEOUT em Toque');
                                    break;
                                }
                                if (viuAguarde && Date.now() - aguardeInicio > MAX_AGUARDE_MS) {
                                    logger.debug('[BLUDV] TIMEOUT em Aguarde');
                                    break;
                                }
                                const texto = await abrirSegundoroBotao.innerText().catch(() => '');
                                if (texto !== ultimoTexto) {
                                    logger.debug('[BLUDV] texto do 2º botão:', JSON.stringify(texto), `(elapsed=${elapsed}ms)`);
                                    if (texto.includes('Aguarde') && !viuAguarde) {
                                        viuAguarde = true;
                                        aguardeInicio = Date.now();
                                        logger.debug(`[BLUDV] Aguarde detectado ${ultimoClique ? Date.now() - ultimoClique : '?'}ms após último clique`);
                                    }
                                    ultimoTexto = texto;
                                }
                                if (texto.includes('Toque') && !viuAguarde) {
                                    if (ultimoClique === 0 || Date.now() - ultimoClique >= RETRY_TOQUE_MS) {
                                        cliques++;
                                        await abrirSegundoroBotao.click({ force: true, noWaitAfter: true }).catch(e => logger.debug('[BLUDV] click erro:', e.message));
                                        ultimoClique = Date.now();
                                        logger.debug(`[BLUDV] clique #${cliques} no 2º botão (elapsed=${elapsed}ms)`);
                                    }
                                }
                                await esperarAbrirAba.waitForTimeout(1000);
                                pegarLinkSegundoBotao = await abrirSegundoroBotao.getAttribute('href').catch(() => null);
                            }
                            if (!pegarLinkSegundoBotao)
                                throw new Error('Link do segundo botão não encontrado');
                            let entrarUltimoLink = await esperarAbrirAba.goto(pegarLinkSegundoBotao);
                            let textoTerceiroBotao = "a.btn--principal";
                            let abrirTerceiroBotao = esperarAbrirAba.locator(textoTerceiroBotao);
                            let novoLink = await abrirTerceiroBotao.getAttribute('href');
                            if (novoLink === null)
                                throw new Error('Link do terceiro botão não encontrado');
                            let entrarNoPenultimoLink = await esperarAbrirAba.goto(novoLink);
                            let htmlfinal = await esperarAbrirAba.content();
                            let pegarIniciomagnet = htmlfinal.indexOf("magnet:?xt=");
                            let pegarFinalMagnet = htmlfinal.indexOf('"', pegarIniciomagnet);
                            let pegarMagnetFinal = htmlfinal.substring(pegarIniciomagnet, pegarFinalMagnet);
                            magnetOficial = pegarMagnetFinal;
                            logger.debug("o que tem lá: ", magnetOficial);
                        }
                        catch (e) {
                            logger.error('[BLUDV] erro no fluxo do protetor', {
                                erro: e instanceof Error ? e.message : String(e),
                                stack: e instanceof Error ? e.stack : undefined,
                            });
                            posicao = inicioProtetor !== -1 ? inicioProtetor + 14 : fim;
                            continue;
                        }
                        finally {
                            if (esperaONavegadorAbrir) {
                                await esperaONavegadorAbrir.close().catch(() => { });
                            }
                        }
                        if (!magnetOficial) {
                            posicao = inicioProtetor !== -1 ? inicioProtetor + 14 : fim;
                            continue;
                        }
                        acharMagnet = magnetOficial;
                        inicio = inicioProtetor;
                        fim = fimProtetor;
                    }
                    if (posicao === 0) {
                        let maiorValor = Math.max(posicao, inicio);
                        let contextoDiminuido = maiorValor - 200;
                        if (contextoDiminuido < 0) {
                            posicao = 0;
                        }
                        else {
                            posicao = contextoDiminuido;
                        }
                    }
                    if (inicio < 0)
                        break;
                    const contextoEntreMagnets = baixarHTML.data.substring(posicao, inicio);
                    let acharIdiomaContexto = (0, TechnicalWords_1.extrairIdioma)(contextoEntreMagnets);
                    logger.debug("Ver se idioma tá correto: ", acharIdiomaContexto);
                    if (acharIdiomaContexto === "desconhecido") {
                        const idiomaDoPost = (0, TechnicalWords_1.extrairIdioma)(postHtmlFinal ?? '');
                        acharIdiomaContexto = idiomaDoPost;
                    }
                    const chamarDetectorQualidade = qualityDetector_js_1.QualityDetector.getInstance();
                    let qualidadeFinal = chamarDetectorQualidade.extractQuality(contextoEntreMagnets);
                    logger.debug("Verificar qualidade Certa: ", qualidadeFinal);
                    let acharSize = (0, TechnicalWords_1.extrairTamanhoMagnets)(contextoEntreMagnets);
                    logger.debug("Ver o tamanhho que ele extraiu: ", acharSize);
                    logger.debug('Posição do magnet', acharMagnet);
                    magnetsEContexto.push({
                        magnet: acharMagnet.replace(/&amp;/g, '&'),
                        contexto: contextoEntreMagnets,
                        size: acharSize ?? 'N/A',
                        quality: qualidadeFinal,
                        episode: episodioCorreto,
                        provider: "Bludv",
                        language: acharIdiomaContexto,
                        seeders: 0,
                        leechers: 0,
                        confidence: 0.7,
                        relevanceScore: 0,
                        sizeInBytes: 0,
                        type: type,
                        lastUpdated: new Date(),
                        year: anoPostOriginal,
                        title: tituloOriginalPost,
                        htmlTitle: postHtmlFinal,
                    });
                    posicao = fim;
                }
                logger.debug("magnetsirados: ", magnetsEContexto);
            }
            return magnetsEContexto;
        }
        catch (erro) {
            logger.error('[BLUDV] erro no search', {
                erro: erro instanceof Error ? erro.message : String(erro),
                jaAchou: magnetsEContexto.length,
            });
            return magnetsEContexto;
        }
        finally {
        }
    }
}
exports.BludvScraper = BludvScraper;
