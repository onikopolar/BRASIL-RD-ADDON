"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.verificarQualidade = verificarQualidade;
const qualidades = ['1080p', '2160p', '720p', 'HD'];
function verificarQualidade(qualidade) {
    for (let qualidadeSelecionada of qualidades) {
        if (qualidade === qualidadeSelecionada) {
            return true;
        }
    }
    return false;
}
