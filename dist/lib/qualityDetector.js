"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.QualityDetector = void 0;
class QualityDetector {
    constructor() {
        this.explicitResolutionPatterns = [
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
        this.allowedQualities = ['2160p', '1080p', '720p', 'HD'];
        this.qualityOrder = ['2160p', '1080p', '720p', 'HD'];
    }
    static getInstance() {
        if (QualityDetector.instance === undefined) {
            QualityDetector.instance = new QualityDetector();
        }
        return QualityDetector.instance;
    }
    ordenarPorQualidade(lista) {
        const copia = [];
        for (let i = 0; i < lista.length; i++) {
            copia.push(lista[i]);
        }
        for (let rodada = 0; rodada < copia.length; rodada++) {
            for (let j = 0; j < copia.length - 1 - rodada; j++) {
                const itemEsquerda = copia[j];
                const itemDireita = copia[j + 1];
                const posicaoEsquerda = this.qualityOrder.indexOf(itemEsquerda);
                const posicaoDireita = this.qualityOrder.indexOf(itemDireita);
                if (posicaoEsquerda > posicaoDireita) {
                    copia[j] = itemDireita;
                    copia[j + 1] = itemEsquerda;
                }
            }
        }
        return copia;
    }
    extractAllQualities(titulo) {
        if (titulo === undefined || titulo === null || titulo === '') {
            return ['HD'];
        }
        const tituloLimpo = titulo.toLowerCase();
        const foundQualities = [];
        for (const item of this.explicitResolutionPatterns) {
            const padrao = item.pattern;
            const qualidade = item.quality;
            const achou = padrao.test(tituloLimpo);
            if (achou === true) {
                if (foundQualities.includes(qualidade) === false) {
                    foundQualities.push(qualidade);
                }
            }
        }
        if (foundQualities.length === 0) {
            return ['HD'];
        }
        const qualidadesPermitidas = [];
        for (let i = 0; i < foundQualities.length; i++) {
            const q = foundQualities[i];
            if (this.allowedQualities.includes(q) === true) {
                qualidadesPermitidas.push(q);
            }
        }
        return this.ordenarPorQualidade(qualidadesPermitidas);
    }
    extractBestQuality(title) {
        const allQualities = this.extractAllQualities(title);
        if (allQualities.length > 0) {
            return allQualities[0];
        }
        else {
            return 'HD';
        }
    }
    extractWorstQuality(title) {
        const allQualities = this.extractAllQualities(title);
        if (allQualities.length > 0) {
            const ultimaPosicao = allQualities.length - 1;
            return allQualities[ultimaPosicao];
        }
        else {
            return 'HD';
        }
    }
    hasMultipleQualities(title) {
        const qualities = this.extractAllQualities(title);
        if (qualities.length > 1) {
            return true;
        }
        else {
            return false;
        }
    }
    expandQualityRange(title) {
        if (title === undefined || title === null || title === '') {
            return ['HD'];
        }
        const cleanTitle = title.toLowerCase();
        const qualities = [];
        const rangePatterns = [
            /(\d{3,4}p)\s*\/\s*(\d{3,4}p)/gi,
            /(\d{3,4}p)\s*\|\s*(\d{3,4}p)/gi,
            /(\d{3,4}p)\s*&\s*(\d{3,4}p)/gi,
            /(\d{3,4}p)\s*\+\s*(\d{3,4}p)/gi
        ];
        for (const pattern of rangePatterns) {
            const matches = cleanTitle.match(pattern);
            if (matches !== null) {
                for (let i = 0; i < matches.length; i++) {
                    const trecho = matches[i];
                    const numberMatches = trecho.match(/\d{3,4}p/gi);
                    if (numberMatches !== null) {
                        for (let k = 0; k < numberMatches.length; k++) {
                            const num = numberMatches[k];
                            let qualidadeEncontrada = '';
                            if (num.includes('2160') || num.includes('4k')) {
                                qualidadeEncontrada = '2160p';
                            }
                            else if (num.includes('1080')) {
                                qualidadeEncontrada = '1080p';
                            }
                            else if (num.includes('720')) {
                                qualidadeEncontrada = '720p';
                            }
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
        if (qualities.length > 0) {
            return this.ordenarPorQualidade(qualities);
        }
        return this.extractAllQualities(title);
    }
    extractQuality(title) {
        return this.extractBestQuality(title);
    }
    extractQualityFromFilename(filename) {
        return this.extractBestQuality(filename);
    }
    extractQualityFromStreamName(name) {
        if (name === undefined || name === null || name === '') {
            return 'HD';
        }
        return this.extractBestQuality(name);
    }
    extractQualityOrNull(text) {
        if (text === undefined || text === null || text === '') {
            return null;
        }
        const q = this.extractBestQuality(text);
        if (q === 'HD') {
            return null;
        }
        else {
            return q;
        }
    }
    isValidQuality(quality) {
        return this.allowedQualities.includes(quality);
    }
    hasQuality(title, quality) {
        const qualities = this.extractAllQualities(title);
        return qualities.includes(quality);
    }
    getQualityOrder(quality) {
        const index = this.qualityOrder.indexOf(quality);
        if (index !== -1) {
            return index;
        }
        else {
            return this.qualityOrder.length;
        }
    }
}
exports.QualityDetector = QualityDetector;
