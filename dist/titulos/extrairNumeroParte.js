import { normalizarTexto } from "./TechnicalWords.js";
export const numerosEmLetras = [
    'um', 'dois', 'tres', 'quatro', 'cinco',
    'seis', 'sete', 'oito', 'nove', 'dez',
];
export const marcadores = '(?:part|parte|chapter|capitulo|cap|vol|volume|book|livro)';
export function extrairNumeroParte(titulo) {
    if (!titulo)
        return null;
    const t = normalizarTexto(titulo);
    const ROMANOS = {
        i: 1, ii: 2, iii: 3, iv: 4, v: 5, vi: 6, vii: 7, viii: 8, ix: 9, x: 10,
        xi: 11, xii: 12, xiii: 13, xiv: 14, xv: 15, xvi: 16,
    };
    const numerico = t.match(new RegExp(`\\b${marcadores}\\s*\\.?\\s*(\\d{1,2})\\b`, 'i'));
    if (numerico) {
        const n = parseInt(numerico[1], 10);
        return n > 0 ? n : null;
    }
    const emLetras = t.match(new RegExp(`\\b${marcadores}\\s*\\.?\\s*(${numerosEmLetras.join('|')})\\b`, 'i'));
    if (emLetras) {
        const idx = numerosEmLetras.indexOf(emLetras[1].toLowerCase());
        return idx >= 0 ? idx + 1 : null;
    }
    const romano = t.match(new RegExp(`\\b${marcadores}\\s*\\.?\\s*([ivx]{1,6})\\b`, 'i'));
    if (romano) {
        return ROMANOS[romano[1].toLowerCase()] ?? null;
    }
    return null;
}
export function transformarQueryParte(query) {
    const numeroParte = extrairNumeroParte(query);
    if (numeroParte === null)
        return query;
    const palavraPorExtenso = numerosEmLetras[numeroParte - 1];
    if (!palavraPorExtenso)
        return query;
    const regexNumeral = new RegExp(`(\\b${marcadores}\\s*\\.?\\s*)(\\d{1,2}|${numerosEmLetras.join('|')})\\b`, 'i');
    const achou = query.match(regexNumeral);
    if (!achou)
        return query;
    const numeralAtual = achou[2].toLowerCase();
    const ehDigito = /^\d+$/.test(numeralAtual);
    const substituto = ehDigito ? palavraPorExtenso : String(numeroParte);
    return query.replace(regexNumeral, `$1${substituto}`);
}
