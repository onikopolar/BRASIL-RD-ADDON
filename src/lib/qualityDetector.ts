export class QualityDetector {

  // PARTE 1: SINGLETON (garante que só existe UM QualityDetector)

  // Aqui fica guardado o único QualityDetector que existir.
  // No começo ainda não existe nenhum.
  private static instance: QualityDetector;

  // Quem precisa do detector chama QualityDetector.getInstance().
  // Se ainda não existe um, cria. Se já existe, devolve o mesmo de antes.
  public static getInstance(): QualityDetector {
    if (QualityDetector.instance === undefined) {
      QualityDetector.instance = new QualityDetector();
    }
    return QualityDetector.instance;
  }


  // PARTE 2: DADOS FIXOS (as "regras" que o detector usa)


  // Lista de padrões de texto (regex) e a qualidade que cada um representa.
  private readonly explicitResolutionPatterns = [
    {
      pattern: /\b(2160p|4k|uhd)\b/i,
      quality: '2160p'
    },
    {
      pattern: /\b(1080p|fhd|full hd)\b/i,
      quality: '1080p'
    },
    {
      pattern: /\b(720p)\b/i,
      quality: '720p'
    },
    {
      pattern: /\b(480p|sd)\b/i,
      quality: 'SD'
    }
  ];

  // Qualidades que o sistema ACEITA. Qualquer coisa fora desta lista
  // (como 'SD') é descartada no final.
  private readonly allowedQualities: string[] = ['2160p', '1080p', '720p', 'HD'];

  // Ordem da melhor para a pior. A posição na lista define a ordem:
  // posição 0 = melhor, posição 3 = pior.
  private readonly qualityOrder: string[] = ['2160p', '1080p', '720p', 'HD'];


  // PARTE 3: FUNÇÃO AUXILIAR DE ORDENAÇÃO
  // (substitui o .sort() com arrow function do original)

  // Recebe uma lista de qualidades e devolve uma NOVA lista ordenada
  // da melhor para a pior, usando a lista qualityOrder como referência.
  //
  // Método usado: "bubble sort" (troca de vizinhos). Compara dois itens
  // lado a lado e, se estiverem na ordem errada, troca eles de lugar.
  // Repete até a lista inteira ficar na ordem certa.
  private ordenarPorQualidade(lista: string[]): string[] {
    // Primeiro, copia a lista original para não mexer nela.
    const copia: string[] = [];
    for (let i = 0; i < lista.length; i++) {
      copia.push(lista[i]);
    }

    // Percorre várias vezes, trocando vizinhos fora de ordem.
    for (let rodada = 0; rodada < copia.length; rodada++) {
      for (let j = 0; j < copia.length - 1 - rodada; j++) {
        const itemEsquerda: string = copia[j];
        const itemDireita: string = copia[j + 1];

        const posicaoEsquerda: number = this.qualityOrder.indexOf(itemEsquerda);
        const posicaoDireita: number = this.qualityOrder.indexOf(itemDireita);

        // Se o da esquerda é "pior" que o da direita, troca os dois.
        if (posicaoEsquerda > posicaoDireita) {
          copia[j] = itemDireita;
          copia[j + 1] = itemEsquerda;
        }
      }
    }

    return copia;
  }

  // PARTE 4: EXTRAIR TODAS AS QUALIDADES DE UM TEXTO

  // Procura no título TODAS as resoluções escritas e devolve uma lista
  // ordenada da melhor para a pior.
  //
  // Regra principal: respeita só o que está escrito. Se não há resolução
  // no texto, devolve ['HD'] — nunca inventa uma qualidade.
  extractAllQualities(titulo: string): string[] {
    // Se o título veio vazio, não tem o que analisar: devolve HD.
    if (titulo === undefined || titulo === null || titulo === '') {
      return ['HD'];
    }

    // Deixa tudo em minúsculo para facilitar a comparação.
    const tituloLimpo: string = titulo.toLowerCase();

    // Aqui vamos juntando as qualidades encontradas (sem repetir).
    const foundQualities: string[] = [];

    // Testa cada padrão da lista, um por um.
    for (const item of this.explicitResolutionPatterns) {
      const padrao: RegExp = item.pattern;
      const qualidade: string = item.quality;

      // .test() responde true se o padrão aparece no texto, senão false.
      const achou: boolean = padrao.test(tituloLimpo);

      if (achou === true) {
        // Só adiciona se ainda não está na lista (evita repetição).
        if (foundQualities.includes(qualidade) === false) {
          foundQualities.push(qualidade);
        }
      }
    }

    // Não achou nenhuma resolução: devolve HD.
    if (foundQualities.length === 0) {
      return ['HD'];
    }

    // Filtra: mantém só as qualidades permitidas (descarta 'SD', por exemplo).
    const qualidadesPermitidas: string[] = [];
    for (let i = 0; i < foundQualities.length; i++) {
      const q: string = foundQualities[i];
      if (this.allowedQualities.includes(q) === true) {
        qualidadesPermitidas.push(q);
      }
    }

    // Ordena da melhor para a pior e devolve.
    return this.ordenarPorQualidade(qualidadesPermitidas);
  }

  // PARTE 5: MELHOR E PIOR QUALIDADE

  // Devolve só a MELHOR qualidade encontrada.
  // Como a lista vem ordenada da melhor para a pior, é o primeiro item.
  extractBestQuality(title: string): string {
    const allQualities: string[] = this.extractAllQualities(title);

    if (allQualities.length > 0) {
      return allQualities[0];
    } else {
      return 'HD';
    }
  }

  // Devolve só a PIOR qualidade encontrada (o último item da lista).
  extractWorstQuality(title: string): string {
    const allQualities: string[] = this.extractAllQualities(title);

    if (allQualities.length > 0) {
      const ultimaPosicao: number = allQualities.length - 1;
      return allQualities[ultimaPosicao];
    } else {
      return 'HD';
    }
  }

  // Responde true se o título tem MAIS DE UMA qualidade (ex: "1080p 720p").
  hasMultipleQualities(title: string): boolean {
    const qualities: string[] = this.extractAllQualities(title);

    if (qualities.length > 1) {
      return true;
    } else {
      return false;
    }
  }


  // PARTE 6: EXPANDIR FAIXAS ("1080p/720p", "1080p | 720p", etc.)

  // Procura textos onde duas resoluções aparecem juntas, separadas por
  // "/", "|", "&" ou "+", como "1080p/720p" ou "2160p + 1080p".
  // Se achar, devolve as qualidades dessas faixas. Se não achar,
  // usa o método normal extractAllQualities.
  expandQualityRange(title: string): string[] {
    if (title === undefined || title === null || title === '') {
      return ['HD'];
    }

    const cleanTitle: string = title.toLowerCase();
    const qualities: string[] = [];

    // Padrões de faixa. Como ler /(\d{3,4}p)\s*\/\s*(\d{3,4}p)/gi :
    //   \d{3,4}  = de 3 a 4 dígitos (ex: 720, 1080, 2160)
    //   p        = a letra p
    //   \s*      = zero ou mais espaços
    //   \/       = o símbolo "/" (a barra precisa de \ na frente)
    //   g        = acha TODAS as ocorrências, não só a primeira
    const rangePatterns: RegExp[] = [
      /(\d{3,4}p)\s*\/\s*(\d{3,4}p)/gi,
      /(\d{3,4}p)\s*\|\s*(\d{3,4}p)/gi,
      /(\d{3,4}p)\s*&\s*(\d{3,4}p)/gi,
      /(\d{3,4}p)\s*\+\s*(\d{3,4}p)/gi
    ];

    // Testa cada padrão de faixa.
    for (const pattern of rangePatterns) {
      // .match() devolve a lista de trechos encontrados
      // (ex: ['1080p/720p']) ou null se não achou nada.
      const matches: RegExpMatchArray | null = cleanTitle.match(pattern);

      if (matches !== null) {
        // Para cada trecho encontrado (ex: "1080p/720p")...
        for (let i = 0; i < matches.length; i++) {
          const trecho: string = matches[i];

          // ...extrai os números com "p" de dentro dele: ['1080p', '720p'].
          const numberMatches: RegExpMatchArray | null = trecho.match(/\d{3,4}p/gi);

          if (numberMatches !== null) {
            // Para cada número, descobre a qualidade correspondente.
            for (let k = 0; k < numberMatches.length; k++) {
              const num: string = numberMatches[k];
              let qualidadeEncontrada: string = '';

              if (num.includes('2160') || num.includes('4k')) {
                qualidadeEncontrada = '2160p';
              } else if (num.includes('1080')) {
                qualidadeEncontrada = '1080p';
              } else if (num.includes('720')) {
                qualidadeEncontrada = '720p';
              }
              // Se for outro número (ex: 480p), qualidadeEncontrada
              // continua vazia e é ignorada.

              // Adiciona na lista se achou algo e se ainda não estava lá.
              if (qualidadeEncontrada !== '') {
                if (qualities.includes(qualidadeEncontrada) === false) {
                  qualities.push(qualidadeEncontrada);
                }
              }
            }
          }
        }
      }
    }

    // Se achou alguma qualidade em faixas, devolve ordenada.
    if (qualities.length > 0) {
      return this.ordenarPorQualidade(qualities);
    }

    // Se não achou nenhuma faixa, usa o método normal.
    return this.extractAllQualities(title);
  }

  // PARTE 7: ATALHOS (nomes alternativos para usos específicos)
  // Todos eles só chamam extractBestQuality por baixo dos panos.

  // Atalho genérico: devolve a melhor qualidade do título.
  extractQuality(title: string): string {
    return this.extractBestQuality(title);
  }

  // Mesma coisa, mas pensado para nomes de arquivo.
  extractQualityFromFilename(filename: string): string {
    return this.extractBestQuality(filename);
  }

  // Mesma coisa, mas para nome de stream. O nome pode nem existir
  // (undefined); nesse caso devolve HD direto.
  extractQualityFromStreamName(name: string | undefined): string {
    if (name === undefined || name === null || name === '') {
      return 'HD';
    }
    return this.extractBestQuality(name);
  }

  // PARTE 8: VERSÃO QUE DEVOLVE null QUANDO NÃO HÁ QUALIDADE REAL

  // Diferente dos outros: se o texto NÃO tem resolução escrita,
  // devolve null (vazio) em vez de 'HD'. Serve para quem precisa saber
  // se existe uma qualidade de verdade ou se o HD seria só "chute".
  extractQualityOrNull(text: string): string | null {
    if (text === undefined || text === null || text === '') {
      return null;
    }

    const q: string = this.extractBestQuality(text);

    if (q === 'HD') {
      return null;
    } else {
      return q;
    }
  }

  // PARTE 9: CONSULTAS SIMPLES

  // Responde true se a qualidade está na lista de permitidas.
  // Ex: isValidQuality('1080p') -> true | isValidQuality('480p') -> false
  isValidQuality(quality: string): boolean {
    return this.allowedQualities.includes(quality);
  }

  // Responde true se o título contém aquela qualidade específica.
  // Ex: hasQuality('Filme 1080p 720p', '720p') -> true
  hasQuality(title: string, quality: string): boolean {
    const qualities: string[] = this.extractAllQualities(title);
    return qualities.includes(quality);
  }

  // Devolve a posição da qualidade no ranking (0 = melhor).
  // Se a qualidade não está na lista, devolve um número maior que todos
  // (o tamanho da lista), ou seja, "pior que todas".
  getQualityOrder(quality: string): number {
    const index: number = this.qualityOrder.indexOf(quality);

    if (index !== -1) {
      return index;
    } else {
      return this.qualityOrder.length;
    }
  }
}