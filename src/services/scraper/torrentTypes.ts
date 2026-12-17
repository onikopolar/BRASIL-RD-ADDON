export interface TorrentResult {
  title: string;
  htmlTitle?: string;
  magnet: string;
  seeders: number;
  leechers: number;
  size: string;
  quality: string;
  provider: string;
  language: string;
  type: 'movie' | 'series';
  relevanceScore: number;
  sizeInBytes: number;
  season?: number;
  episode?: number;
  episodeEnd?: number;
  lastUpdated: Date;
  confidence: number;
  originalTitle?: string;
  year?: number;
  years?: number[];
  canonicalName?: string;
  infoHash?: string;
  imdbConfirmed?: boolean;
}

export interface TorrentIndexerResult {
    title: string;
    magnet_link: string;
    seed_count: number;
    leech_count: number;
    size: string;
    info_hash: string;
    date: string;
    details: string;
    original_title?: string;
    imdb?: string;
}

export interface ScraperProvider {
    name: string;
    baseUrl: string;
    searchPath: string;
    itemSelector: string;
    titleSelector: string;
    linkSelector: string;
    priority: number;
    timeout: number;
    requiresVPN?: boolean;
    usesAPI?: boolean;
    apiEndpoint?: string;
    needsIndividualPageScrape?: boolean;
}

export interface QualityPattern {
    pattern: RegExp;
    quality: string;
    confidence: number;
}