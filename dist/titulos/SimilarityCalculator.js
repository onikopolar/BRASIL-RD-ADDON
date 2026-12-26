import { Logger } from '../utils/logger.js';
import { normalizarTexto, isTechnicalWord, COLLECTION_WORDS_FILMES } from './TechnicalWords.js';
import { extrairNumeroParte } from "./extrairNumeroParte.js";
import { CacheService } from '../debrid/CacheService.js';
export class SimilarityCalculator {
    static getInstance() {
        if (!SimilarityCalculator.instance) {
            SimilarityCalculator.instance = new SimilarityCalculator();
        }
        return SimilarityCalculator.instance;
    }
    constructor() {
        this.TOKEN_TTL = 30 * 60 * 1000;
        this.FUZZY_TTL = 30 * 60 * 1000;
        this.REGEX_ANO = /^(19|20)\d{2}$/;
        this.logger = new Logger('SimilarityCalculator');
        this.tokenCache = new CacheService({ name: 'sim:token' });
        this.fuzzyCache = new CacheService({ name: 'sim:fuzzy' });
    }
    compararPorTamanho(titulosReferencia, tituloRecebido, ehColecao = false) {
        const { tokens: palavrasBrutas } = this.tokensAnoCache(tituloRecebido);
        let palavrasRecebidas = palavrasBrutas;
        if (ehColecao) {
            const palavrasColecao = new Set();
            for (const termo of COLLECTION_WORDS_FILMES) {
                for (const palavra of normalizarTexto(termo).split(' ')) {
                    palavrasColecao.add(palavra);
                }
            }
            const limpas = palavrasBrutas.filter(p => !isTechnicalWord(p) && !palavrasColecao.has(p));
            if (limpas.length > 0)
                palavrasRecebidas = limpas;
        }
        if (palavrasRecebidas.length === 0) {
            return {
                aceita: false,
                pontuacao: 0,
                motivo: 'título recebido vazio',
                indicesReferenciaCasados: [],
                indicesRecebidosCasados: []
            };
        }
        const numeroRecebido = extrairNumeroParte(tituloRecebido);
        let melhor = null;
        for (const titulo of titulosReferencia) {
            const { tokens: palavrasReferencia } = this.tokensAnoCache(titulo);
            if (palavrasReferencia.length === 0)
                continue;
            let resultado = this.compararParPorTamanho(palavrasReferencia, palavrasRecebidas);
            if (numeroRecebido &&
                extrairNumeroParte(titulo) === numeroRecebido &&
                resultado.indicesReferenciaCasados.includes(0)) {
                resultado.aceita = true;
                resultado.motivo = `parte ${numeroRecebido} coincide (âncora no índice 0)`;
            }
            const ehMelhor = !melhor ||
                (resultado.aceita && !melhor.aceita) ||
                (resultado.aceita === melhor.aceita && resultado.pontuacao > melhor.pontuacao);
            if (ehMelhor)
                melhor = resultado;
        }
        return melhor ?? {
            aceita: false,
            pontuacao: 0,
            motivo: 'sem títulos de referência comparáveis',
            indicesReferenciaCasados: [],
            indicesRecebidosCasados: []
        };
    }
    compararParPorTamanho(palavrasReferencia, palavrasRecebidas) {
        const tamanhoReferencia = palavrasReferencia.length;
        const tamanhoRecebido = palavrasRecebidas.length;
        const pares = [];
        let posicaoReferencia = 0;
        for (let posicaoRecebido = 0; posicaoRecebido < tamanhoRecebido; posicaoRecebido++) {
            const palavraRecebida = palavrasRecebidas[posicaoRecebido];
            let posicaoEncontrada = -1;
            for (let j = posicaoReferencia; j < tamanhoReferencia; j++) {
                if (palavrasReferencia[j] === palavraRecebida) {
                    posicaoEncontrada = j;
                    break;
                }
            }
            if (posicaoEncontrada === -1) {
                for (let j = posicaoReferencia; j < tamanhoReferencia; j++) {
                    if (this.fuzzyRatioCache(palavraRecebida, palavrasReferencia[j]) >= 0.75) {
                        posicaoEncontrada = j;
                        break;
                    }
                }
            }
            pares.push({ recebido: posicaoRecebido, referencia: posicaoEncontrada });
            if (posicaoEncontrada !== -1) {
                posicaoReferencia = posicaoEncontrada + 1;
            }
        }
        const paresCasados = pares.filter(par => par.referencia >= 0);
        const indicesReferenciaCasados = new Set(paresCasados.map(par => par.referencia));
        const indicesRecebidosCasados = paresCasados.map(par => par.recebido);
        const pontuacao = paresCasados.length / Math.max(1, tamanhoReferencia);
        let aceita = false;
        let motivo = '';
        if (tamanhoRecebido > tamanhoReferencia) {
            aceita = indicesReferenciaCasados.size === tamanhoReferencia;
            motivo = aceita
                ? `recebido(${tamanhoRecebido}) > referencia(${tamanhoReferencia}): todos os ${tamanhoReferencia} tokens da referência casaram`
                : `recebido(${tamanhoRecebido}) > referencia(${tamanhoReferencia}): apenas ${indicesReferenciaCasados.size}/${tamanhoReferencia} tokens da referência casaram`;
        }
        else if (tamanhoRecebido < tamanhoReferencia) {
            const temPrimeiro = indicesReferenciaCasados.has(0);
            const temSegundo = indicesReferenciaCasados.has(1);
            aceita = temPrimeiro && temSegundo;
            motivo = aceita
                ? `recebido(${tamanhoRecebido}) < referencia(${tamanhoReferencia}): primeiro e segundo tokens da referência casaram`
                : `recebido(${tamanhoRecebido}) < referencia(${tamanhoReferencia}): primeiro=${temPrimeiro} segundo=${temSegundo}`;
        }
        else {
            aceita = indicesReferenciaCasados.size === tamanhoReferencia && paresCasados.length === tamanhoReferencia;
            motivo = aceita
                ? `recebido == referencia(${tamanhoReferencia}): 100% alinhado`
                : `recebido == referencia(${tamanhoReferencia}): ${paresCasados.length}/${tamanhoReferencia} pares`;
        }
        if (!aceita && tamanhoReferencia >= 2 && !indicesReferenciaCasados.has(0) && pares[0].referencia !== -1) {
            let todosRestantesCasados = true;
            for (let j = 1; j < tamanhoReferencia; j++) {
                if (!indicesReferenciaCasados.has(j)) {
                    todosRestantesCasados = false;
                    break;
                }
            }
            if (todosRestantesCasados) {
                aceita = true;
                motivo = `exceção: primeiro token ausente, tokens 2..${tamanhoReferencia} todos casaram`;
            }
        }
        return {
            aceita,
            pontuacao,
            motivo,
            indicesReferenciaCasados: [...indicesReferenciaCasados],
            indicesRecebidosCasados
        };
    }
    preFiltroContem(frases, tituloCandidato) {
        if (!tituloCandidato)
            return { match: false, score: 0 };
        const frasesLimpas = frases
            .map(frase => this.removerNotacaoTemporada(normalizarTexto(frase)))
            .filter(frase => frase.length > 0);
        if (frasesLimpas.length === 0)
            return { match: false, score: 0 };
        const resultado = this.compararPorTamanho(frasesLimpas, tituloCandidato);
        if (resultado.aceita) {
            return { match: true, score: 1 };
        }
        return { match: false, score: 0 };
    }
    removerNotacaoTemporada(texto) {
        return texto
            .replace(/\bs\d{1,2}e\d{1,3}\b/gi, '')
            .replace(/\bs\d{1,2}\b/gi, '')
            .replace(/\bseason\s*\d{1,2}\b/gi, '')
            .replace(/\b\d{1,2}\s*[ªa]?\s*temporada\b/gi, '')
            .replace(/\btemporada\s*\d{1,2}\b/gi, '')
            .replace(/\btemp\.?\s*\d{1,2}\b/gi, '')
            .replace(/\bepis[oó]dio\s*\d{1,3}\b/gi, '')
            .replace(/\bep\.?\s*\d{1,3}\b/gi, '')
            .replace(/\be\d{1,3}\b/gi, '')
            .replace(/\s+/g, ' ')
            .trim();
    }
    extrairTokensAno(texto) {
        const todos = normalizarTexto(texto).split(' ').filter(w => w.length > 0);
        const semAno = [];
        const anos = [];
        for (const t of todos) {
            if (this.REGEX_ANO.test(t)) {
                anos.push(parseInt(t));
            }
            else {
                semAno.push(t);
            }
        }
        if (semAno.length === 0 && todos.length > 0) {
            return { tokens: todos, ano: null };
        }
        return { tokens: semAno, ano: anos.length > 0 ? anos[0] : null };
    }
    tokensAnoCache(texto) {
        const key = `tokano|${texto}`;
        const cached = this.tokenCache.get(key);
        if (cached)
            return cached;
        const resultado = this.extrairTokensAno(texto);
        this.tokenCache.set(key, resultado, this.TOKEN_TTL);
        return resultado;
    }
    fuzzyRatioCache(a, b) {
        const [x, y] = a < b ? [a, b] : [b, a];
        const key = `fz|${x}|${y}`;
        const cached = this.fuzzyCache.get(key);
        if (cached !== null && cached !== undefined)
            return cached;
        const ratio = this.fuzzyRatio(a, b);
        this.fuzzyCache.set(key, ratio, this.FUZZY_TTL);
        return ratio;
    }
    fuzzyRatio(a, b) {
        if (a === b)
            return 1;
        const maxLen = Math.max(a.length, b.length);
        if (maxLen === 0)
            return 1;
        const dist = this.levenshtein(a, b);
        return 1 - dist / maxLen;
    }
    levenshtein(a, b) {
        const m = a.length;
        const n = b.length;
        if (m === 0)
            return n;
        if (n === 0)
            return m;
        let prev = new Array(n + 1);
        for (let j = 0; j <= n; j++)
            prev[j] = j;
        for (let i = 1; i <= m; i++) {
            const curr = new Array(n + 1);
            curr[0] = i;
            for (let j = 1; j <= n; j++) {
                const cost = a[i - 1] === b[j - 1] ? 0 : 1;
                curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
            }
            prev = curr;
        }
        return prev[n];
    }
    clearCaches() {
        this.tokenCache.clear();
        this.fuzzyCache.clear();
    }
    getCacheStats() {
        return {
            token: this.tokenCache.getStats().size,
            fuzzy: this.fuzzyCache.getStats().size,
        };
    }
}
SimilarityCalculator.THRESHOLD_PRE_FILTRO = 0.5;
