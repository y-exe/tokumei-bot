import { lookup } from 'node:dns/promises';
import { request } from 'node:https';
import { isIP } from 'node:net';
import { UserError } from '../domain/errors.js';

export function isPublicAddress(address: string): boolean {
  if (isIP(address) === 4) {
    const [a = 0, b = 0] = address.split('.').map(Number);
    return !(
      a === 0 ||
      a === 10 ||
      a === 127 ||
      a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && (b === 0 || b === 168)) ||
      (a === 198 && (b === 18 || b === 19 || b === 51)) ||
      (a === 203 && b === 0)
    );
  }
  if (isIP(address) === 6) {
    const value = address.toLowerCase();
    return /^[23][0-9a-f]{3}:/.test(value) && !value.startsWith('2001:db8:') && !value.startsWith('2001:0:') && !value.startsWith('2002:');
  }
  return false;
}

export interface HttpResult {
  data: Buffer;
  contentType: string;
  url: string;
}
export const MAX_DOWNLOAD_BYTES = 32 * 1024 * 1024;
export class SafeHttp {
  async get(value: string, maxBytes: number, headers: Record<string, string> = {}, redirects = 0): Promise<HttpResult> {
    return this.request('GET', value, maxBytes, headers, undefined, redirects);
  }
  async postJson<T = unknown>(value: string, body: unknown, maxBytes = 2 * 1024 * 1024): Promise<T> {
    const payload = JSON.stringify(body);
    const result = await this.request(
      'POST',
      value,
      maxBytes,
      { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(payload)) },
      payload,
    );
    try {
      return JSON.parse(result.data.toString('utf8'));
    } catch {
      throw new UserError('取得先から画像情報を読み取れませんでした。画像を直接添付してください。');
    }
  }
  private async request(
    method: 'GET' | 'POST',
    value: string,
    maxBytes: number,
    headers: Record<string, string> = {},
    body: string | undefined,
    redirects = 0,
  ): Promise<HttpResult> {
    maxBytes = Math.min(maxBytes, MAX_DOWNLOAD_BYTES);
    if (!(maxBytes > 0)) throw new UserError('取得サイズの上限が不正です。');
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      throw new UserError('URLの形式を確認してください。');
    }
    if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443'))
      throw new UserError('取得できるのは認証情報を含まないHTTPSのURLです。');
    const host = url.hostname.replace(/^\[|\]$/g, '');
    const dnsHost = host.includes('.') && !host.endsWith('.') ? `${host}.` : host;
    let dnsTimer: ReturnType<typeof setTimeout> | undefined;
    const addresses = await (async () => {
      try {
        return isIP(host)
          ? [{ address: host, family: isIP(host) }]
          : await Promise.race([
              lookup(dnsHost, { all: true }),
              new Promise<never>((_, reject) => {
                dnsTimer = setTimeout(() => reject(new UserError('接続先の確認がタイムアウトしました。')), 5000);
                dnsTimer.unref();
              }),
            ]);
      } finally {
        clearTimeout(dnsTimer);
      }
    })();
    if (!addresses.length || addresses.some((item) => !isPublicAddress(item.address))) throw new UserError('このURLの接続先は許可されていません。');
    const pinned = addresses[0]!;
    const result = await new Promise<HttpResult | { redirect: string }>((resolve, reject) => {
      const req = request(
        url,
        {
          method,
          headers: { 'User-Agent': 'TokumeiBot/2.0', ...headers },
          lookup: (_hostname, options, callback) => {
            if (typeof options === 'object' && options.all) (callback as unknown as (error: null, values: typeof addresses) => void)(null, [pinned]);
            else callback(null, pinned.address, pinned.family);
          },
        },
        (response) => {
          if (response.statusCode && [301, 302, 303, 307, 308].includes(response.statusCode)) {
            response.resume();
            if (!response.headers.location || redirects >= 3) {
              reject(new UserError('URLの転送が多すぎるため取得できません。'));
              return;
            }
            try {
              resolve({ redirect: new URL(response.headers.location, url).href });
            } catch {
              reject(new UserError('取得先の転送URLが不正です。'));
            }
            return;
          }
          if (response.statusCode !== 200) {
            response.resume();
            reject(new UserError('画像を取得できませんでした。公開状態を確認するか、画像を直接添付してください。'));
            return;
          }
          const size = Number(response.headers['content-length'] ?? 0);
          if (size > maxBytes) {
            response.destroy();
            reject(new UserError('取得するファイルのサイズが大きすぎます。'));
            return;
          }
          const parts: Buffer[] = [];
          let received = 0;
          response.on('data', (part: Buffer) => {
            received += part.length;
            if (received > maxBytes) {
              response.destroy();
              reject(new UserError('取得するファイルのサイズが大きすぎます。'));
            } else parts.push(part);
          });
          response.on('end', () => resolve({ data: Buffer.concat(parts), contentType: String(response.headers['content-type'] ?? ''), url: url.href }));
          response.on('error', reject);
        },
      );
      const timer = setTimeout(() => req.destroy(new UserError('画像の取得がタイムアウトしました。直接添付でも投稿できます。')), 15_000);
      req.on('close', () => clearTimeout(timer));
      req.on('error', reject);
      if (body) req.write(body);
      req.end();
    });
    if ('redirect' in result) {
      const forwarded = Object.fromEntries(
        Object.entries(new URL(result.redirect).hostname === url.hostname ? headers : {}).filter(([key]) => !key.startsWith('Content-')),
      );
      return this.get(result.redirect, maxBytes, forwarded, redirects + 1);
    }
    return result;
  }
  async json<T = unknown>(url: string, headers: Record<string, string> = {}): Promise<T> {
    const result = await this.get(url, 2 * 1024 * 1024, headers);
    try {
      return JSON.parse(result.data.toString('utf8'));
    } catch {
      throw new UserError('取得先から画像情報を読み取れませんでした。画像を直接添付してください。');
    }
  }
}

export class WorkQueue {
  private active = 0;
  private lanes = new Map<string, (() => void)[]>();
  private laneLimit: number;
  constructor(
    private concurrency = 2,
    private maxWaiting = 10,
  ) {
    this.laneLimit = Math.max(1, Math.ceil(maxWaiting / 3));
  }
  async run<T>(task: () => Promise<T>, key = ''): Promise<T> {
    const lane = this.lanes.get(key);
    if (this.active >= this.concurrency || lane?.length) {
      const laneWaiting = lane?.length ?? 0;
      const others = this.waiting() - laneWaiting;
      if (this.waiting() >= this.maxWaiting || (laneWaiting >= this.laneLimit && others > 0))
        throw new UserError('画像処理が混み合っています。少し待ってからお試しください。');
      await new Promise<void>((resolve) => (lane?.length ? lane.push(resolve) : this.lanes.set(key, [resolve])));
    } else this.active++;
    try {
      return await task();
    } finally {
      this.active--;
      this.pick();
    }
  }
  private waiting(): number {
    let total = 0;
    for (const lane of this.lanes.values()) total += lane.length;
    return total;
  }
  private pick(): void {
    while (this.active < this.concurrency) {
      let chosen: { key: string; resolve: () => void } | undefined;
      for (const [key, lane] of this.lanes)
        if (lane.length) {
          chosen = { key, resolve: lane.shift()! };
          break;
        }
      if (!chosen) return;
      const lane = this.lanes.get(chosen.key)!;
      if (lane.length) {
        this.lanes.delete(chosen.key);
        this.lanes.set(chosen.key, lane);
      } else this.lanes.delete(chosen.key);
      this.active++;
      chosen.resolve();
    }
  }
}
