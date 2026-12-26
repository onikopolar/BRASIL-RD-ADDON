import axios from 'axios';
import * as cheerio from 'cheerio';
import https, { Agent } from 'https';
import tls from 'tls';
import parseTorrent from 'parse-torrent';
import fs from 'fs'
import { Logger } from '../../utils/logger.js';
import dns, { promises } from 'dns';
import { agenteHttps, lookupCustomizado } from './wordpressScraper.js';
import { transformarQueryParte } from '../../titulos/extrairNumeroParte.js';
import {
  extrairRangeEpisodios,
  extrairAno,
  normalizarTexto,
  isCollectionTitle,
  temporadaAlvoNoRange,
  EpisodeRange,
  TipoConteudo,
  extrairIdioma,
  extrairTamanhoMagnets
} from '../../titulos/TechnicalWords.js';
import { analisarMagnet } from '../../magnet/magnetHelper.js';
import { SimilarityCalculator } from '../../titulos/SimilarityCalculator.js';
import { collectDefaultMetrics } from 'prom-client';
import { QualityDetector } from '../../lib/qualityDetector.js'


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

      const queriesParaBuscar: string[] = [];
      for (const queryBase of (searchQueries?.[1] ? [searchQueries[1]] : [])) {
        queriesParaBuscar.push(queryBase);                            // sempre tenta a original
        const queryPorExtenso = transformarQueryParte(queryBase);     // e a versão "parte 2 → parte dois"
        if (queryPorExtenso !== queryBase) queriesParaBuscar.push(queryPorExtenso); // só adiciona se mudou algo
      }

      for (let queryPrimaria of searchQueries?.[1] ? [searchQueries[1]] : []) {

        // isso aqui é para o cache negativo
        const valorGuardado = querysParadas.get(queryPrimaria)
        if (valorGuardado !== undefined && valorGuardado > Date.now()) {
          logger.info(`[HDR] QUERY CACHEADA — PULA`, { query: queryPrimaria })
          continue
        } else if (valorGuardado !== undefined) {
          querysParadas.delete(queryPrimaria)   // expirou, limpa
        }

        // AQUI O BICHO VAI PEGAR
        const queryOriginal = queryPrimaria
        logger.debug("Que tem nas querys? ", queryOriginal)

        let deixarTudoMinusculo = queryOriginal.toLowerCase()
        let arrayDasQuerys: string[] = deixarTudoMinusculo.split(" ")

        let termoNormalizado = queryOriginal.toLowerCase().replace(/\s+/g, '_').replace(/[^\w-]/g, '')   // novo
        let urlBaseBludv = `https://hdrtorrents.net/pesquisa/${termoNormalizado}/`                       // mudou o valor

        let achouAlgoNestaQuery = false
        let pagina = 1
        const MAX_PAGINAS = 2

        while (pagina <= MAX_PAGINAS) {

          let urlCompleta = pagina === 1
            ? urlBaseBludv
            : `${urlBaseBludv}pagina/${pagina}/`
          logger.debug(urlCompleta)

          const baixarUrlDaPagina = await axios.get(urlCompleta);
          let verHtmlPagina = await baixarUrlDaPagina.data
          let $ = cheerio.load(baixarUrlDaPagina.data);

          if ($('.col').length === 0) {
            logger.debug(`Página ${pagina} vazia — fim da paginação`)
            break
          }

          //. (ponto) = "tem essa classe" espaço = "está dentro de"
          $('.col').each(function (index, elemento) {
            const htmlDoCard = $(elemento).html();

            const posLink = htmlDoCard ? htmlDoCard.indexOf('href="') : -1;
            let inicioLink = posLink >= 0 ? posLink + 6 : -1;
            let fimLink = inicioLink >= 0 ? htmlDoCard!.indexOf('"', inicioLink) : -1;
            let link = htmlDoCard && inicioLink >= 0 && fimLink >= 0 ? htmlDoCard.substring(inicioLink, fimLink) : undefined;
            // logger.debug("Ver o link: ", link)

            const postTitulo = htmlDoCard ? htmlDoCard?.indexOf('itemprop="headline">') : -1
            let inicioTitulo = postTitulo >= 0 ? postTitulo + 20 : -1;
            let fimTitulo = inicioTitulo >= 0 ? htmlDoCard!.indexOf('<', inicioTitulo) : -1;
            let tituloDoPost = htmlDoCard && inicioTitulo >= 0 && fimTitulo >= 0
              ? htmlDoCard.substring(inicioTitulo, fimTitulo)
              : undefined;
            // logger.debug("Ver o titulo: ", tituloDoPost)

            const postAno = htmlDoCard ? htmlDoCard?.indexOf('media-card-year">(') : -1;
            let inicioAno = postAno >= 0 ? postAno + 18 : -1
            let fimDoANo = inicioAno >= 0 ? htmlDoCard!.indexOf(')', inicioAno) : -1;
            let anoFinal = htmlDoCard && inicioAno >= 0 && fimDoANo >= 0
              ? htmlDoCard.substring(inicioAno, fimDoANo)
              : undefined;
            // logger.debug("Verficar Ano: ", anoFinal)

            const normalizarTitulo = normalizarTexto(tituloDoPost ?? '')
            const anoOficial = Number(anoFinal)

            let verificarColeção = isCollectionTitle(normalizarTitulo, type)

            const resultadoSimilarity = similarity.preFiltroContem(searchQueries ?? [], tituloDoPost ?? '');
            // logger.debug("Ver similarity: ", resultadoSimilarity);

            if (verificarColeção === true && link !== undefined && resultadoSimilarity.match) {
              achouAlgoNestaQuery = true
              if (!linksDosPosts.includes(link)) linksDosPosts.push(link)
              logger.debug("achou coleção!!")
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

          if (achouAlgoNestaQuery) {
            logger.debug(`Achou na página ${pagina}, parando paginação`)
            break
          }

          pagina++
        }

        logger.debug("linkposts: ", linksDosPosts)

        if (achouAlgoNestaQuery === false) {
          querysParadas.set(queryPrimaria, Date.now() + tempoDefinidoMS)
          logger.info('HDR criou cache negativo', { query: queryPrimaria, expiraEm: Date.now() + tempoDefinidoMS })
        }

      }

      logger.debug("HDR ENTROU NO POST!");
      for (let links of linksDosPosts) {

        //  analisarAxios tá com o array completo de posts, ok, vamos acessar o primeiro post e baixar ele pelo link.
        // const postAtual = analisarOAxios.link
        let baixarHTML = await axios.get(links, { httpsAgent: dnsAgent });
        //logger.debug(cheerio.load(baixarHTML.data)('body').text())
        //vamos achar a posiçõa do magnet no post. uma util para poder usar varias vezes.



        logger.debug('Antes precisa verificar imdb, ano e titulo, se tudo passar! então ele vai para o magnet');

        //titulo do post  principal
        let postHtmlFinal = undefined
        let inicioTituloHtml = baixarHTML.data.indexOf('<h1 class="item-h1" itemprop="headline">');
        if (inicioTituloHtml < 0) {
          inicioTituloHtml = undefined
        } else {
          let iniciohtmlPost = inicioTituloHtml + 45
          let finalTituloHtml = baixarHTML.data.indexOf("<", iniciohtmlPost);
          let tituloHtmlCompleto = baixarHTML.data.substring(iniciohtmlPost, finalTituloHtml);
          postHtmlFinal = tituloHtmlCompleto
        }
        // logger.debug("QUero saber qual o titulo html que pegou: ", postHtmlFinal)

        // titulo do post original
        let tituloOriginalPost = undefined
        let tituloPostInicio = baixarHTML.data.indexOf('Título Original');
        if (tituloPostInicio < 0) {
          tituloPostInicio = undefined
        } else {
          let tituloPostCortado = tituloPostInicio + 24
          let tituloPostFinal = baixarHTML.data.indexOf('</dd>', tituloPostCortado);
          let tituloPost = baixarHTML.data.substring(tituloPostCortado, tituloPostFinal);
          tituloOriginalPost = tituloPost
        }
        // logger.debug("Quero saber qual Titulo Original: ", tituloOriginalPost);

        let ehColecao = postHtmlFinal !== undefined && isCollectionTitle(postHtmlFinal, type)
        logger.debug("verificar se tem coleção: ", ehColecao)

        // 2. Localiza o "Lançamento:" no texto
        const anoDaPagina = baixarHTML.data.indexOf('<dt>Lançamento</dt><dd><time datetime="')
        let acharInicioAno = anoDaPagina >= 0 ? anoDaPagina + 39 : -1
        let finalAno = baixarHTML.data.indexOf("-", acharInicioAno);
        let anoCompleto = baixarHTML.data.substring(acharInicioAno, finalAno);
        // logger.debug("Qual o ano: ", anoCompleto)

        if (ehColecao) {
          // Coleção: ignora ano, aceita. Usa targetYear se disponível
          if (targetYear !== undefined) {
            anoCompleto = String(targetYear)
          }
        } else if (targetYear !== undefined && Number(anoCompleto) !== targetYear) {
          // Não é coleção e o ano não bate → pula
          continue
        }

        // logger.debug("Ver ano post: ", anoCompleto)

        // verificar o imdb corretamente
        let imdbFinal = undefined
        let seTiverValidarImdb = baixarHTML.data.indexOf("imdb.com");

        if (seTiverValidarImdb < 0) {
          seTiverValidarImdb = undefined
        } else {
          let verificarFinalImdb = baixarHTML.data.indexOf('"', seTiverValidarImdb);
          let imdbCompletoPost = baixarHTML.data.substring(seTiverValidarImdb, verificarFinalImdb);
          imdbFinal = imdbCompletoPost
          // logger.debug("quero saber qual o imdb final: ", imdbCompletoPost)
        }

        if (imdbId !== undefined && imdbFinal === undefined) {
          // logger.debug("Post sem IMDb — passando (não dá pra validar)")

        } else if (ehColecao) {
          logger.debug("ignora IMDB também!");
        } else if (imdbId !== undefined && !imdbFinal.includes(imdbId)) {
          // logger.debug("IMDb diferente — pulando post")
          continue
        }

        logger.debug("IMDB ok — vai procurar magnets")

        // a gente guarda a posição do magnet
        logger.debug('Vai Procurar magnets')

        // vamos achar a posição desse magnet e seu string "" que guarda ele dentro

        // aqui ele precisa atualizar episodio.
        let episodioCorreto: number | undefined
        let episodioSalvoAtual: EpisodeRange | undefined
        let seasonCorreto: number | undefined                    // adicionar season nesse pois é importante!
        let posicao = 0

        while (true) {
          // "posicao" vai vir com a informação atualizada dizendo a ultima posição salva do magnet, fazendo o loop continuar pegando o proximo magnet
          let inicio = baixarHTML.data.indexOf('magnet:?xt=', posicao);
          if (inicio < 0) break

          // ou seja, ele começa de magnet.... e vai até achar a primeira o " da string que o guarda
          let fim = baixarHTML.data.indexOf('"', inicio);

          let acharMagnet = baixarHTML.data.substring(inicio, fim);

          // Achar onde começa o próximo magnet. Se não tiver, o contexto vai até o fim do html
          let proximoInicio = baixarHTML.data.indexOf('</a>', fim);

          // O site põe o magnet primeiro e o contexto depois.
          // Então o contexto deste magnet é: do fim deste magnet até o início do próximo
          let acharContextoEpisodio = proximoInicio < 0
            ? baixarHTML.data.substring(fim)
            : baixarHTML.data.substring(fim, proximoInicio);

          // logger.debug('contexto episodio:', acharContextoEpisodio)

          //vamos verificar o idioma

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
          } else if (rangeAtivo.episodeStart === 0 && rangeAtivo.episodeEnd === 0) {
            episodioCorreto = undefined
          } else if (targetEpisodio != undefined && (targetEpisodio < rangeAtivo.episodeStart || targetEpisodio > rangeAtivo.episodeEnd)) {
            posicao = fim
            continue
          } else {
            episodioCorreto = targetEpisodio
          }

          // Agora é a mesma coisa: o contexto entre magnets é o contexto deste magnet
          const contextoEntreMagnets = acharContextoEpisodio;
          // logger.debug('Verificar o contexto: ', contextoEntreMagnets)

          let acharIdiomaContexto = extrairIdioma(contextoEntreMagnets);
          // logger.debug("Ver se idioma tá correto: ", acharIdiomaContexto)

          if (acharIdiomaContexto === "desconhecido") {
            const idiomaDoPost = extrairIdioma(postHtmlFinal ?? '')
            acharIdiomaContexto = idiomaDoPost
          }

          if (acharIdiomaContexto === "Legendado") {
            posicao = fim
            // logger.debug("Ver só se vai pular o magnet errado: ", acharContextoEpisodio)
            continue
          }

          const chamarDetectorQualidade = QualityDetector.getInstance()
          let qualidadeFinal = chamarDetectorQualidade.extractQuality(contextoEntreMagnets)
          // logger.debug("Verificar qualidade Certa: ", qualidadeFinal)

          let acharSize = extrairTamanhoMagnets(contextoEntreMagnets);
          // logger.debug("Ver o tamanhho que ele extraiu: ", acharSize)

          // logger.debug('Posição do magnet', acharMagnet);

          const limparMagnet = acharMagnet.replace(/&amp;/g, '&')
          const puxarDnManget = await parseTorrent(limparMagnet);
          logger.debug("Quero saber como acessar: ", puxarDnManget.name)

          const puxarONomeDoDn = puxarDnManget.name ?? ''
          const verificarDn = similarity.preFiltroContem(searchQueries ?? [], puxarONomeDoDn)
          logger.debug("Ver similarity: ", verificarDn);

          if (!verificarDn.match) {
            posicao = fim
            continue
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
          // salva a posição final onde foi achado o magnet
          posicao = fim
        }

        logger.debug("magnetsirados do  HDR: ", magnetsEContexto)

      }

      return magnetsEContexto

    } catch (erro) {
      logger.debug("ERRO: ", erro)
      return []

    } finally {

    }

  }
}

// const testarArquivo = new searchHDR();

// (async () => {
// logger.debug('--- 1ª chamada ---');
// await testarArquivo.search(
//   'Serie Que Nao Existe XYZ 99999',
//   'movie',
//   undefined,
//   2015,
//   ['The D Train', 'Turma 94 - O Grande Encontro '],
//   'tt2690138', undefined, undefined
// );

//   logger.debug('--- 2ª chamada (deve pular por cache negativo) ---');
//   await testarArquivo.search(
//     'The Walking Dead',
//     'series', 7,
//     2016,
//     ['The Walking Dead 7ª Temporada', 'The Walking Dead 7ª Temporada '],
//     'tt1520211', undefined, undefined
//   );
// })();
