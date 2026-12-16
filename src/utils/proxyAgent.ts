import axios from 'axios';
import dns from 'dns';
import http from 'http';
import https from 'https';
import tls from 'tls';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { HttpProxyAgent } from 'http-proxy-agent';
import { SocksProxyAgent } from 'socks-proxy-agent';
import { Logger } from './logger.js';

const logger = new Logger('ProxyAgent');

const rawProxyUrl = (
  process.env.PROXY_URL ||
  process.env.HTTPS_PROXY ||
  process.env.HTTP_PROXY ||
  ''
).trim();

const isSocksProxy = /^socks/i.test(rawProxyUrl);
const hasProxy = rawProxyUrl.length > 0;

if (!hasProxy && process.env.DISABLE_CUSTOM_DNS !== 'true') {
  try {
    dns.setServers(['8.8.8.8', '1.1.1.1']);
  } catch {
    // ignore DNS override errors in restricted environments
  }
}

export class DnsAgent extends https.Agent {
  createConnection(options: any, cb: any): any {
    const hostname = options.hostname || options.host || '';
    (dns as any).resolve4(hostname, (err: any, addresses: string[]) => {
      if (err) return cb(err);
      const sock = tls.connect(
        {
          host: addresses[0],
          port: options.port || 443,
          servername: hostname,
          rejectUnauthorized: false,
        },
        () => cb(null, sock)
      );
      sock.on('error', cb);
    });
    return undefined as any;
  }
}

export function maskProxyUrl(url: string): string {
  return url.replace(/:\/\/([^:@]+):([^@]+)@/, '://$1:****@');
}

let sharedHttpsAgent: https.Agent | http.Agent;
let sharedHttpAgent: http.Agent | undefined;

if (hasProxy) {
  if (isSocksProxy) {
    const socksAgent = new SocksProxyAgent(rawProxyUrl, {
      keepAlive: true,
    });
    sharedHttpsAgent = socksAgent as unknown as https.Agent;
    sharedHttpAgent = socksAgent as unknown as http.Agent;
  } else {
    sharedHttpsAgent = new HttpsProxyAgent(rawProxyUrl, {
      keepAlive: true,
      rejectUnauthorized: false,
    }) as unknown as https.Agent;
    sharedHttpAgent = new HttpProxyAgent(rawProxyUrl, {
      keepAlive: true,
    }) as unknown as http.Agent;
  }
  axios.defaults.httpAgent = sharedHttpAgent;
  axios.defaults.httpsAgent = sharedHttpsAgent;
  axios.defaults.proxy = false;
  logger.info(`Proxy ativo configurado: ${maskProxyUrl(rawProxyUrl)}`);
} else {
  sharedHttpsAgent = new DnsAgent({ keepAlive: true });
  sharedHttpAgent = undefined;
}

export function isProxyEnabled(): boolean {
  return hasProxy;
}

export function getProxyUrl(): string | undefined {
  return hasProxy ? rawProxyUrl : undefined;
}

export function getHttpsAgent(): any {
  return sharedHttpsAgent;
}

export function getHttpAgent(): any {
  return sharedHttpAgent;
}

export function getCustomLookup():
  | ((hostname: string, opts: any, cb: any) => void)
  | undefined {
  if (hasProxy || process.env.DISABLE_CUSTOM_DNS === 'true') {
    return undefined;
  }
  return (hostname: string, _opts: any, cb: any) => {
    dns.resolve4(hostname, (err, addresses) => {
      if (err) return cb(err);
      cb(null, addresses[0], 4);
    });
  };
}

export function getAxiosNetworkConfig(): Record<string, any> {
  if (hasProxy) {
    return {
      httpAgent: sharedHttpAgent,
      httpsAgent: sharedHttpsAgent,
      proxy: false,
    };
  }
  const lookup = getCustomLookup();
  return {
    httpsAgent: sharedHttpsAgent,
    ...(lookup ? { lookup } : {}),
  };
}
