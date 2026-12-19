import axios, { post } from 'axios';
import * as cheerio from 'cheerio';
import https, { Agent } from 'https';
import tls from 'tls';

import { Logger } from '../../utils/logger.js';
import dns, { promises } from 'dns';
import { agenteHttps, lookupCustomizado } from './wordpressScraper.js';
import {
  extrairRangeEpisodios,
  extrairAno,
  normalizarTexto,
  isCollectionTitle,
  temporadaAlvoNoRange,
  EpisodeRange,
  TipoConteudo,
} from '../../titulos/TechnicalWords.js';
import { analisarMagnet } from '../../magnet/magnetHelper.js';
import { SimilarityCalculator } from '../../titulos/SimilarityCalculator.js';
import { collectDefaultMetrics } from 'prom-client';

const logger = new Logger('HdrScraper');
const similarity = new SimilarityCalculator();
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


export const HDR_BASE = 'https://hdrtorrents.net';

const FONTE = 'hdr';

let querysParadas = new Map<string, number>();
const tempoDefinidoMS = 30 * 60 * 1000;


export class searchHDR {
  async search(query: string,
    type: 'movie' | 'series',
    targetSeason?: number,
    targetYear?: number,
    searchQueries?: string[],
    imdbId?: string,
    mediaType?: TipoConteudo,
    targetEpisodio?: number
  ) {

    logger.info(`[HDR] search: "${query}" (${type}) imdb=${imdbId ?? '-'} S${targetSeason ?? '-'}E${targetEpisodio ?? '-'} ano=${targetYear ?? '-'} queries=${searchQueries?.length ?? 0}`);
    let magnetsEContexto = [];

    try {

      let linksDosPosts: string[] = []

      for (let queryPrimaria of searchQueries ?? []) {

        // isso aqui é para o cache negativo
        const valorGuardado = querysParadas.get(queryPrimaria)
        if (valorGuardado !== undefined && valorGuardado > Date.now()) {
          logger.info(`[HDR] QUERY CACHEADA — PULA`, { query: queryPrimaria })
          continue
        } else if (valorGuardado !== undefined) {
          querysParadas.delete(queryPrimaria)   // expirou, limpa
        }

        // AQUI O BICHO VAI PEGAR
        let urlBaseBludv = "https://hdrtorrents.net/index.php?busca="  // url de pesquisa do hdr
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

        let achouAlgoNestaQuery = false

        //. (ponto) = "tem essa classe" espaço = "está dentro de"
        $('.col').each(function (index, elemento) {
          const htmlDoCard = $(elemento).html();

          const posLink = htmlDoCard ? htmlDoCard.indexOf('href="') : -1;
          let inicioLink = posLink >= 0 ? posLink + 6 : -1;
          let fimLink = inicioLink >= 0 ? htmlDoCard!.indexOf('"', inicioLink) : -1;
          let link = htmlDoCard && inicioLink >= 0 && fimLink >= 0 ? htmlDoCard.substring(inicioLink, fimLink) : undefined;
          // console.log("Ver o link: ", link)

          const postTitulo = htmlDoCard ? htmlDoCard?.indexOf('itemprop="headline">') : -1
          let inicioTitulo = postTitulo >= 0 ? postTitulo + 20 : -1;
          let fimTitulo = inicioTitulo >= 0 ? htmlDoCard!.indexOf('<', inicioTitulo) : -1;
          let tituloDoPost = htmlDoCard && inicioTitulo >= 0 && fimTitulo >= 0
            ? htmlDoCard.substring(inicioTitulo, fimTitulo)
            : undefined;
          // console.log("Ver o titulo: ", tituloDoPost)

          const postAno = htmlDoCard ? htmlDoCard?.indexOf('media-card-year">(') : -1;
          let inicioAno = postAno >= 0 ? postAno + 18 : -1
          let fimDoANo = inicioAno >= 0 ? htmlDoCard!.indexOf(')', inicioAno) : -1;
          let anoFinal = htmlDoCard && inicioAno >= 0 && fimDoANo >= 0
            ? htmlDoCard.substring(inicioAno, fimDoANo)
            : undefined;
          // console.log("Verficar Ano: ", anoFinal)

          const normalizarTitulo = normalizarTexto(tituloDoPost ?? '')
          const anoOficial = Number(anoFinal)

          let verificarColeção = isCollectionTitle(normalizarTitulo, type)

          const resultadoSimilarity = similarity.preFiltroContem(searchQueries ?? [], tituloDoPost ?? '');
          // console.log("Ver similarity: ", resultadoSimilarity);

          if (verificarColeção === true && link !== undefined && resultadoSimilarity.match) {
            achouAlgoNestaQuery = true
            if (!linksDosPosts.includes(link)) linksDosPosts.push(link)
            console.log("achou coleção!!")
            return
          }

          if (targetYear === anoOficial && (searchQueries ?? []).some(function (queryDoArray) {
            const queryNormalizada = normalizarTexto(queryDoArray)
            return normalizarTitulo.includes(queryNormalizada)

          })) {
            if (link) {
              achouAlgoNestaQuery = true
              if (!linksDosPosts.includes(link)) {
                linksDosPosts.push(link)
              }
            }
          }

        });
        console.log("linkposts: ", linksDosPosts)

        if (achouAlgoNestaQuery === false) {
          querysParadas.set(queryPrimaria, Date.now() + tempoDefinidoMS)
          logger.info('HDR criou cache negativo', { query: queryPrimaria, expiraEm: Date.now() + tempoDefinidoMS })
        }

      }

      console.log("HDR ENTROU NO POST!");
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
        let inicioTituloHtml = baixarHTML.data.indexOf('itemprop="headline">');
        if (inicioTituloHtml < 0) {
          inicioTituloHtml = undefined
        } else {
          let iniciohtmlPost = inicioTituloHtml + 20
          let finalTituloHtml = baixarHTML.data.indexOf("<", iniciohtmlPost);
          let tituloHtmlCompleto = baixarHTML.data.substring(iniciohtmlPost, finalTituloHtml);
          postHtmlFinal = tituloHtmlCompleto
        }
        console.log("QUero saber qual o titulo html que pegou: ", postHtmlFinal)

        // titulo do post original
        let tituloOriginalPost = undefined
        let tituloPostInicio = baixarHTML.data.indexOf('Ficha Técnica');
        if (tituloPostInicio < 0) {
          tituloPostInicio = undefined
        } else {
          let tituloPostCortado = tituloPostInicio + 23
          let tituloPostFinal = baixarHTML.data.indexOf('</section>', tituloPostCortado);
          let tituloPost = baixarHTML.data.substring(tituloPostCortado, tituloPostFinal);
          tituloOriginalPost = tituloPost
        }
        console.log("Quero saber qual Titulo Original: ", tituloOriginalPost);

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
        console.log("Ver ano post: ", anoPostOriginal)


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
        console.log(imdbFinal)

        // a gente guarda a posição do magnet
        console.log('Vai Procurar magnets')
        // sempre é true enquanto o break ainda não rolou!!!

        // Acha TODAS as sessões legendadas do post (pode ter mais de uma!)
        let acharLegendas = baixarHTML.data.matchAll(/<div class="bp-dl-cab"[^<]*?LEGENDAD./g);
        let arrayLegendas = acharLegendas.next().value
        console.log(`tem legenda? ${arrayLegendas ? 'sim' : 'não'}`)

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

          console.log('contexto episodio:', acharContextoEpisodio)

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
          // console.log("Ver oque o range eps tá salvando: ", rangeAtivo);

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

          // let acharIdiomaContexto = extrairIdioma(contextoEntreMagnets);
          // console.log("Ver se idioma tá correto: ", acharIdiomaContexto)

          // if (acharIdiomaContexto === "desconhecido") {
          //   const idiomaDoPost = extrairIdioma(postHtmlFinal ?? '')
          //   acharIdiomaContexto = idiomaDoPost
          // }

          // const chamarDetectorQualidade = QualityDetector.getInstance()
          // let qualidadeFinal = chamarDetectorQualidade.extractQuality(contextoEntreMagnets)
          // console.log("Verificar qualidade Certa: ", qualidadeFinal)


          // let acharSize = extrairTamanhoMagnets(contextoEntreMagnets);
          // console.log("Ver o tamanhho que ele extraiu: ", acharSize)

          console.log('Posição do magnet', acharMagnet);

          // salva o magnet no array
          //salva tambem todo o contexto
          // magnetsEContexto.push({
          //   magnet: acharMagnet.replace(/&amp;/g, '&'),
          //   contexto: contextoEntreMagnets,
          //   size: acharSize ?? 'N/A',
          //   quality: qualidadeFinal,
          //   episode: episodioCorreto,
          //   provider: "Bludv",
          //   language: acharIdiomaContexto,
          //   seeders: 0,
          //   leechers: 0,
          //   confidence: 0.7,
          //   relevanceScore: 0,
          //   sizeInBytes: 0,
          //   type: type,
          //   lastUpdated: new Date(),
          //   year: anoPostOriginal,
          //   title: tituloOriginalPost,
          //   htmlTitle: postHtmlFinal,
          // })
          //salva a posição final onde foi achado o magnet
          posicao = fim

        }

        // console.log("magnetsirados: ", magnetsEContexto)

      }

      // return magnetsEContexto




    } catch {

    } finally {

    }

  }
}

const testarArquivo = new searchHDR();

(async () => {
  console.log('--- 1ª chamada ---');
  await testarArquivo.search(
    'Serie Que Nao Existe XYZ 99999',
    'movie',
    undefined,
    2015,
    ['The D Train', 'Turma 94 - O Grande Encontro '],
    'tt2690138', undefined, undefined
  );

  // console.log('--- 2ª chamada (deve pular por cache negativo) ---');
  // await testarArquivo.search(
  //   'Serie Que Nao Existe XYZ 99999',
  //   'movie',
  //   0,
  //   2011,
  //   ['Serie Que Nao Existe XYZ 99999'],
  //   'tt0000000', undefined, 5
  // );
})();