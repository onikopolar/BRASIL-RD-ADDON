import { Logger } from '../utils/logger.js';
import { isTechnicalWord, isInternationalReleaseGroup, isBrazilianReleaseGroup, INDICADORES_BRASIL_TORRENTS, INDICADORES_INTERNACIONAL_TORRENTS, } from './TechnicalWords.js';
export class LanguageDetector {
    constructor() {
        this.logger = new Logger('LanguageDetector');
        this.indicadoresPt = new Set(INDICADORES_BRASIL_TORRENTS.map(w => w.toLowerCase()));
        this.indicadoresEn = new Set(INDICADORES_INTERNACIONAL_TORRENTS.map(w => w.toLowerCase()));
    }
    static getInstance() {
        if (!LanguageDetector.instance) {
            LanguageDetector.instance = new LanguageDetector();
        }
        return LanguageDetector.instance;
    }
    verificarIdioma(tituloTorrent) {
        const palavras = tituloTorrent
            .toLowerCase()
            .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
            .replace(/[^\w\s]/g, ' ')
            .replace(/\s+/g, ' ').trim()
            .split(' ').filter(p => p.length > 0);
        const encontradasPt = [];
        const encontradasEn = [];
        const desconhecidas = [];
        for (const palavra of palavras) {
            if (/^\d+$/.test(palavra))
                continue;
            if (this.indicadoresEn.has(palavra) || isInternationalReleaseGroup(palavra)) {
                encontradasEn.push(palavra);
                continue;
            }
            if (this.indicadoresPt.has(palavra) || isBrazilianReleaseGroup(palavra)) {
                encontradasPt.push(palavra);
                continue;
            }
            if (isTechnicalWord(palavra))
                continue;
            desconhecidas.push(palavra);
        }
        if (encontradasEn.length > 0) {
            return {
                ehPortugues: false,
                motivo: encontradasPt.length > 0
                    ? `EN detectado (${encontradasEn.join(', ')}) — ignora PT (${encontradasPt.join(', ')})`
                    : `EN detectado: ${encontradasEn.join(', ')}`,
                palavrasPt: encontradasPt,
                palavrasEn: encontradasEn,
                desconhecidas,
            };
        }
        if (encontradasPt.length > 0) {
            return {
                ehPortugues: true,
                motivo: `PT detectado: ${encontradasPt.join(', ')}`,
                palavrasPt: encontradasPt,
                palavrasEn: encontradasEn,
                desconhecidas,
            };
        }
        return {
            ehPortugues: false,
            motivo: `Nenhum indicador. Desconhecidas: ${desconhecidas.join(', ')}`,
            palavrasPt: [],
            palavrasEn: [],
            desconhecidas,
        };
    }
    isPortugueseContent(tituloTorrent) {
        return this.verificarIdioma(tituloTorrent).ehPortugues;
    }
}
