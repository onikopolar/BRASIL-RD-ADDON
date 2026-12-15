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
class BludvScraper {
    async search(query, type, targetSeason, targetYear, searchQueries, imdbId, mediaType) {
        try {
            let linksDosPosts = [];
            for (let queryPrimaria of searchQueries ?? []) {
                let urlBaseBludv = "https://bludv3.com/?s=";
                const queryOriginal = queryPrimaria;
                console.log("Que tem nas querys? ", queryOriginal);
                let deixarTudoMinusculo = queryOriginal.toLowerCase();
                let arrayDasQuerys = deixarTudoMinusculo.split(" ");
                let urlCompleta = urlBaseBludv + encodeURIComponent(queryOriginal);
                console.log(urlCompleta);
                const baixarUrlDaPagina = await axios_1.default.get(urlCompleta);
                let verHtmlPagina = await baixarUrlDaPagina.data;
                let $ = cheerio.load(baixarUrlDaPagina.data);
                $('article').each(function (index, elemento) {
                    let link = $(elemento).find('a').eq(0).attr('href');
                    console.log(link);
                    const textoDoLink = $(elemento).text();
                    let imdbPost = $(elemento).find(".bp-imdb a").attr('href');
                    console.log("Imdb do post é esse aqui: ", imdbPost, "mas o imdb pedido foi esse: ", imdbId);
                    if (imdbId && imdbPost?.includes(imdbId) && link !== undefined && !linksDosPosts.includes(link)) {
                        linksDosPosts.push(link);
                    }
                    else if (imdbPost === undefined) {
                        let verSeTem = arrayDasQuerys.some(function (valorQuery) {
                            return Boolean(link?.includes(valorQuery));
                        });
                        if (verSeTem === true && link !== undefined && !linksDosPosts.includes(link)) {
                            linksDosPosts.push(link);
                        }
                    }
                });
                console.log("linkposts: ", linksDosPosts);
            }
            let magnetsEContexto = [];
            console.log("ENTROU NO FOR! ENTROU NO POST!!");
            for (let links of linksDosPosts) {
                let pegarAxios = await axios_1.default.get(links, { httpsAgent: dnsAgent });
                const analisarOAxios = await pegarAxios.data;
                let baixarHTML = await axios_1.default.get(links, { httpsAgent: dnsAgent });
                let posicao = 0;
                console.log('Antes precisa verificar imdb, ano e titulo, se tudo passar! então ele vai para o magnet');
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
                console.log(postHtmlFinal);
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
                console.log(tituloOriginalPost);
                const textoPagina = cheerio.load(baixarHTML.data)('body').text();
                let anoPostOriginal;
                let acharInicioAno = textoPagina.indexOf("Lançamento:");
                if (acharInicioAno < 0) {
                    acharInicioAno = undefined;
                }
                else {
                    let anoDoPost = textoPagina.substring(acharInicioAno, acharInicioAno + 150);
                    if (targetYear !== undefined && anoDoPost?.includes(String(targetYear))) {
                        let anoOficial = (0, TechnicalWords_1.extrairAno)(anoDoPost);
                        if (targetYear !== undefined && anoOficial?.includes(targetYear)) {
                            anoPostOriginal = targetYear;
                        }
                        else {
                            anoPostOriginal = undefined;
                        }
                    }
                    else {
                        continue;
                    }
                }
                console.log(anoPostOriginal);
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
                if (imdbFinal === undefined || imdbFinal.includes(imdbId)) {
                }
                else {
                    continue;
                }
                console.log(imdbFinal);
                console.log('Vai Procurar magnets');
                while (true) {
                    let inicioProtetor = baixarHTML.data.indexOf('magnet" href="', posicao);
                    let inicio = baixarHTML.data.indexOf('magnet:?xt=', posicao);
                    let fim = baixarHTML.data.indexOf('"', inicio);
                    let acharMagnet = baixarHTML.data.substring(inicio, fim);
                    if (inicioProtetor !== -1) {
                        let acharLinhaProtetor = inicioProtetor + 14;
                        inicio = acharLinhaProtetor;
                        let fimProtetor = baixarHTML.data.indexOf('"', inicio);
                        let acharProtetor = baixarHTML.data.substring(fimProtetor, inicio);
                        let esperaONavegadorAbrir = await playwright_1.chromium.launch({ headless: true });
                        let esperarAbrirAba = await esperaONavegadorAbrir.newPage();
                        let irParaOLink = await esperarAbrirAba.goto(acharProtetor);
                        let botãoDoPrimeiroLInk = "a.btn--principal";
                        let abrirPrimeiroBotao = esperarAbrirAba.locator(botãoDoPrimeiroLInk);
                        let pegarLink = await abrirPrimeiroBotao.getAttribute('href');
                        if (pegarLink === null)
                            throw new Error('Link do primeiro botão não encontrado');
                        let entrarNoLik = await esperarAbrirAba.goto(pegarLink);
                        let textoSegundoBotao = "a.uix-cta";
                        let esperar10segundos = await esperarAbrirAba.waitForTimeout(3000);
                        let pegarLinkSegundoBotao = undefined;
                        let tentativas = 100;
                        while (!pegarLinkSegundoBotao && tentativas > 0) {
                            let abrirSegundoroBotao = esperarAbrirAba.locator(textoSegundoBotao);
                            await abrirSegundoroBotao.click({ force: true, noWaitAfter: true });
                            await esperarAbrirAba.waitForTimeout(4000);
                            console.log("Texto do botão (depois):", await abrirSegundoroBotao.innerText().catch(() => "Botão sumiu"));
                            pegarLinkSegundoBotao = await abrirSegundoroBotao.getAttribute('href');
                            tentativas = tentativas - 1;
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
                        let magnetOficial = pegarMagnetFinal;
                        console.log("o que tem lá: ", magnetOficial);
                        await esperaONavegadorAbrir.close();
                        acharMagnet = magnetOficial;
                        inicio = inicioProtetor;
                        fim = fimProtetor;
                    }
                    if (posicao === 0) {
                        let maiorValor = Math.max(posicao, inicio);
                        let contextoDiminuido = maiorValor - 500;
                        if (contextoDiminuido < 0) {
                            posicao = 0;
                        }
                        else {
                            posicao = contextoDiminuido;
                        }
                    }
                    let contextoEntreMagnets = baixarHTML.data.substring(posicao, inicio);
                    if (inicio < 0)
                        break;
                    console.log('Posição do magnet', acharMagnet);
                    magnetsEContexto.push({
                        magnet: acharMagnet.replace(/&amp;/g, '&'),
                        contexto: contextoEntreMagnets,
                        size: "N/A",
                        quality: "HD",
                        provider: "Bludv",
                        language: "Dual Áudio",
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
                console.log("magnetsirados: ", magnetsEContexto);
            }
            return magnetsEContexto;
        }
        catch (erro) {
            return [];
        }
        finally {
        }
    }
}
exports.BludvScraper = BludvScraper;
const testarArquivo = new BludvScraper();
(async () => {
    await testarArquivo.search('Alien', 'movie', 0, 1979, ['Alien'], "tt0078748");
})();
