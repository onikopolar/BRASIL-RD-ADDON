require('dotenv/config');
console.log('DATABASE_URL existe?', !!process.env.DATABASE_URL);

const { Client } = require('pg');
const { analisarMagnet } = require('../dist/magnet/magnetHelper.js')
const { QualityDetector } = require('../dist/lib/qualityDetector.js');

const cliente = new Client({
    connectionString: process.env.DATABASE_URL
});


async function analisarQualidade() {
    try {
        await cliente.connect();
        console.log("conectou");

        const respostaDeDados = cliente.query('SELECT "infoHash", "magnet", "qualidade","title" FROM torrents');
        console.log("pegou os dados diabo")

        const dados = await respostaDeDados


        let qualidadeIrada = QualityDetector.getInstance()

        for (let torrentAtual of dados.rows) {

            let { magnet, infoHash } = torrentAtual

            let dadosalterados = await analisarMagnet(magnet)



            const resultado = qualidadeIrada.extractAllQualities(dadosalterados?.nome)
            console.log("resultado?", resultado);

            let qualidadeFinal = ''

            if (resultado[0] !== 'HD') {
                qualidadeFinal = resultado[0]
            } else {
                qualidadeFinal = 'HD'
            }

            console.log('Qualidade alterada final:', qualidadeFinal)

            const atualizarDados = await cliente.query('UPDATE torrents SET qualidade = $1 WHERE "infoHash" = $2', [qualidadeFinal, infoHash])
            console.log('atualizou', atualizarDados.rowCount, 'linhas(s)')


        }

    } catch (erro) {
        console.log(erro.message);
    } finally {
        cliente.end()
    }


};

analisarQualidade()



