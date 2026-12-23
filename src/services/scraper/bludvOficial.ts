import dns, { promises } from 'dns';
import https, { Agent } from 'https';
import tls from 'tls';
import { chromium } from 'playwright';
import * as cheerio from 'cheerio';
import axios from 'axios';
import { EpisodeRange, extrairAno, extrairIdioma, extrairRangeEpisodios, extrairTamanhoMagnets, isCollectionTitle, TipoConteudo } from '../../titulos/TechnicalWords.js';
import { QualityDetector } from '../../lib/qualityDetector.js'
import { match } from 'assert';
import { link } from 'fs';
import { Logger } from '../../utils/logger.js';

const logger = new Logger('BLUDV');

//Primeiro de tudo nós setamos os servers que vamos usar no lugar dos atuais.
dns.setServers(['8.8.8.8', '1.1.1.1'])

class DnsAgent extends https.Agent {

    createConnection(options: any, callback?: any) {
        // essa variável vai receber o dominio do site atual.
        const nomedoHost = options.hostname || options.host || '';

        // Nos vaoms usar isso aqui para descobrir qual é o IP do dominio.
        // dois parametros, erro e o endereco. O resultado do IP vai para o endereco.
        dns.resolve4(nomedoHost, function (err, endereco) {

            if (err) return callback(err)
            if (endereco[0]) { // esse if vai pegar o primeiro ip do array que veio do dominio.
                const ip = endereco[0]
                const socket = tls.connect({ //tls tem que se conectar a esse dominio. Ele é um objeto com 4 chaves.
                    host: ip,
                    port: options.port || 443,
                    // Servername serve para especificar de qual  lugar queremos pegar o IP. o IP está guardaddo no nomedoHost
                    servername: nomedoHost,
                    rejectUnauthorized: false
                },
                    function () { // se der certo tudo, ele retorna o callback
                        callback(null, socket)
                    });
                socket.on('error', callback);

            };


        });
        return undefined
    };
};

const dnsAgent = new DnsAgent(); // a gente vai passar essa constant depois num objeto {http: (nomedaconstante)}

let querysParadas = new Map<string, number>();
const tempoDefinidoMS = 30 * 60 * 1000;


export class BludvScraper {
    async search(query: string,
        type: 'movie' | 'series',
        targetSeason?: number,
        targetYear?: number,
        searchQueries?: string[],
        imdbId?: string,
        mediaType?: TipoConteudo,
        targetEpisodio?: number
    ) {
        logger.info(`[BLUDV] search: "${query}" (${type}) imdb=${imdbId ?? '-'} S${targetSeason ?? '-'}E${targetEpisodio ?? '-'} ano=${targetYear ?? '-'} queries=${searchQueries?.length ?? 0}`);
        let magnetsEContexto = [];

        try {

            let linksDosPosts: string[] = []

            for (let queryPrimaria of searchQueries ?? []) {

                const valorGuardado = querysParadas.get(queryPrimaria)
                if (valorGuardado !== undefined && valorGuardado > Date.now()) {
                    logger.info(`[BLUDV] QUERY CACHEADA — PULA`, { query: queryPrimaria })
                    continue
                } else if (valorGuardado !== undefined) {
                    querysParadas.delete(queryPrimaria)   // expirou, limpa
                }


                // AQUI O BICHO VAI PEGAR
                let urlBaseBludv = "https://bludv3.com/?s="  // url de pesquisa do bludv
                const queryOriginal = queryPrimaria
                logger.debug("Que tem nas querys? ", queryOriginal)

                let deixarTudoMinusculo = queryOriginal.toLowerCase()
                let arrayDasQuerys: string[] = deixarTudoMinusculo.split(" ")
                let urlCompleta = urlBaseBludv + encodeURIComponent(queryOriginal)  // EncodeURIComponent basicamente transforma o texto numa url legal, botando %20 nos espaços etc
                logger.debug(urlCompleta)

                const baixarUrlDaPagina = await axios.get(urlCompleta);
                let verHtmlPagina = await baixarUrlDaPagina.data
                // logger.debug(verHtmlPagina)
                let $ = cheerio.load(baixarUrlDaPagina.data);


                let achouAlgoNestaQuery = false

                //. (ponto) = "tem essa classe" espaço = "está dentro de"
                $('article').each(function (index, elemento) {
                    let link = $(elemento).find('a').eq(0).attr('href');
                    logger.debug("Ver o link: ", link)

                    let verCollction = $(elemento).find('a').eq(0).text()
                    let coleçãoDetectada = isCollectionTitle(verCollction, type)


                    const textoDoLink = $(elemento).text();

                    // lembra que ponto (.) é uma classe? então  a gente usa ponto (.) nome da classe que estamos atrá.
                    let imdbPost = $(elemento).find(".bp-imdb a").attr('href')
                    logger.debug("Imdb do post é esse aqui: ", imdbPost, "mas o imdb pedido foi esse: ", imdbId)

                    if (coleçãoDetectada === true && link !== undefined) {
                        achouAlgoNestaQuery = true
                        if (!linksDosPosts.includes(link)) {
                            linksDosPosts.push(link)
                        }
                    }


                    //  push com !linksDosPosts.includes(link) garante que o mesmo link não entra duas vezes
                    if (imdbId && imdbPost?.includes(imdbId) && link !== undefined) {
                        achouAlgoNestaQuery = true
                        if (!linksDosPosts.includes(link)) {
                            linksDosPosts.push(link)
                        }

                    } else if (imdbPost === undefined) {

                        logger.debug("Sem imdb no article — vai validar pelo ano")

                        // verificar o ano do post
                        // 1. Pega o texto achatado do article
                        const textoPagina = $(elemento).text();

                        // 2. Localiza o "Lançamento:" no texto
                        let acharInicioAno: number | undefined = textoPagina.indexOf("Lançamento:");
                        if (acharInicioAno < 0) {
                            logger.debug("Não achou 'Lançamento:' no article — pula")
                            acharInicioAno = undefined
                        } else {
                            let anoDoPost = textoPagina.substring(acharInicioAno, acharInicioAno + 150);
                            logger.debug("Texto do ano no article: ", anoDoPost)
                            let anos = extrairAno(anoDoPost)
                            logger.debug("Anos extraídos do article: ", anos)
                            if (anos !== undefined) {
                                let anoMinimo = Math.min(...anos);
                                let anoMaximo = Math.max(...anos);
                                logger.debug(`Range de ano do article: ${anoMinimo} - ${anoMaximo} | targetYear: ${targetYear}`)

                                if (targetYear !== undefined && targetYear <= anoMaximo && targetYear >= anoMinimo && link !== undefined) {
                                    logger.debug("Ano bateu — push do link: ", link)
                                    achouAlgoNestaQuery = true
                                    if (!linksDosPosts.includes(link)) {
                                        linksDosPosts.push(link)
                                    }
                                } else {
                                    logger.debug("Ano NÃO bateu — pula article")
                                    return  // como se fosse o continue do loop de posts: pula esse article
                                }
                            } else {
                                logger.debug("Não extraiu ano nenhum — pula article")
                                return  // como se fosse o continue do loop de posts: pula esse article
                            }
                        }
                    }

                });
                logger.debug("linkposts: ", linksDosPosts)

                if (achouAlgoNestaQuery === false) {
                    querysParadas.set(queryPrimaria, Date.now() + tempoDefinidoMS)
                    logger.info('BLUDV criou cache negativo', { query: queryPrimaria, expiraEm: Date.now() + tempoDefinidoMS })
                }

            }

            // axios tem dois parametros. precisamos passar a URL e depois o  objetodo http agent, para podermos usar o dns personalizado.
            // Obs: os https tem que bater, tanto o https do site quando o do agent. (se atendte ao "s")

            logger.debug("ENTROU NO FOR! ENTROU NO POST!!")
            for (let links of linksDosPosts) {

                //  analisarAxios tá com o array completo de posts, ok, vamos acessar o primeiro post e baixar ele pelo link.
                // const postAtual = analisarOAxios.link
                let baixarHTML = await axios.get(links, { httpsAgent: dnsAgent });
                //logger.debug(cheerio.load(baixarHTML.data)('body').text())
                //vamos achar a posiçõa do magnet no post. uma util para poder usar varias vezes.

                // vamos achar a posição desse magnet e seu string "" que guarda ele dentro
                let posicao = 0

                logger.debug('Antes precisa verificar imdb, ano e titulo, se tudo passar! então ele vai para o magnet');

                //titulo do post  principal
                let postHtmlFinal = undefined
                let inicioTituloHtml = baixarHTML.data.indexOf('<h1 class="post-titulo">');
                if (inicioTituloHtml < 0) {
                    inicioTituloHtml = undefined
                } else {
                    let iniciohtmlPost = inicioTituloHtml + 24
                    let finalTituloHtml = baixarHTML.data.indexOf("</h1>", iniciohtmlPost);
                    let tituloHtmlCompleto = baixarHTML.data.substring(iniciohtmlPost, finalTituloHtml);
                    postHtmlFinal = tituloHtmlCompleto
                }
                logger.debug(postHtmlFinal)

                // titulo do post original
                let tituloOriginalPost = undefined
                let tituloPostInicio = baixarHTML.data.indexOf('<div class="bp-titulo">');
                if (tituloPostInicio < 0) {
                    tituloPostInicio = undefined
                } else {
                    let tituloPostCortado = tituloPostInicio + 23
                    let tituloPostFinal = baixarHTML.data.indexOf('</div>', tituloPostCortado);
                    let tituloPost = baixarHTML.data.substring(tituloPostCortado, tituloPostFinal);
                    tituloOriginalPost = tituloPost
                }
                logger.debug(tituloOriginalPost)

                let ehColecao = tituloOriginalPost !== undefined && isCollectionTitle(tituloOriginalPost, type)


                // verificar o ano do post
                // 1. Pega o texto achatado da página
                const textoPagina = cheerio.load(baixarHTML.data)('body').text();

                // 2. Localiza o "Lançamento:" no texto
                let anoPostOriginal: number | undefined
                let acharInicioAno: number | undefined = textoPagina.indexOf("Lançamento:");
                if (acharInicioAno < 0) {
                    acharInicioAno = undefined
                } else {
                    let anoDoPost = textoPagina.substring(acharInicioAno, acharInicioAno + 150);
                    let anos = extrairAno(anoDoPost)
                    if (anos !== undefined) {
                        let anoMinimo = Math.min(...anos);
                        let anoMaximo = Math.max(...anos);

                        if (targetYear !== undefined && targetYear <= anoMaximo && targetYear >= anoMinimo) {
                            anoPostOriginal = targetYear

                        } else {
                            continue
                        }
                    } else {
                        continue
                    }
                }
                logger.debug("Ver ano post: ", anoPostOriginal)


                // verificar o imdb corretamente
                let imdbFinal = undefined
                let seTiverValidarImdb = baixarHTML.data.indexOf("imdb.com");

                if (seTiverValidarImdb < 0) {
                    seTiverValidarImdb = undefined
                } else {

                    let verificarFinalImdb = baixarHTML.data.indexOf('"', seTiverValidarImdb);
                    let imdbCompletoPost = baixarHTML.data.substring(seTiverValidarImdb, verificarFinalImdb);
                    imdbFinal = imdbCompletoPost
                }

                if (ehColecao || imdbFinal === undefined || imdbFinal.includes(imdbId)) {
                } else {
                    continue
                }
                logger.debug(imdbFinal)

                // a gente guarda a posição do magnet
                logger.debug('Vai Procurar magnets')
                // sempre é true enquanto o break ainda não rolou!!!

                // Acha TODAS as sessões legendadas do post (pode ter mais de uma!)
                let acharLegendas = baixarHTML.data.matchAll(/<div class="bp-dl-cab"[^<]*?LEGENDAD./g);
                let arrayLegendas = acharLegendas.next().value
                logger.debug(`tem legenda? ${arrayLegendas ? 'sim' : 'não'}`)

                // guarda todos os ranges de legenda, cada um com inicio e fim
                let rangesLegendas: { inicio: number, fim: number }[] = []

                while (arrayLegendas !== undefined) {
                    let inicioLegenda = arrayLegendas.index
                    let fimLegenda = baixarHTML.data.indexOf('<div class="bp-dl-grupo"', inicioLegenda)
                    if (fimLegenda < 0) {
                        fimLegenda = baixarHTML.data.length
                    }
                    rangesLegendas.push({ inicio: inicioLegenda, fim: fimLegenda })
                    arrayLegendas = acharLegendas.next().value
                }

                // aqui ele precisa atualizar episodio.
                let episodioCorreto: number | undefined
                let episodioSalvoAtual: EpisodeRange | undefined
                let seasonCorreto: number | undefined                    // adicionar season nesse pois é importante!


                while (true) {
                    // "posicao" vai vir com a informação atualizada dizendo a ultima posição salva do magnet, fazendo o loop continuar pegando o proximo magnet
                    let inicioProtetor = baixarHTML.data.indexOf('magnet" href="https://bludv3.', posicao);
                    let inicio = baixarHTML.data.indexOf('magnet:?xt=', posicao);

                    // Guardar pro contexto de episodio.
                    if (inicioProtetor === -1 && inicio === -1) break

                    // ou seja, ele começa de magnet.... e vai até achar a primeira o " da string que o guarda
                    let fim = baixarHTML.data.indexOf('"', inicio);

                    let acharMagnet = baixarHTML.data.substring(inicio, fim);

                    //Tudo aqui é para achar contexto de episodio.
                    let acharContextoEpisodio = baixarHTML.data.substring(posicao, inicioProtetor !== -1 ? inicioProtetor : inicio)

                    if (posicao === 0) {

                        let valorContextoMaior = Math.max(posicao, inicioProtetor !== -1 ? inicioProtetor : inicio) // ele pega o maior valor, no caso a  posição do primeiro magnet

                        let contextoDiminuido = Math.max(0, valorContextoMaior - 200)
                        acharContextoEpisodio = baixarHTML.data.substring(contextoDiminuido, inicioProtetor !== -1 ? inicioProtetor : inicio)
                    }

                    logger.debug('contexto episodio:', acharContextoEpisodio)

                    // aqui ele vê se o magnet atual cai dentro de QUALQUER range de legenda
                    let rangeLegendaAtual = rangesLegendas.find(function (valorRange) {
                        return (inicio >= valorRange.inicio && inicio < valorRange.fim) || (inicioProtetor >= valorRange.inicio && inicioProtetor < valorRange.fim)
                    })

                    if (rangeLegendaAtual !== undefined) {
                        posicao = rangeLegendaAtual.fim;
                        continue
                    }

                    let verificarEpisodioCerto = extrairRangeEpisodios(acharContextoEpisodio)

                    if (verificarEpisodioCerto !== null) {
                        episodioSalvoAtual = verificarEpisodioCerto
                    }

                    const rangeAtivo = verificarEpisodioCerto ?? episodioSalvoAtual
                    // logger.debug("Ver oque o range eps tá salvando: ", rangeAtivo);

                    if (rangeAtivo === undefined) {
                        seasonCorreto = undefined
                    } else if (targetSeason !== undefined && rangeAtivo.seasonStart > 0 && rangeAtivo.seasonStart !== targetSeason) {
                        posicao = fim
                        continue
                    } else if (rangeAtivo.seasonStart > 0) {
                        seasonCorreto = rangeAtivo.seasonStart
                    } else {
                        seasonCorreto = targetSeason
                    }

                    if (rangeAtivo === undefined) {
                        episodioCorreto = undefined

                    } else if (rangeAtivo !== undefined && rangeAtivo.episodeStart === 0 && rangeAtivo.episodeEnd === 0) {
                        episodioCorreto = undefined

                        // se não for o episodio certo, atualiza a posição, parte pro proximo.
                    } else if (rangeAtivo !== undefined && targetEpisodio != undefined && (targetEpisodio < rangeAtivo.episodeStart || targetEpisodio > rangeAtivo.episodeEnd)) {
                        posicao = inicioProtetor !== -1 ? inicioProtetor + 14 : fim
                        continue
                    } else {
                        episodioCorreto = targetEpisodio
                    }


                    // depois usamos a posição do magent no segundo parametro, para poder buscar a string "

                    // acharMagnet vai pegar a posição exata do magnet no html e entregar

                    if (inicioProtetor !== -1) {
                        let acharLinhaProtetor = inicioProtetor + 14
                        logger.debug("Quero ver esse protetor + 14 ai: ", acharLinhaProtetor)
                        inicio = acharLinhaProtetor
                        let fimProtetor = baixarHTML.data.indexOf('"', inicio);
                        let acharProtetor = baixarHTML.data.substring(fimProtetor, inicio)

                        let magnetOficial: string | undefined
                        let esperaONavegadorAbrir: Awaited<ReturnType<typeof chromium.launch>> | undefined

                        try {
                            // Pra ele não abrir uma janela na minha caraa gente usa um objeto do playwright
                            esperaONavegadorAbrir = await chromium.launch({
                                headless: true,
                                args: ['--headless=new', '--disable-gpu', '--no-sandbox']
                            }) // mas se quisermos ver o fluxo é só dar um false
                            let esperarAbrirAba = await esperaONavegadorAbrir.newPage(); // isso é um método que tem dentro do playwright, abreu uma nova aba
                            let irParaOLink = await esperarAbrirAba.goto(acharProtetor);  // Ele usa goto para Go to = link (como se a aba do navegador abrisse o link, ainda é a mesma aba)
                            logger.debug('[BLUDV] pós-goto protetor', {
                                url: esperarAbrirAba.url(),
                                titulo: await esperarAbrirAba.title().catch(() => '(sem título)'),
                            })

                            let botãoDoPrimeiroLInk = "a.btn--principal"
                            let abrirPrimeiroBotao = esperarAbrirAba.locator(botãoDoPrimeiroLInk) // locator vai achar o botão que tem escrito o txto que puxamos.
                            let pegarLink = await abrirPrimeiroBotao.getAttribute('href')// achamos o botão, pegamos o link dele.
                            if (pegarLink === null) throw new Error('Link do primeiro botão não encontrado') // caso de algum erro.

                            let entrarNoLik = await esperarAbrirAba.goto(pegarLink); // Entramos naquele link novo que pegamos.

                            let textoSegundoBotao = "a.uix-cta" // essa é a classe que o botão usa a. uix-cta. Se mudar em algum momento, nós alteramos aqui.
                            let esperar10segundos = await esperarAbrirAba.waitForTimeout(3000)
                            // logger.debug("Esperar os 10 segundos : ", esperar10segundos)

                            let pegarLinkSegundoBotao: any = undefined
                            let abrirSegundoroBotao = esperarAbrirAba.locator(textoSegundoBotao)

                            const RETRY_TOQUE_MS = 20000
                            const MAX_TOQUE_MS = 180000
                            const MAX_AGUARDE_MS = 180000
                            let cliques = 0
                            let ultimoClique = 0
                            let ultimoTexto = ''
                            let viuAguarde = false
                            let aguardeInicio = 0
                            const inicioLoop = Date.now()

                            while (!pegarLinkSegundoBotao) {
                                const elapsed = Date.now() - inicioLoop
                                if (!viuAguarde && elapsed > MAX_TOQUE_MS) { logger.debug('[BLUDV] TIMEOUT em Toque'); break }
                                if (viuAguarde && Date.now() - aguardeInicio > MAX_AGUARDE_MS) { logger.debug('[BLUDV] TIMEOUT em Aguarde'); break }

                                const texto = await abrirSegundoroBotao.innerText().catch(() => '')
                                if (texto !== ultimoTexto) {
                                    logger.debug('[BLUDV] texto do 2º botão:', JSON.stringify(texto), `(elapsed=${elapsed}ms)`)
                                    if (texto.includes('Aguarde') && !viuAguarde) {
                                        viuAguarde = true
                                        aguardeInicio = Date.now()
                                        logger.debug(`[BLUDV] Aguarde detectado ${ultimoClique ? Date.now() - ultimoClique : '?'}ms após último clique`)
                                    }
                                    ultimoTexto = texto
                                }

                                if (texto.includes('Toque') && !viuAguarde) {
                                    if (ultimoClique === 0 || Date.now() - ultimoClique >= RETRY_TOQUE_MS) {
                                        cliques++
                                        await abrirSegundoroBotao.click({ force: true, noWaitAfter: true }).catch(e => logger.debug('[BLUDV] click erro:', e.message))
                                        ultimoClique = Date.now()
                                        logger.debug(`[BLUDV] clique #${cliques} no 2º botão (elapsed=${elapsed}ms)`)
                                    }
                                }

                                await esperarAbrirAba.waitForTimeout(1000)
                                pegarLinkSegundoBotao = await abrirSegundoroBotao.getAttribute('href').catch(() => null)
                            }

                            if (!pegarLinkSegundoBotao) throw new Error('Link do segundo botão não encontrado') // caso de algum erro.

                            let entrarUltimoLink = await esperarAbrirAba.goto(pegarLinkSegundoBotao);
                            // logger.debug("Ver o ultimo log: ", entrarUltimoLink);

                            let textoTerceiroBotao = "a.btn--principal" // alto explicativo, ele procura o texto do terceiro botao
                            let abrirTerceiroBotao = esperarAbrirAba.locator(textoTerceiroBotao);    // método playwright pra abrir o botao com a aba
                            let novoLink = await abrirTerceiroBotao.getAttribute('href')// achamos o botão, pegamos o link dele.
                            if (novoLink === null) throw new Error('Link do terceiro botão não encontrado')
                            let entrarNoPenultimoLink = await esperarAbrirAba.goto(novoLink); // Entramos naquele link novo que pegamos.


                            let htmlfinal = await esperarAbrirAba.content(); //aqui nós usamos o playwrigth pra entregar um texto html final que nos vamos pegar a bosta do magnet

                            let pegarIniciomagnet = htmlfinal.indexOf("magnet:?xt=")
                            let pegarFinalMagnet = htmlfinal.indexOf('"', pegarIniciomagnet)
                            let pegarMagnetFinal = htmlfinal.substring(pegarIniciomagnet, pegarFinalMagnet);

                            magnetOficial = pegarMagnetFinal
                            logger.debug("o que tem lá: ", magnetOficial)


                        } catch (e) {
                            logger.error('[BLUDV] erro no fluxo do protetor', {
                                erro: e instanceof Error ? e.message : String(e),
                                stack: e instanceof Error ? e.stack : undefined,
                            })
                            // Ajustes: não dá throw — pula este magnet e continua o loop pro próximo
                            posicao = inicioProtetor !== -1 ? inicioProtetor + 14 : fim
                            continue
                        } finally {
                            if (esperaONavegadorAbrir) {
                                await esperaONavegadorAbrir.close().catch(() => { })
                            }
                        }

                        if (!magnetOficial) {
                            // Ajustes: em vez de throw, pula o magnet e continua
                            posicao = inicioProtetor !== -1 ? inicioProtetor + 14 : fim
                            continue
                        }

                        acharMagnet = magnetOficial  // substitui o acharmagnet LA de fora do if pelo magnet que achamos
                        inicio = inicioProtetor // substituimos o inicio protetor pelo inicio (numero do index of)
                        fim = fimProtetor  //mesma coisa.
                    }


                    if (posicao === 0) {    // Esse if é para pegar um contexto menor do primeiro magnet no array.

                        let maiorValor = Math.max(posicao, inicio) // ele pega o maior valor, no caso a  posição do primeiro magnet

                        let contextoDiminuido = maiorValor - 200   // faz uma subtração e guarda o valor subtraido na variavel.

                        if (contextoDiminuido < 0) {   // se em algum momento o valor for, ex: -200, ele transforma em 0
                            posicao = 0
                        } else {
                            posicao = contextoDiminuido // se não, posição herda o valor subtraido, pegando um contexto mais tranquilo
                        }
                    }

                    if (inicio < 0) break


                    const contextoEntreMagnets = baixarHTML.data.substring(posicao, inicio); // aqui ele tá pegando a posição final do ultimo torrent até o inicio do proximo e anotando contexto.

                    let acharIdiomaContexto = extrairIdioma(contextoEntreMagnets);
                    logger.debug("Ver se idioma tá correto: ", acharIdiomaContexto)

                    if (acharIdiomaContexto === "desconhecido") {
                        const idiomaDoPost = extrairIdioma(postHtmlFinal ?? '')
                        acharIdiomaContexto = idiomaDoPost
                    }

                    const chamarDetectorQualidade = QualityDetector.getInstance()
                    let qualidadeFinal = chamarDetectorQualidade.extractQuality(contextoEntreMagnets)
                    logger.debug("Verificar qualidade Certa: ", qualidadeFinal)


                    let acharSize = extrairTamanhoMagnets(contextoEntreMagnets);
                    logger.debug("Ver o tamanhho que ele extraiu: ", acharSize)

                    logger.debug('Posição do magnet', acharMagnet);

                    // salva o magnet no array
                    //salva tambem todo o contexto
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
                    })
                    //salva a posição final onde foi achado o magnet
                    posicao = fim

                }

                logger.debug("magnetsirados: ", magnetsEContexto)

            }

            return magnetsEContexto

        } catch (erro) {
            logger.error('[BLUDV] erro no search', {
                erro: erro instanceof Error ? erro.message : String(erro),
                jaAchou: magnetsEContexto.length,
            })
            return magnetsEContexto

        } finally {

        }
    }
}

// const testarArquivo = new BludvScraper();

// (async () => {
//     logger.debug('--- 1ª chamada ---');
//     await testarArquivo.search(
//         'Diários de Um Vampiro',
//         'series',
//         3,
//         2025,
//         [
//             "Diários de Um Vampiro 3ª Temporada",
//             'The Vampire Diaries 3ª Temporada'
//         ],
//         'tt1405406', undefined, 5
//     );
//     logger.debug("Testar o cache negativo")
//         logger.debug('--- 1ª chamada ---');
//     await testarArquivo.search(
//         'Diários de Um Vampiro',
//         'series',
//         3,
//         2025,
//         [
//             "Diários de Um Vampiro 3ª Temporada",
//             'The Vampire Diaries 3ª Temporada'
//         ],
//         'tt1405406', undefined, 5
//     );

// })();