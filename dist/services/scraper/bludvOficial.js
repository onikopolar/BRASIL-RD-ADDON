import dns from 'dns';
import https from 'https';
import tls from 'tls';
import { chromium } from 'playwright';
import * as cheerio from 'cheerio';
import axios from 'axios';
import { extrairAno, extrairIdioma, extrairRangeEpisodios, extrairTamanhoMagnets, isCollectionTitle } from '../../titulos/TechnicalWords.js';
import { QualityDetector } from '../../lib/qualityDetector.js';
import { Logger } from '../../utils/logger.js';
import { transformarQueryParte } from '../../titulos/extrairNumeroParte.js';
const logger = new Logger('BLUDV');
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
                    rejectUnauthorized: true
                }, function () {
                    callback(null, socket);
                });
                socket.on('error', callback);
            }
            else if (endereco.length === 0) {
                return callback(new Error('DNS resolveu vazio: ' + nomedoHost));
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
const TIMEOUT_AXIOS_MS = 15000;
function limparQuerysExpiradas() {
    const agora = Date.now();
    for (const [queryGuardada, expira] of querysParadas) {
        if (expira <= agora) {
            querysParadas.delete(queryGuardada);
        }
    }
}
const MAXIMO_NAVEGADORES_ABERTOS = 2;
let navegadoresAbertos = 0;
let esperandoVaga = [];
async function pegarVagaDeNavegador() {
    if (navegadoresAbertos < MAXIMO_NAVEGADORES_ABERTOS) {
        navegadoresAbertos++;
        return;
    }
    await new Promise(function (resolve) {
        esperandoVaga.push(resolve);
    });
}
function liberarVagaDeNavegador() {
    const proximoDaFila = esperandoVaga.shift();
    if (proximoDaFila) {
        proximoDaFila();
    }
    else {
        navegadoresAbertos--;
    }
}
const TEMPO_CACHE_MAGNET_MS = 6 * 60 * 60 * 1000;
const magnetsResolvidos = new Map();
const resolucoesEmAndamento = new Map();
function limparMagnetsExpirados() {
    const agora = Date.now();
    for (const [urlGuardada, dados] of magnetsResolvidos) {
        if (dados.expira <= agora) {
            magnetsResolvidos.delete(urlGuardada);
        }
    }
}
async function abrirNavegadorEPegarMagnet(urlProtetor) {
    await pegarVagaDeNavegador();
    let esperaONavegadorAbrir;
    try {
        esperaONavegadorAbrir = await chromium.launch({
            headless: true,
            args: ['--headless=new', '--disable-gpu', '--no-sandbox']
        });
        let esperarAbrirAba = await esperaONavegadorAbrir.newPage();
        let irParaOLink = await esperarAbrirAba.goto(urlProtetor);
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
        await esperarAbrirAba.waitForSelector('a.uix-cta', { timeout: 5000 }).catch(() => { });
        let pegarLinkSegundoBotao = undefined;
        let abrirSegundoroBotao = esperarAbrirAba.locator(textoSegundoBotao);
        const RETRY_TOQUE_MS = 15000;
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
        if (pegarIniciomagnet < 0)
            throw new Error('Magnet não encontrado no html final');
        let pegarFinalMagnet = htmlfinal.indexOf('"', pegarIniciomagnet);
        let pegarMagnetFinal = htmlfinal.substring(pegarIniciomagnet, pegarFinalMagnet);
        return pegarMagnetFinal;
    }
    finally {
        if (esperaONavegadorAbrir) {
            await esperaONavegadorAbrir.close().catch(() => { });
        }
        liberarVagaDeNavegador();
    }
}
async function resolverLinkProtegido(urlProtetor) {
    const magnetGuardado = magnetsResolvidos.get(urlProtetor);
    if (magnetGuardado !== undefined && magnetGuardado.expira > Date.now()) {
        logger.info('[BLUDV] MAGNET CACHEADO — pula o navegador', { url: urlProtetor });
        return magnetGuardado.magnet;
    }
    else if (magnetGuardado !== undefined) {
        magnetsResolvidos.delete(urlProtetor);
    }
    const jaEstaAbrindo = resolucoesEmAndamento.get(urlProtetor);
    if (jaEstaAbrindo !== undefined) {
        logger.info('[BLUDV] Link já está sendo resolvido — espera o mesmo resultado', { url: urlProtetor });
        return jaEstaAbrindo;
    }
    const novaResolucao = abrirNavegadorEPegarMagnet(urlProtetor)
        .then(function (magnetEncontrado) {
        if (magnetEncontrado && magnetEncontrado.startsWith('magnet:?xt=')) {
            limparMagnetsExpirados();
            magnetsResolvidos.set(urlProtetor, {
                magnet: magnetEncontrado,
                expira: Date.now() + TEMPO_CACHE_MAGNET_MS
            });
        }
        return magnetEncontrado;
    })
        .finally(function () {
        resolucoesEmAndamento.delete(urlProtetor);
    });
    resolucoesEmAndamento.set(urlProtetor, novaResolucao);
    return novaResolucao;
}
export class BludvScraper {
    async search(query, type, targetSeason, targetYear, searchQueries, imdbId, mediaType, targetEpisodio) {
        logger.info(`[BLUDV] search: "${query}" (${type}) imdb=${imdbId ?? '-'} S${targetSeason ?? '-'}E${targetEpisodio ?? '-'} ano=${targetYear ?? '-'} queries=${searchQueries?.length ?? 0}`);
        let magnetsEContexto = [];
        limparQuerysExpiradas();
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
                    logger.info(`[BLUDV] QUERY CACHEADA — PULA`, { query: queryPrimaria });
                    continue;
                }
                else if (valorGuardado !== undefined) {
                    querysParadas.delete(queryPrimaria);
                }
                let urlBaseBludv = "https://bludv4.com/?s=";
                const queryOriginal = queryPrimaria;
                logger.debug("Que tem nas querys? ", queryOriginal);
                const queryParaBuscar = transformarQueryParte(queryOriginal);
                let deixarTudoMinusculo = queryOriginal.toLowerCase();
                let arrayDasQuerys = deixarTudoMinusculo.split(" ");
                let urlCompleta = urlBaseBludv + encodeURIComponent(queryOriginal);
                logger.debug(urlCompleta);
                let baixarUrlDaPagina;
                try {
                    baixarUrlDaPagina = await axios.get(urlCompleta, { timeout: TIMEOUT_AXIOS_MS });
                }
                catch (erroBusca) {
                    logger.error('[BLUDV] erro ao baixar a página de busca', {
                        query: queryPrimaria,
                        erro: erroBusca instanceof Error ? erroBusca.message : String(erroBusca),
                    });
                    continue;
                }
                let verHtmlPagina = await baixarUrlDaPagina.data;
                let $ = cheerio.load(baixarUrlDaPagina.data);
                let achouAlgoNestaQuery = false;
                $('article').each(function (index, elemento) {
                    let link = $(elemento).find('a').eq(0).attr('href');
                    logger.debug("Ver o link: ", link);
                    let verCollction = $(elemento).find('a').eq(0).text();
                    let coleçãoDetectada = isCollectionTitle(verCollction, type);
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
                            logger.debug('anoDoPost:', JSON.stringify(anoDoPost));
                            let anos = extrairAno(anoDoPost);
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
            for (let links of linksDosPosts) {
                let baixarHTML;
                try {
                    baixarHTML = await axios.get(links, { httpsAgent: dnsAgent, timeout: TIMEOUT_AXIOS_MS });
                }
                catch (erroPost) {
                    logger.error('[BLUDV] erro ao baixar o post', {
                        link: links,
                        erro: erroPost instanceof Error ? erroPost.message : String(erroPost),
                    });
                    continue;
                }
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
                let ehColecao = tituloOriginalPost !== undefined && isCollectionTitle(tituloOriginalPost, type);
                const textoPagina = cheerio.load(baixarHTML.data)('body').text();
                let anoPostOriginal;
                let acharInicioAno = textoPagina.indexOf("Lançamento:");
                if (acharInicioAno < 0) {
                    acharInicioAno = undefined;
                }
                else {
                    let anoDoPost = textoPagina.substring(acharInicioAno, acharInicioAno + 150);
                    anoDoPost = anoDoPost.replace(/((?:19|20)\d{2})(?=[A-Za-zÀ-ÿ])/g, '$1 ');
                    logger.debug('anoDoPost:', JSON.stringify(anoDoPost));
                    let anos = extrairAno(anoDoPost);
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
                let seasonCorreto;
                const MAXIMO_DE_VOLTAS = 2000;
                let voltasNoLoop = 0;
                let posicaoDaVoltaAnterior = -1;
                while (true) {
                    voltasNoLoop++;
                    if (voltasNoLoop > MAXIMO_DE_VOLTAS) {
                        logger.error('[BLUDV] loop de magnets passou do limite de voltas — saindo', { link: links, voltas: voltasNoLoop });
                        break;
                    }
                    if (posicao <= posicaoDaVoltaAnterior) {
                        logger.error('[BLUDV] posição não avançou no loop de magnets — saindo', { link: links, posicao: posicao, anterior: posicaoDaVoltaAnterior });
                        break;
                    }
                    posicaoDaVoltaAnterior = posicao;
                    let inicioProtetor = baixarHTML.data.indexOf('magnet" href="https://bludv4.', posicao);
                    let inicio = baixarHTML.data.indexOf('magnet:?xt=', posicao);
                    if (inicioProtetor === -1 && inicio === -1)
                        break;
                    const usarProtegido = inicioProtetor !== -1 && (inicio === -1 || inicioProtetor < inicio);
                    const posicaoDoMagnet = usarProtegido ? inicioProtetor : inicio;
                    let fim;
                    if (usarProtegido) {
                        fim = baixarHTML.data.indexOf('"', inicioProtetor + 14);
                    }
                    else {
                        fim = baixarHTML.data.indexOf('"', inicio);
                    }
                    let acharContextoEpisodio = baixarHTML.data.substring(posicao, posicaoDoMagnet);
                    if (posicao === 0) {
                        let valorContextoMaior = Math.max(posicao, posicaoDoMagnet);
                        let contextoDiminuido = Math.max(0, valorContextoMaior - 200);
                        acharContextoEpisodio = baixarHTML.data.substring(contextoDiminuido, posicaoDoMagnet);
                    }
                    logger.debug('contexto episodio:', acharContextoEpisodio);
                    let rangeLegendaAtual = rangesLegendas.find(function (valorRange) {
                        return (posicaoDoMagnet >= valorRange.inicio && posicaoDoMagnet < valorRange.fim);
                    });
                    if (rangeLegendaAtual !== undefined) {
                        posicao = rangeLegendaAtual.fim;
                        continue;
                    }
                    let verificarEpisodioCerto = extrairRangeEpisodios(acharContextoEpisodio);
                    if (verificarEpisodioCerto !== null) {
                        episodioSalvoAtual = verificarEpisodioCerto;
                    }
                    const rangeAtivo = verificarEpisodioCerto ?? episodioSalvoAtual;
                    if (rangeAtivo === undefined) {
                        seasonCorreto = undefined;
                    }
                    else if (targetSeason !== undefined && rangeAtivo.seasonStart > 0 && rangeAtivo.seasonStart !== targetSeason) {
                        posicao = usarProtegido ? (inicioProtetor + 14) : fim;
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
                    else if (rangeAtivo !== undefined && rangeAtivo.episodeStart === 0 && rangeAtivo.episodeEnd === 0) {
                        episodioCorreto = undefined;
                    }
                    else if (rangeAtivo !== undefined && targetEpisodio != undefined && (targetEpisodio < rangeAtivo.episodeStart || targetEpisodio > rangeAtivo.episodeEnd)) {
                        posicao = usarProtegido ? (inicioProtetor + 14) : fim;
                        continue;
                    }
                    else {
                        episodioCorreto = targetEpisodio;
                    }
                    let acharMagnet;
                    if (usarProtegido) {
                        let acharLinhaProtetor = inicioProtetor + 14;
                        let acharProtetor = baixarHTML.data.substring(acharLinhaProtetor, fim);
                        let magnetResolvido = await resolverLinkProtegido(acharProtetor);
                        logger.debug("o que tem lá: ", magnetResolvido);
                        if (!magnetResolvido) {
                            posicao = acharLinhaProtetor;
                            continue;
                        }
                        acharMagnet = magnetResolvido;
                    }
                    else {
                        acharMagnet = baixarHTML.data.substring(inicio, fim);
                    }
                    if (posicao === 0) {
                        let maiorValor = Math.max(posicao, posicaoDoMagnet);
                        let contextoDiminuido = maiorValor - 200;
                        if (contextoDiminuido < 0) {
                            posicao = 0;
                        }
                        else {
                            posicao = contextoDiminuido;
                        }
                    }
                    if (posicaoDoMagnet < 0)
                        break;
                    const contextoEntreMagnets = baixarHTML.data.substring(posicao, posicaoDoMagnet);
                    let acharIdiomaContexto = extrairIdioma(contextoEntreMagnets);
                    logger.debug("Ver se idioma tá correto: ", acharIdiomaContexto);
                    if (acharIdiomaContexto === "desconhecido") {
                        const idiomaDoPost = extrairIdioma(postHtmlFinal ?? '');
                        acharIdiomaContexto = idiomaDoPost;
                    }
                    const chamarDetectorQualidade = QualityDetector.getInstance();
                    let qualidadeFinal = chamarDetectorQualidade.extractQuality(contextoEntreMagnets);
                    logger.debug("Verificar qualidade Certa: ", qualidadeFinal);
                    let acharSize = extrairTamanhoMagnets(contextoEntreMagnets);
                    logger.debug("Ver o tamanhho que ele extraiu: ", acharSize);
                    logger.debug('Posição do magnet', acharMagnet);
                    magnetsEContexto.push({
                        magnet: acharMagnet.replace(/&amp;/g, '&'),
                        contexto: contextoEntreMagnets,
                        size: acharSize ?? 'N/A',
                        quality: qualidadeFinal,
                        episode: episodioCorreto,
                        season: seasonCorreto,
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
