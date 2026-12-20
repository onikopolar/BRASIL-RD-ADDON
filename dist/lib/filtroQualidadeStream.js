const qualidades = ['1080p', '2160p', '720p', 'HD'];
export function verificarQualidade(qualidade) {
    for (let qualidadeSelecionada of qualidades) {
        if (qualidade === qualidadeSelecionada) {
            return true;
        }
    }
    return false;
}
