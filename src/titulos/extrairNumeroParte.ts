import { normalizarTexto } from "./TechnicalWords.js";


// Ordem canônica: índice 0 → 1, índice 1 → 2, ...
// Já em forma normalizada ("três" → "tres", "seis" → "seis").
export const numerosEmLetras = [
  'um', 'dois', 'tres', 'quatro', 'cinco',
  'seis', 'sete', 'oito', 'nove', 'dez',
];

export const marcadores = '(?:part|parte|chapter|capitulo|cap|vol|volume|book|livro)';


// Extrai o número de "parte" de um título (Part 1, Parte II, Capítulo 3, Vol. 2...).
// Devolve null quando o título não declara parte.
export function extrairNumeroParte(titulo: string): number | null {
  if (!titulo) return null;

  const t = normalizarTexto(titulo);

  const ROMANOS: Record<string, number> = {
    i: 1, ii: 2, iii: 3, iv: 4, v: 5, vi: 6, vii: 7, viii: 8, ix: 9, x: 10,
    xi: 11, xii: 12, xiii: 13, xiv: 14, xv: 15, xvi: 16,
  };


  // 1) Numérico: "part 2", "parte 2", "cap 3", "vol. 2"
  const numerico = t.match(new RegExp(`\\b${marcadores}\\s*\\.?\\s*(\\d{1,2})\\b`, 'i'));
  if (numerico) {
    const n = parseInt(numerico[1], 10);
    return n > 0 ? n : null;
  }

  // 2) Em letras: "parte dois", "parte tres", "parte seis"
  const emLetras = t.match(
    new RegExp(`\\b${marcadores}\\s*\\.?\\s*(${numerosEmLetras.join('|')})\\b`, 'i')
  );
  if (emLetras) {
    const idx = numerosEmLetras.indexOf(emLetras[1].toLowerCase());
    return idx >= 0 ? idx + 1 : null;
  }

  // 3) Romano: "part II", "parte ii", "cap I"
  const romano = t.match(new RegExp(`\\b${marcadores}\\s*\\.?\\s*([ivx]{1,6})\\b`, 'i'));
  if (romano) {
    return ROMANOS[romano[1].toLowerCase()] ?? null;
  }

  return null;
}

export function transformarQueryParte(query: string): string {
  const numeroParte = extrairNumeroParte(query);              // descobre o número da parte (2, 3...) ou null se não houver
  if (numeroParte === null) return query;                     // sem marcador de parte → devolve a query intacta

  const palavraPorExtenso = numerosEmLetras[numeroParte - 1]; // índice 0 = "um", então parte 2 → "dois"
  if (!palavraPorExtenso) return query;                       // número fora de 1..10 → não há por extenso, devolve intacta

  // casa o numeral que vem DEPOIS do marcador, capturando o que está lá (dígito ou palavra)
  const regexNumeral = new RegExp(`(\\b${marcadores}\\s*\\.?\\s*)(\\d{1,2}|${numerosEmLetras.join('|')})\\b`, 'i');
  const achou = query.match(regexNumeral);
  if (!achou) return query;                                   // não achou o numeral (ex.: romano "II") → não mexe

  const numeralAtual = achou[2].toLowerCase();
  const ehDigito = /^\d+$/.test(numeralAtual);                // se é "2" → troca pra "dois"; se é "dois" → troca pra "2"
  const substituto = ehDigito ? palavraPorExtenso : String(numeroParte);

  return query.replace(regexNumeral, `$1${substituto}`);
}
