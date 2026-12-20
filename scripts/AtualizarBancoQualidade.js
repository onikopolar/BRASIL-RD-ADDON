import 'dotenv/config';
import { Client } from 'pg';
import { analisarMagnet } from '../dist/magnet/magnetHelper.js';
import { QualityDetector } from '../dist/lib/qualityDetector.js';

console.log('DATABASE_URL existe?', !!process.env.DATABASE_URL);

const cliente = new Client({
    connectionString: process.env.DATABASE_URL
});

async function analisarQualidade() {
    try {
        await cliente.connect();
        console.log("conectou");

        const dados = await cliente.query('SELECT "infoHash", "magnet", "qualidade", "title" FROM torrents');
        console.log("pegou os dados diabo");

        const qualidadeIrada = QualityDetector.getInstance();

        for (let torrentAtual of dados.rows) {
            const { magnet, infoHash } = torrentAtual;

            const dadosalterados = await analisarMagnet(magnet);

            const resultado = qualidadeIrada.extractAllQualities(dadosalterados?.nome);
            console.log("resultado?", resultado);

            let qualidadeFinal = resultado[0] !== 'HD' ? resultado[0] : 'HD';

            console.log('Qualidade alterada final:', qualidadeFinal);

            const atualizarDados = await cliente.query(
                'UPDATE torrents SET qualidade = $1 WHERE "infoHash" = $2',
                [qualidadeFinal, infoHash]
            );
            console.log('atualizou', atualizarDados.rowCount, 'linha(s)');
        }
    } catch (erro) {
        console.log(erro.message);
    } finally {
        await cliente.end();
    }
}

analisarQualidade();