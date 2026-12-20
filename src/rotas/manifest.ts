// Manifest do Addon Brasil RD
// Versao sincronizada automaticamente com package.json

import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { version: versaoProjeto } = require('../../package.json');

export const manifest = {
    id: 'org.brasilrd.addon',

    version: versaoProjeto,
    
    // Informações básicas
    name: 'BrasilRD',
    description: 'Addon brasileiro com suporte ao Torbox',
    
    // Imagens
    logo: `${process.env.BASE_URL || 'http://localhost:7000'}/videos/logo.png`,
    background: 'https://raw.githubusercontent.com/Stremio/stremio-art/main/placeholder/background-1920x1080.jpg',
    contactEmail: '',
    
    // Recursos e tipos suportados
    // Incluindo 'anime' e 'other' para maior compatibilidade com Torrentio
    resources: ['stream'],
    types: ['movie', 'series', 'anime', 'other'],
    
    // Catálogos vazios - foco em busca por ID
    catalogs: [],
    
    // Prefixos de ID suportados
    idPrefixes: ['tt', 'tmdb', 'tvdb', 'imdb'],
    
    // Comportamento do addon
    // IMPORTANTE: configurationRequired: false para funcionar no Stremio Web
    behaviorHints: {
        configurable: true,
        configurationRequired: false,
        adult: false,
        p2p: false,
        preferredAudioLanguage: 'por'   // Força áudio PT-BR no Stremio Web
    },
    
    // Configuração opcional (API Key do Torbox)
    config: [
        {
            key: 'apiKey',
            type: 'text',
            title: 'Chave de API do Torbox',
            required: true,           // Requerido para funcionalidade completa
            placeholder: 'Cole sua chave de API do Torbox aqui'
        }
    ]
};

// Log para debug - versão atual
console.log('[Manifest] Brasil RD v1.0.1 - configurationRequired: false (Web Fix)');