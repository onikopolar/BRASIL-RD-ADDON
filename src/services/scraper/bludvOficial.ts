import dns, { promises } from 'dns';
import https, { Agent } from 'https';
import tls from 'tls';
import { chromium } from 'playwright';
import * as cheerio from 'cheerio';
import axios from 'axios';
import { extrairAno, TipoConteudo } from '../../titulos/TechnicalWords';
import { searchHdr } from './hdrScraper';



//Primeiro de tudo nós setamos os servers que vamos usar no lugar dos atuais.
if (!process.env.PROXY_URL && !process.env.HTTPS_PROXY && !process.env.HTTP_PROXY) {
  dns.setServers(['8.8.8.8', '1.1.1.1'])
}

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

export class BludvScraper {
    async search(query: string,
        type: 'movie' | 'series',
        targetSeason?: number,
        targetYear?: number,
        searchQueries?: string[],
        imdbId?: string,
        mediaType?: TipoConteudo
    ) {

        try {

            let linksDosPosts: string[] = []

            for (let queryPrimaria of searchQueries ?? []) {

                // AQUI O BICHO VAI PEGAR
                let urlBaseBludv = "https://bludv3.com/?s="  // url de pesquisa do bludv
                const queryOriginal = queryPrimaria
                console.log("Que tem nas querys? ", queryOriginal)

                let deixarTudoMinusculo = queryOriginal.toLowerCase()
                let arrayDasQuerys: string[] = deixarTudoMinusculo.split(" ")
                let urlCompleta = urlBaseBludv + encodeURIComponent(queryOriginal)  // EncodeURIComponent basicamente transforma o texto numa url legal, botando %20 nos espaços etc
                console.log(urlCompleta)

                const baixarUrlDaPagina = await axios.get(urlCompleta);
                let verHtmlPagina = await baixarUrlDaPagina.data
                // console.log(verHtmlPagina)
                let $ = cheerio.load(baixarUrlDaPagina.data);


                //. (ponto) = "tem essa classe" espaço = "está dentro de"
                $('article').each(function (index, elemento) {
                    let link = $(elemento).find('a').eq(0).attr('href');
                    console.log(link)
                    const textoDoLink = $(elemento).text();

                    // lembra que ponto (.) é uma classe? então  a gente usa ponto (.) nome da classe que estamos atrá.
                    let imdbPost = $(elemento).find(".bp-imdb a").attr('href')
                    console.log("Imdb do post é esse aqui: ", imdbPost, "mas o imdb pedido foi esse: ", imdbId)


                    //  push com !linksDosPosts.includes(link) garante que o mesmo link não entra duas vezes
                    if (imdbId && imdbPost?.includes(imdbId) && link !== undefined && !linksDosPosts.includes(link)) {
                        linksDosPosts.push(link)
                    } else if (imdbPost === undefined) {

                        // Ele vai verifciar se alguma palavra da query tem no link
                        let verSeTem = arrayDasQuerys.some(function (valorQuery) {
                            return Boolean(link?.includes(valorQuery));
                        })

                        if (verSeTem === true && link !== undefined && !linksDosPosts.includes(link)) {
                            linksDosPosts.push(link)
                        }
                    }

                });
                console.log("linkposts: ", linksDosPosts)

            }

            // axios tem dois parametros. precisamos passar a URL e depois o  objetodo http agent, para podermos usar o dns personalizado.
            // Obs: os https tem que bater, tanto o https do site quando o do agent. (se atendte ao "s")

            let magnetsEContexto = [];


            console.log("ENTROU NO FOR! ENTROU NO POST!!")
            for (let links of linksDosPosts) {

                let pegarAxios = await axios.get(links, { httpsAgent: dnsAgent }) //passamos a variavel do loop ali em cima, viu? legal né
                //console.log("resultado: ", pegarAxios)  //só para verificar se o status está 200

                // também para pegar o data: Em axios, um array de objeto fica no data:
                const analisarOAxios = await pegarAxios.data
                // console.log('Posts', analisarOAxios)

                //  analisarAxios tá com o array completo de posts, ok, vamos acessar o primeiro post e baixar ele pelo link.
                // const postAtual = analisarOAxios.link
                let baixarHTML = await axios.get(links, { httpsAgent: dnsAgent });
                //console.log(cheerio.load(baixarHTML.data)('body').text())
                //vamos achar a posiçõa do magnet no post. uma util para poder usar varias vezes.

                // vamos achar a posição desse magnet e seu string "" que guarda ele dentro
                let posicao = 0

                console.log('Antes precisa verificar imdb, ano e titulo, se tudo passar! então ele vai para o magnet');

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
                console.log(postHtmlFinal)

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
                console.log(tituloOriginalPost)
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
                    if (targetYear !== undefined && anoDoPost?.includes(String(targetYear))) {
                        let anoOficial = extrairAno(anoDoPost);
                        if (targetYear !== undefined && anoOficial?.includes(targetYear)) {
                            anoPostOriginal = targetYear;
                        } else {
                            anoPostOriginal = undefined;
                        }
                    } else {
                        continue
                    }
                }
                console.log(anoPostOriginal)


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

                if (imdbFinal === undefined || imdbFinal.includes(imdbId)) {
                } else {
                    continue
                }
                console.log(imdbFinal)

                // a gente guarda a posição do magnet
                console.log('Vai Procurar magnets')
                // sempre é true enquanto o break ainda não rolou!!!
                while (true) {
                    // "posicao" vai vir com a informação atualizada dizendo a ultima posição salva do magnet, fazendo o loop continuar pegando o proximo magnet

                    let inicioProtetor = baixarHTML.data.indexOf('magnet" href="', posicao);
                    let inicio = baixarHTML.data.indexOf('magnet:?xt=', posicao);
                    // ou seja, ele começa de magnet.... e vai até achar a primeira o " da string que o guarda
                    let fim = baixarHTML.data.indexOf('"', inicio);

                    let acharMagnet = baixarHTML.data.substring(inicio, fim);

                    // depois usamos a posição do magent no segundo parametro, para poder buscar a string "

                    // acharMagnet vai pegar a posição exata do magnet no html e entregar

                    if (inicioProtetor !== -1) {
                        let acharLinhaProtetor = inicioProtetor + 14
                        inicio = acharLinhaProtetor
                        let fimProtetor = baixarHTML.data.indexOf('"', inicio);
                        let acharProtetor = baixarHTML.data.substring(fimProtetor, inicio)


                        // Pra ele não abrir uma janela na minha caraa gente usa um objeto do playwright
                        let esperaONavegadorAbrir = await chromium.launch({ headless: true }) // mas se quisermos ver o fluxo é só dar um false
                        let esperarAbrirAba = await esperaONavegadorAbrir.newPage(); // isso é um método que tem dentro do playwright, abreu uma nova aba
                        let irParaOLink = await esperarAbrirAba.goto(acharProtetor);  // Ele usa goto para Go to = link (como se a aba do navegador abrisse o link, ainda é a mesma aba)

                        let botãoDoPrimeiroLInk = "a.btn--principal"
                        let abrirPrimeiroBotao = esperarAbrirAba.locator(botãoDoPrimeiroLInk) // locator vai achar o botão que tem escrito o txto que puxamos.
                        let pegarLink = await abrirPrimeiroBotao.getAttribute('href')// achamos o botão, pegamos o link dele.
                        if (pegarLink === null) throw new Error('Link do primeiro botão não encontrado') // caso de algum erro.

                        let entrarNoLik = await esperarAbrirAba.goto(pegarLink); // Entramos naquele link novo que pegamos.

                        let textoSegundoBotao = "a.uix-cta" // essa é a classe que o botão usa a. uix-cta. Se mudar em algum momento, nós alteramos aqui.
                        let esperar10segundos = await esperarAbrirAba.waitForTimeout(3000)
                        // console.log("Esperar os 10 segundos : ", esperar10segundos)

                        let pegarLinkSegundoBotao: any = undefined
                        let tentativas = 100

                        while (!pegarLinkSegundoBotao && tentativas > 0) {
                            // console.log(`\n -- INICIANDO TENTATIVA ${101 - tentativas} ---`);

                            let abrirSegundoroBotao = esperarAbrirAba.locator(textoSegundoBotao)

                            await abrirSegundoroBotao.click({ force: true, noWaitAfter: true })

                            // console.log("Esperando 3 segundos...");
                            await esperarAbrirAba.waitForTimeout(4000);

                            // LOG 3: Ver o que está escrito no botão DEPOIS da espera
                            console.log("Texto do botão (depois):", await abrirSegundoroBotao.innerText().catch(() => "Botão sumiu"));

                            pegarLinkSegundoBotao = await abrirSegundoroBotao.getAttribute('href')

                            // LOG 4: Ver o link que ele capturou (ou null)
                            //console.log("Link capturado:", pegarLinkSegundoBotao ? pegarLinkSegundoBotao.substring(0, 40) : "");

                            tentativas = tentativas - 1;
                        }

                        if (!pegarLinkSegundoBotao) throw new Error('Link do segundo botão não encontrado') // caso de algum erro.

                        let entrarUltimoLink = await esperarAbrirAba.goto(pegarLinkSegundoBotao);
                        // console.log("Ver o ultimo log: ", entrarUltimoLink);

                        let textoTerceiroBotao = "a.btn--principal" // alto explicativo, ele procura o texto do terceiro botao
                        let abrirTerceiroBotao = esperarAbrirAba.locator(textoTerceiroBotao);    // método playwright pra abrir o botao com a aba
                        let novoLink = await abrirTerceiroBotao.getAttribute('href')// achamos o botão, pegamos o link dele.
                        if (novoLink === null) throw new Error('Link do terceiro botão não encontrado')
                        let entrarNoPenultimoLink = await esperarAbrirAba.goto(novoLink); // Entramos naquele link novo que pegamos.


                        let htmlfinal = await esperarAbrirAba.content(); //aqui nós usamos o playwrigth pra entregar um texto html final que nos vamos pegar a bosta do magnet

                        let pegarIniciomagnet = htmlfinal.indexOf("magnet:?xt=")
                        let pegarFinalMagnet = htmlfinal.indexOf('"', pegarIniciomagnet)
                        let pegarMagnetFinal = htmlfinal.substring(pegarIniciomagnet, pegarFinalMagnet);

                        let magnetOficial = pegarMagnetFinal
                        console.log("o que tem lá: ", magnetOficial)

                        await esperaONavegadorAbrir.close()

                        acharMagnet = magnetOficial  // substitui o acharmagnet LA de fora do if pelo magnet que achamos
                        inicio = inicioProtetor // substituimos o inicio protetor pelo inicio (numero do index of)
                        fim = fimProtetor  //mesma coisa.
                    }


                    if (posicao === 0) {    // Esse if é para pegar um contexto menor do primeiro magnet no array.

                        let maiorValor = Math.max(posicao, inicio) // ele pega o maior valor, no caso a  posição do primeiro magnet

                        let contextoDiminuido = maiorValor - 500   // faz uma subtração e guarda o valor subtraido na variavel.

                        if (contextoDiminuido < 0) {   // se em algum momento o valor for, ex: -200, ele transforma em 0
                            posicao = 0
                        } else {
                            posicao = contextoDiminuido // se não, posição herda o valor subtraido, pegando um contexto mais tranquilo
                        }
                    }


                    let contextoEntreMagnets = baixarHTML.data.substring(posicao, inicio); // aqui ele tá pegando a posição final do ultimo torrent até o inicio do proximo e anotando contexto.


                    if (inicio < 0) break

                    console.log('Posição do magnet', acharMagnet);

                    // salva o magnet no array
                    //salva tambem todo o contexto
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
                    })
                    //salva a posição final onde foi achado o magnet
                    posicao = fim

                }

                console.log("magnetsirados: ", magnetsEContexto)

            }

            return magnetsEContexto

        } catch (erro) {
            return []
        } finally {

        }
    }
}

const testarArquivo = new BludvScraper();

(async () => {
    await testarArquivo.search('Alien', 'movie', 0, 1979 , ['Alien'], "tt0078748",);
})();