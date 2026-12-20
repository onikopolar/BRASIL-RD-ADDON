import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { version: versaoProjeto } = require('../../package.json');
export const manifest = {
    id: 'org.brasilrd.addon',
    version: versaoProjeto,
    name: 'BrasilRD',
    description: 'Addon brasileiro com suporte ao Torbox',
    logo: `${process.env.BASE_URL || 'http://localhost:7000'}/videos/logo.png`,
    background: 'https://raw.githubusercontent.com/Stremio/stremio-art/main/placeholder/background-1920x1080.jpg',
    contactEmail: '',
    resources: ['stream'],
    types: ['movie', 'series', 'anime', 'other'],
    catalogs: [],
    idPrefixes: ['tt', 'tmdb', 'tvdb', 'imdb'],
    behaviorHints: {
        configurable: true,
        configurationRequired: false,
        adult: false,
        p2p: false,
        preferredAudioLanguage: 'por'
    },
    config: [
        {
            key: 'apiKey',
            type: 'text',
            title: 'Chave de API do Torbox',
            required: true,
            placeholder: 'Cole sua chave de API do Torbox aqui'
        }
    ]
};
console.log('[Manifest] Brasil RD v1.0.1 - configurationRequired: false (Web Fix)');
