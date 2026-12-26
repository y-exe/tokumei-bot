import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import dns from 'node:dns/promises';
import { EventEmitter } from 'node:events';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { mock, test } from 'node:test';
import sharp from 'sharp';
import { defaults } from '../src/domain/config.js';
import { UserError } from '../src/domain/errors.js';
import { isPublicAddress, MAX_DOWNLOAD_BYTES, SafeHttp, WorkQueue } from '../src/media/http.js';
import { isHtml, pageMedia, videoContentType } from '../src/media/page.js';
import { MediaService, videoSourceUrl } from '../src/media/service.js';

test('画像処理で不要なSVG・PDF・TIFFをデコードせず、JPEG・PNG・WebP・GIF・AVIFは維持する', async () => {
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>');
  await assert.rejects(sharp(svg).metadata(), /blocked|unsupported|not supported/i);
  const source = sharp({ create: { width: 8, height: 8, channels: 3, background: 'white' } });
  const tiff = await source.clone().tiff().toBuffer();
  await assert.rejects(sharp(tiff).metadata(), /blocked|unsupported|not supported/i);
  for (const format of ['jpeg', 'png', 'webp', 'gif', 'avif'] as const) {
    const data = await source.clone().toFormat(format).toBuffer();
    assert.equal((await sharp(data).metadata()).width, 8);
  }
});

test('汎用ページは本文の大きな画像を順番に選び、関連画像・広告・小さいアイコンを混ぜない', () => {
  const html = Buffer.from(`<meta property="og:image" content="/cover-small.jpg">
    <header><img src="/logo.jpg" width="800" height="800"></header>
    <main><article><img src="/1.webp" width="720" height="1040">
    <img src="/placeholder.gif" data-src="/2.webp?quality=90&amp;size=full" width="720" height="1040">
    <picture><source srcset="/3-small.webp 300w, /3-full.webp 1200w"><img src="/fallback.jpg"></picture>
    <img src="/avatar.jpg" width="64" height="64"><img src="/loading.gif" data-original="/4.webp" width="100%" height="auto">
    <div class="related-posts"><img src="/related.jpg" width="720" height="1040"></div></article></main>
    <aside><img src="/advert.jpg" width="900" height="900"></aside>`);
  assert.deepEqual(pageMedia(html, 'https://example.com/chapter/'), [
    { url: 'https://example.com/1.webp', kind: 'image' },
    { url: 'https://example.com/2.webp?quality=90&size=full', kind: 'image' },
    { url: 'https://example.com/3-full.webp', kind: 'image' },
    { url: 'https://example.com/4.webp', kind: 'image' },
  ]);
  assert.deepEqual(pageMedia(Buffer.from('<div><img data-srcset="/small.jpg 1x, /full.jpg 2x" width="720" height="1040"></div>'), 'https://example.com/'), [
    { url: 'https://example.com/full.jpg', kind: 'image' },
  ]);
});

test('サイドバーありのレイアウト属性で本文全体を除外せず、遅延読み込みの連続画像を取得する', () => {
  const html = Buffer.from(`<html><body class="single has-sidebar sidebar-right"><meta property="og:image" content="/cover.webp">
    <div class="main-with-sidebar"><main><article class="post has-post-thumbnail"><div class="content">
    <img src="/1.webp" width="1200" height="900"><img data-src="/2.webp" width="850" height="1200" class="lazyload">
    <img data-src="/3.webp" width="850" height="1200" class="lazyload"></div></article></main></div>
    <div class="post-related"><img src="/related.webp" width="850" height="1200"></div><aside><img src="/sidebar.webp" width="850" height="1200"></aside></body></html>`);
  assert.deepEqual(
    pageMedia(html, 'https://example.com/article/').map((item) => new URL(item.url).pathname),
    ['/1.webp', '/2.webp', '/3.webp'],
  );
});

test('汎用の連続画像は最大10枚を取得し、上限と出典を案内する', async () => {
  const image = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#3366cc' } })
    .webp()
    .toBuffer();
  const calls: string[] = [];
  class GalleryHttp extends SafeHttp {
    override async get(url: string, _max?: number, headers?: Record<string, string>) {
      if (url.includes('/chapter'))
        return {
          data: Buffer.from(
            `<main>${Array.from({ length: 12 }, (_, i) => `<img data-src="https://cdn.example/${i + 1}.webp" width="720" height="1040">`).join('')}</main>`,
          ),
          contentType: 'text/html',
          url,
        };
      calls.push(url);
      assert.equal(headers?.Referer, 'https://example.com/chapter');
      return { data: image, contentType: 'image/webp', url };
    }
  }
  const config = structuredClone(defaults);
  config.content.allowNsfw = true;
  config.content.allowNsfl = true;
  const result = await new MediaService(new GalleryHttp()).fromUrl('https://example.com/chapter?private=value', config);
  assert.equal(result.files.length, 10);
  assert.equal(calls.length, 10);
  assert.ok(result.warnings.some((message) => message.includes('先頭10件')));
  assert.equal(calls[0], 'https://cdn.example/1.webp');
  assert.equal(calls.at(-1), 'https://cdn.example/10.webp');
});

test('本文画像に内部URLを仕込まれても取得しない', async () => {
  class InternalHttp extends SafeHttp {
    override async get(url: string, max: number, headers?: Record<string, string>) {
      if (url === 'https://example.com/page')
        return { data: Buffer.from('<main><img src="https://127.0.0.1/private.png" width="720" height="1040"></main>'), contentType: 'text/html', url };
      return super.get(url, max, headers);
    }
  }
  await assert.rejects(new MediaService(new InternalHttp()).fromUrl('https://example.com/page', defaults), /ファイルを取得できません/);
});

test('HTMLの公開メディア情報を読み、スクリプト・プレイヤー・認証付きURLは実行も取得もしない', () => {
  const html = Buffer.from(`<html><head><script>const x='<meta property="og:image" content="https://evil.example/fake.png">';</script>
    <meta content="/photo.jpg?format=jpg&amp;name=orig" property="og:image"><meta name="twitter:image" content="/photo.jpg?format=jpg&amp;name=orig">
    <meta property="og:video:secure_url" content="//cdn.example/clip.mp4"><meta name="twitter:player" content="https://player.example/embed">
    <meta property="og:image" content="file:///etc/passwd"><meta property="og:image" content="https://user:pass@example.com/photo"></head>
    <video><source src="/second.webm"></video><source src="/outside.webm"><iframe src="https://player.example/other"></iframe></html>`);
  assert.equal(isHtml(html, 'application/octet-stream'), true);
  assert.deepEqual(pageMedia(html, 'https://example.com/post'), [
    { url: 'https://cdn.example/clip.mp4', kind: 'video' },
    { url: 'https://example.com/second.webm', kind: 'video' },
    { url: 'https://example.com/photo.jpg?format=jpg&name=orig', kind: 'image' },
  ]);
  assert.equal(videoContentType(Buffer.from('0000ftypavif')), undefined);
  assert.equal(videoContentType(Buffer.from('0000ftypisom')), 'video/mp4');
});

test('XでHTMLが返っても投稿番号のファイルを添付せず、公開画像を取得し直す', async () => {
  const image = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#3366cc' } })
    .png()
    .toBuffer();
  const calls: string[] = [];
  class PageHttp extends SafeHttp {
    override async json<T>(): Promise<T> {
      return { tweet: { media: { all: [{ type: 'photo', url: 'https://fxtwitter.com/meganegumasanV/status/2117201019331617116' }] } } } as T;
    }
    override async get(url: string) {
      calls.push(url);
      return url.includes('fxtwitter.com')
        ? {
            data: Buffer.from('<!DOCTYPE html><meta property="og:image" content="https://pbs.twimg.com/media/HWHPDweawAAyNC9.jpg?name=orig">'),
            contentType: 'image/jpeg',
            url,
          }
        : { data: image, contentType: 'image/png', url };
    }
  }
  const config = structuredClone(defaults);
  config.content.allowNsfw = true;
  config.content.allowNsfl = true;
  const result = await new MediaService(new PageHttp()).fromUrl('https://x.com/meganegumasanV/status/2117201019331617116?a=private&s=20', config);
  assert.equal(result.files.length, 1);
  assert.equal(result.files[0]!.kind, 'image');
  assert.match(result.files[0]!.name, /^image_1\./);
  assert.equal(calls[1], 'https://pbs.twimg.com/media/HWHPDweawAAyNC9.jpg?name=orig');
  assert.equal(result.source, 'https://x.com/meganegumasanV/status/2117201019331617116');
});

test('未対応の公開ページから画像と動画を取得し、HTMLやJSONだけのページをファイルにしない', async () => {
  const image = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#3366cc' } })
    .avif()
    .toBuffer();
  const calls: string[] = [];
  class PageHttp extends SafeHttp {
    override async get(url: string) {
      calls.push(url);
      if (url.endsWith('/json')) return { data: Buffer.from('{"message":"not an image"}'), contentType: 'application/json', url };
      if (url.endsWith('/empty')) return { data: Buffer.from('<html>ログインしてください</html>'), contentType: 'text/html', url };
      if (url.endsWith('/image')) return { data: image, contentType: 'application/octet-stream', url };
      if (url.endsWith('/video')) return { data: Buffer.from('0000ftypisom'), contentType: 'application/octet-stream', url };
      return { data: Buffer.from('<html><meta property="og:image" content="/image"><video src="/video"></video></html>'), contentType: 'text/html', url };
    }
  }
  const config = structuredClone(defaults);
  config.content.allowNsfw = true;
  config.content.allowNsfl = true;
  const service = new MediaService(new PageHttp());
  const result = await service.fromUrl('https://example.com/post', config);
  assert.deepEqual(
    result.files.map((file) => file.kind),
    ['video', 'image'],
  );
  assert.equal(result.files[0]!.name, 'video.mp4');
  for (const path of ['empty', 'json']) await assert.rejects(service.fromUrl(`https://example.com/${path}`, config), /ファイルを取得できません/);
  const disabled = structuredClone(config);
  disabled.content.providers = ['x'];
  const count = calls.length;
  await assert.rejects(service.fromUrl('https://example.com/post', disabled), /無効/);
  assert.equal(calls.length, count);
});

test('公開ページの取得は一段だけで、抽出先の禁止ドメインも拒否する', async () => {
  const calls: string[] = [];
  class RecursiveHttp extends SafeHttp {
    override async get(url: string) {
      calls.push(url);
      return { data: Buffer.from('<html><meta property="og:image" content="https://blocked.example/next"></html>'), contentType: 'text/html', url };
    }
  }
  const service = new MediaService(new RecursiveHttp());
  await assert.rejects(service.fromUrl('https://example.com/post', defaults), /ファイルを取得できません/);
  assert.equal(calls.length, 2);
  const config = structuredClone(defaults);
  config.policy.blockedDomains = ['blocked.example'];
  await assert.rejects(service.fromUrl('https://example.com/post', config), /禁止/);
  assert.equal(calls.length, 3);
});

test('X動画の安全判定はHTMLプレイヤーではなく元のMP4を取得する', () => {
  assert.equal(videoSourceUrl('https://x-p.yexe.xyz/amplify_video/123/vid/clip.mp4?tag=12'), 'https://video.twimg.com/amplify_video/123/vid/clip.mp4?tag=12');
  for (const url of [
    'https://video.twimg.com/a.mp4',
    'https://example.com/a.mp4',
    'https://x-p.yexe.xyz.evil.example/a.mp4',
    'https://user@x-p.yexe.xyz/a.mp4',
    'http://x-p.yexe.xyz/a.mp4',
  ])
    assert.equal(videoSourceUrl(url), url);
});

test('添付とURLのファイル合計容量を制限し、容量超過は途中成功扱いにしない', async () => {
  const data = Buffer.alloc(17 * 1024 * 1024);
  data.write('ftypisom', 4);
  class CapacityHttp extends SafeHttp {
    override async get(url: string) {
      return { data, contentType: 'application/octet-stream', url };
    }
  }
  const service = new MediaService(new CapacityHttp());
  await assert.rejects(service.attachments(['https://example.com/one.bin', 'https://example.com/two.bin'], defaults), /合計容量/);
  service.resolve = async () => ({
    provider: 'direct',
    source: 'https://example.com/post',
    warnings: [],
    media: [
      { url: 'https://example.com/one.bin', kind: 'video' },
      { url: 'https://example.com/two.bin', kind: 'video' },
    ],
  });
  await assert.rejects(service.fromUrl('https://example.com/post', defaults), /合計容量/);
  service.optimize = async (data) => ({ data: Buffer.from('small'), safetyInput: data, name: 'image.jpg', kind: 'image' });
  await assert.rejects(service.attachments(['https://example.com/one.bin', 'https://example.com/two.bin'], defaults), /合計容量/);
  await assert.rejects(service.fromUrl('https://example.com/post', defaults), /合計容量/);
});

test('公開URLのDNS検索は絶対名を使い、検索ドメインを付けず内部IPの混在を拒否する', async () => {
  const names: string[] = [];
  const lookupMock = mock.method(dns, 'lookup', async (host: string) => {
    names.push(host);
    return host === 'mixed.example.'
      ? [
          { address: '1.1.1.1', family: 4 },
          { address: '127.0.0.1', family: 4 },
        ]
      : [{ address: '127.0.0.1', family: 4 }];
  });
  syncBuiltinESMExports();
  try {
    const http = new SafeHttp();
    for (const url of [
      'https://misskey.io/api/notes/show',
      'https://media.misskeyusercontent.jp/a.webp',
      'https://already.example./file',
      'https://mixed.example/file',
    ])
      await assert.rejects(http.get(url, 1000), /許可されていません/);
    assert.deepEqual(names, ['misskey.io.', 'media.misskeyusercontent.jp.', 'already.example.', 'mixed.example.']);
  } finally {
    lookupMock.mock.restore();
    syncBuiltinESMExports();
  }
});

test('無制限指定でも巨大な応答を拒否し、不正な転送URLでプロセスを落とさない', async () => {
  let malformedRedirect = false;
  const requestMock = mock.method(https, 'request', (_url: unknown, _options: unknown, callback: (response: unknown) => void) => {
    const req = new EventEmitter() as EventEmitter & { end(): void; destroy(error: Error): void };
    req.destroy = (error) => {
      req.emit('error', error);
      req.emit('close');
    };
    req.end = () =>
      queueMicrotask(() => {
        try {
          callback(
            malformedRedirect
              ? { statusCode: 302, headers: { location: 'https://[' }, resume() {} }
              : { statusCode: 200, headers: { 'content-length': String(MAX_DOWNLOAD_BYTES + 1) }, destroy() {} },
          );
        } finally {
          req.emit('close');
        }
      });
    return req;
  });
  syncBuiltinESMExports();
  try {
    const http = new SafeHttp();
    await assert.rejects(http.get('https://1.1.1.1/file', Infinity), /大きすぎ/);
    malformedRedirect = true;
    await assert.rejects(http.get('https://1.1.1.1/file', 1000), /転送URLが不正/);
  } finally {
    requestMock.mock.restore();
    syncBuiltinESMExports();
  }
});

test('画像取得は内部IP・特殊アドレス・認証URL・非HTTPSを拒否する', async () => {
  for (const ip of [
    '127.0.0.1',
    '10.0.0.1',
    '172.16.0.1',
    '192.168.1.1',
    '169.254.169.254',
    '100.64.0.1',
    '::1',
    'fc00::1',
    'fe80::1',
    '::ffff:127.0.0.1',
    '2001:db8::1',
  ])
    assert.equal(isPublicAddress(ip), false, ip);
  assert.equal(isPublicAddress('1.1.1.1'), true);
  assert.equal(isPublicAddress('2606:4700:4700::1111'), true);
  const http = new SafeHttp();
  for (const url of ['http://example.com/a', 'https://user:pass@example.com/a', 'https://127.0.0.1/a', 'https://localhost/a', 'https://example.com:8443/a'])
    await assert.rejects(http.get(url, 100), /HTTPS|許可されていません/);
});
test('画像処理は透明度を保ち、サイズを抑え、位置情報と元の名前を除去する', async () => {
  const source = await sharp({ create: { width: 2000, height: 1800, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0.5 } } })
    .png()
    .withMetadata()
    .toBuffer();
  const service = new MediaService();
  const result = await service.optimize(source, defaults);
  const metadata = await sharp(result.data).metadata();
  assert.ok(metadata.hasAlpha);
  assert.ok(metadata.width! <= 1600);
  assert.ok(metadata.height! <= 1600);
  assert.equal(metadata.exif, undefined);
  assert.equal(result.name, 'image_1.png');
  const notImage = await service.optimize(Buffer.from('not an image'), defaults, 0, 'memo.txt', 'text/plain');
  assert.equal(notImage.kind, 'file');
  assert.equal(notImage.name, 'memo.txt');
  assert.deepEqual(notImage.data, Buffer.from('not an image'));
});

test('画像取得と最適化は旧ファイルサイズ設定で投稿を拒否しない', async () => {
  const source = await sharp({ create: { width: 100, height: 100, channels: 3, background: 'red' } })
    .png()
    .toBuffer();
  const config = structuredClone(defaults);
  config.content.maxFileMB = 0;
  let byteLimit: number | undefined;
  class ImageHttp extends SafeHttp {
    override async get(url: string, maxBytes: number) {
      byteLimit = maxBytes;
      return { data: source, contentType: 'image/png', url };
    }
  }
  const files = await new MediaService(new ImageHttp()).attachments(['https://example.com/image.png'], config);
  assert.equal(byteLimit, MAX_DOWNLOAD_BYTES);
  assert.equal(files.length, 1);
  assert.ok(files[0]!.data.length > 0);
});

test('旧10MB上限を超える実画像を取得して最適化できる', async () => {
  const source = await sharp(randomBytes(2048 * 2048 * 3), { raw: { width: 2048, height: 2048, channels: 3 } })
    .png({ compressionLevel: 0 })
    .toBuffer();
  assert.ok(source.length > 10 * 1024 * 1024);
  class LargeHttp extends SafeHttp {
    override async get(url: string, maxBytes: number) {
      assert.equal(maxBytes, MAX_DOWNLOAD_BYTES);
      return { data: source, contentType: 'image/png', url };
    }
  }
  const files = await new MediaService(new LargeHttp()).attachments(['https://example.com/large.png'], defaults);
  assert.equal(files.length, 1);
  assert.ok(files[0]!.data.length > 0);
  assert.ok((await sharp(files[0]!.data).metadata()).width! <= 1600);
});
test('画像キューは同時実行を制限し、満杯時は分かるエラーを出す', async () => {
  const queue = new WorkQueue(1, 1);
  let release!: () => void;
  let active = 0;
  let maximum = 0;
  const first = queue.run(async () => {
    active++;
    maximum = Math.max(maximum, active);
    await new Promise<void>((resolve) => (release = resolve));
    active--;
  });
  const second = queue.run(async () => {
    active++;
    maximum = Math.max(maximum, active);
    active--;
  });
  await assert.rejects(
    queue.run(async () => undefined),
    /混み合って/,
  );
  release();
  await Promise.all([first, second]);
  assert.equal(maximum, 1);
});
test('URL判定は正規のドメインだけをXとして扱い、無効なサービスを取得前に拒否する', async () => {
  const image = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#3366cc' } })
    .png()
    .toBuffer();
  class StubHttp extends SafeHttp {
    calls: string[] = [];
    override async json<T>(url: string): Promise<T> {
      this.calls.push(url);
      return {
        tweet: {
          media: {
            all: [
              { type: 'photo', url: 'https://pbs.twimg.com/a.jpg' },
              { type: 'video', url: 'https://video.twimg.com/a.mp4' },
            ],
          },
        },
      } as T;
    }
    override async get(url: string) {
      return { data: image, contentType: 'image/png', url };
    }
  }
  const http = new StubHttp();
  const service = new MediaService(http);
  const result = await service.resolve('https://x.com/example/status/123?s=20', defaults);
  assert.equal(result.provider, 'x');
  assert.equal(result.media.length, 2);
  assert.equal(result.source, 'https://x.com/example/status/123');
  assert.equal(result.warnings.length, 0);
  const fromUrl = await service.fromUrl('https://x.com/example/status/123?s=20', defaults);
  assert.equal(fromUrl.files.length, 1);
  assert.equal(fromUrl.videoLinks.length, 1);
  assert.equal(fromUrl.videoLinks[0], 'https://x-p.yexe.xyz/a.mp4');
  const disabled = structuredClone(defaults);
  disabled.content.providers = ['pixiv'];
  await assert.rejects(service.resolve('https://x.com/example/status/123', disabled), /無効/);
  const fake = await service.resolve('https://x.com.evil.example/example/status/123', defaults);
  assert.equal(fake.provider, 'direct');
});

test('取得先の応答形式変更・JSON不正は入力項目の英語エラーではなく次の操作を案内する', async () => {
  class ChangedHttp extends SafeHttp {
    override async json<T>(): Promise<T> {
      return { body: { unexpected: true } } as T;
    }
  }
  await assert.rejects(
    new MediaService(new ChangedHttp()).resolve('https://www.pixiv.net/artworks/123', defaults),
    (error) => error instanceof UserError && error.message.includes('画像を直接添付'),
  );
  class InvalidHttp extends SafeHttp {
    override async json<T>(): Promise<T> {
      throw new SyntaxError('unexpected response data');
    }
  }
  await assert.rejects(
    new MediaService(new InvalidHttp()).resolve('https://bsky.app/profile/bsky.app/post/abc', defaults),
    (error) => error instanceof UserError && !error.message.includes('unexpected response data'),
  );
});

test('一部画像の取得失敗は元の番号で案内し、取得できた画像を安全な名前でプレビューに残す', async () => {
  const image = await sharp({ create: { width: 16, height: 16, channels: 3, background: '#00aa66' } })
    .png()
    .toBuffer();
  class PartialHttp extends SafeHttp {
    override async json<T>(): Promise<T> {
      return { error: false, body: [1, 2, 3].map((i) => ({ urls: { original: `https://i.pximg.net/${i}.png` } })) } as T;
    }
    override async get(url: string) {
      if (!url.endsWith('/2.png')) throw new UserError('failed');
      return { data: image, contentType: 'image/png', url };
    }
  }
  const result = await new MediaService(new PartialHttp()).fromUrl('https://www.pixiv.net/artworks/123', defaults);
  assert.equal(result.files.length, 1);
  assert.ok(result.files[0]!.name.startsWith('image_1.'));
  assert.ok(result.warnings[0]!.includes('元のファイル1'));
  assert.ok(result.warnings[1]!.includes('元のファイル3'));
});

test('PixivのCookieは公式の作品情報取得だけに使用し画像や他サイトには渡さない', async () => {
  const previous = process.env.PIXIV_PHPSESSID;
  process.env.PIXIV_PHPSESSID = 'test-pixiv-session';
  class AuthHttp extends SafeHttp {
    calls: { url: string; headers: Record<string, string> }[] = [];
    override async json<T>(url: string, headers: Record<string, string> = {}): Promise<T> {
      this.calls.push({ url, headers });
      return (
        url.includes('pixiv.net')
          ? { error: false, body: [{ urls: { original: 'https://i.pximg.net/original.png' } }] }
          : { tweet: { media: { all: [{ type: 'photo', url: 'https://pbs.twimg.com/a.jpg' }] } } }
      ) as T;
    }
  }
  try {
    const http = new AuthHttp();
    const service = new MediaService(http);
    const result = await service.resolve('https://www.pixiv.net/artworks/151106533', defaults);
    assert.equal(http.calls[0]!.url, 'https://www.pixiv.net/ajax/illust/151106533/pages?lang=ja');
    assert.deepEqual(http.calls[0]!.headers, { Cookie: 'PHPSESSID=test-pixiv-session' });
    assert.deepEqual(result.media[0]!.headers, { Referer: 'https://www.pixiv.net/artworks/151106533' });
    await service.resolve('https://x.com/test/status/123', defaults);
    assert.deepEqual(http.calls[1]!.headers, {});
    process.env.PIXIV_PHPSESSID = 'invalid\r\nCookie:value';
    await assert.rejects(service.resolve('https://www.pixiv.net/artworks/123', defaults), /ログイン設定が不正/);
    assert.equal(http.calls.length, 2);
    delete process.env.PIXIV_PHPSESSID;
    await service.resolve('https://www.pixiv.net/artworks/123', defaults);
    assert.deepEqual(http.calls[2]!.headers, {});
  } finally {
    if (previous === undefined) delete process.env.PIXIV_PHPSESSID;
    else process.env.PIXIV_PHPSESSID = previous;
  }
});

test('JSON取得は指定された認証ヘッダーをHTTP取得へ引き継ぐ', async () => {
  const http = new SafeHttp();
  const stub = mock.method(http, 'get', async (url: string, maxBytes: number, headers: Record<string, string>) => {
    assert.equal(url, 'https://www.pixiv.net/ajax/illust/123/pages');
    assert.equal(maxBytes, 2 * 1024 * 1024);
    assert.deepEqual(headers, { Cookie: 'PHPSESSID=test-session' });
    return { data: Buffer.from('{"error":false}'), contentType: 'application/json', url };
  });
  try {
    assert.deepEqual(await http.json('https://www.pixiv.net/ajax/illust/123/pages', { Cookie: 'PHPSESSID=test-session' }), { error: false });
  } finally {
    stub.mock.restore();
  }
});

test('Pixiv・Bluesky・Mastodonの公開画像をそれぞれの応答から抽出する', async () => {
  const image = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#2266cc' } })
    .png()
    .toBuffer();
  class ProviderHttp extends SafeHttp {
    nested = false;
    override async json<T>(url: string): Promise<T> {
      if (url.includes('/ajax/illust/')) return { error: false, body: [{ urls: { original: 'https://i.pximg.net/original.png' } }] } as T;
      if (url.includes('resolveHandle')) return { did: 'did:plc:example' } as T;
      if (url.includes('getPosts')) {
        const images = { images: [{ fullsize: 'https://cdn.bsky.app/image.png' }] };
        return { posts: [{ embed: this.nested ? { media: images } : images }] } as T;
      }
      return {
        visibility: 'public',
        media_attachments: [
          { type: 'image', url: null, remote_url: 'https://cdn.example.com/photo.png' },
          { type: 'video', url: 'https://cdn.example.com/video.mp4' },
        ],
      } as T;
    }
    override async get(url: string) {
      return url.endsWith('.mp4') ? { data: Buffer.from('0000ftypisom'), contentType: 'video/mp4', url } : { data: image, contentType: 'image/png', url };
    }
  }
  const http = new ProviderHttp();
  const service = new MediaService(http);
  const pixiv = await service.resolve('https://www.pixiv.net/en/artworks/123', defaults);
  assert.equal(pixiv.provider, 'pixiv');
  assert.equal(pixiv.media[0]!.headers?.Referer, 'https://www.pixiv.net/artworks/123');
  const bluesky = await service.resolve('https://bsky.app/profile/bsky.app/post/abc', defaults);
  assert.equal(bluesky.provider, 'bluesky');
  assert.equal(bluesky.media[0]!.url, 'https://cdn.bsky.app/image.png');
  http.nested = true;
  assert.equal((await service.resolve('https://bsky.app/profile/did:plc:example/post/abc', defaults)).media.length, 1);
  const mastodon = await service.resolve('https://mastodon.example/@someone/123', defaults);
  assert.equal(mastodon.provider, 'mastodon');
  assert.equal(mastodon.media.length, 2);
  assert.equal(mastodon.warnings.length, 0);
  const mastodonPost = await new MediaService(http).fromUrl('https://mastodon.example/@someone/123', defaults);
  assert.equal(mastodonPost.files.length, 2);
  assert.equal(mastodonPost.files[1]!.kind, 'video');
});

test('Xのi/statusやトラッキング付きURLを投稿者の正規URLに変換する', async () => {
  class XHttp extends SafeHttp {
    override async json<T>(_url: string): Promise<T> {
      return { tweet: { author: { screen_name: '1201_exe' }, media: { all: [{ type: 'photo', url: 'https://pbs.twimg.com/a.jpg' }] } } } as T;
    }
  }
  const service = new MediaService(new XHttp());
  const short = await service.resolve('https://x.com/i/status/2107439604907536632', defaults);
  assert.equal(short.source, 'https://x.com/1201_exe/status/2107439604907536632');
  const tracked = await service.resolve('https://x.com/1201_exe/status/2107439604907536632?s=61', defaults);
  assert.equal(tracked.source, 'https://x.com/1201_exe/status/2107439604907536632');
  const mobile = await service.resolve('https://mobile.twitter.com/i/web/status/2107439604907536632', defaults);
  assert.equal(mobile.source, 'https://x.com/1201_exe/status/2107439604907536632');
  const legacy = await service.resolve('https://twitter.com/i/status/2107439604907536632', defaults);
  assert.equal(legacy.provider, 'x');
});

test('Pixivの旧形式URLも作品ページの正規URLに変換する', async () => {
  class PixivHttp extends SafeHttp {
    override async json<T>(url: string): Promise<T> {
      assert.ok(url.includes('/ajax/illust/999/pages'));
      return { error: false, body: [{ urls: { original: 'https://i.pximg.net/999.png' } }] } as T;
    }
  }
  const result = await new MediaService(new PixivHttp()).resolve('https://www.pixiv.net/member_illust.php?mode=medium&illust_id=999', defaults);
  assert.equal(result.source, 'https://www.pixiv.net/artworks/999');
  assert.equal(result.media[0]!.kind, 'image');
});

test('TikTok・Instagram・Threadsの公開投稿から画像と動画を取得する', async () => {
  const image = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#2266cc' } })
    .png()
    .toBuffer();
  class AtmoHttp extends SafeHttp {
    override async json<T>(url: string): Promise<T> {
      if (url.includes('/2/tiktok/'))
        return {
          status: {
            url: 'https://www.tiktok.com/@user/video/123',
            media: {
              all: [
                { type: 'photo', url: 'https://p16-sign-va.tiktokcdn.com/photo.jpg' },
                { type: 'video', url: 'https://api.atmosphere.tools/proxy?url=https%3A%2F%2Fv16.tiktok.com%2Fa.mp4' },
              ],
            },
          },
        } as T;
      return {
        code: 200,
        status: { url: 'https://www.instagram.com/reel/abc/', media: { all: [{ type: 'image', url: 'https://scontent.cdninstagram.com/a.jpg' }] } },
      } as T;
    }
    override async get(url: string) {
      return url.includes('/proxy') ? { data: Buffer.from('0000ftypisom'), contentType: 'video/mp4', url } : { data: image, contentType: 'image/jpeg', url };
    }
  }
  const http = new AtmoHttp();
  const service = new MediaService(http);
  const tiktok = await service.resolve('https://www.tiktok.com/@user/video/123?is_from_webapp=1', defaults);
  assert.equal(tiktok.provider, 'tiktok');
  assert.equal(tiktok.source, 'https://www.tiktok.com/@user/video/123');
  assert.equal(tiktok.media.length, 2);
  const tiktokPost = await service.fromUrl('https://www.tiktok.com/@user/video/123', defaults);
  assert.equal(tiktokPost.files.length, 2);
  assert.equal(tiktokPost.files[1]!.kind, 'video');
  const instagram = await service.resolve('https://www.instagram.com/reel/abc/', defaults);
  assert.equal(instagram.provider, 'instagram');
  assert.equal(instagram.source, 'https://www.instagram.com/reel/abc/');
  const instagramPost = await service.fromUrl('https://www.instagram.com/reel/abc/', defaults);
  assert.equal(instagramPost.files.length, 1);
  assert.equal(instagramPost.files[0]!.kind, 'image');
  const threads = await service.resolve('https://www.threads.net/@user/post/abc123', defaults);
  assert.equal(threads.provider, 'threads');
  const short = await service.resolve('https://vm.tiktok.com/abc123/', defaults);
  assert.equal(short.provider, 'tiktok');
  const disabled = structuredClone(defaults);
  disabled.content.providers = ['pixiv'];
  await assert.rejects(service.resolve('https://www.tiktok.com/@user/video/123', disabled), /無効/);
});

test('直接添付は画像以外のファイルも元の名前のまま受け付ける', async () => {
  class Http extends SafeHttp {
    override async get(url: string) {
      return { data: Buffer.from('%PDF-1.4 test'), contentType: 'application/pdf', url };
    }
  }
  const files = await new MediaService(new Http()).attachments(['https://cdn.discordapp.com/ephemeral-attachments/1/2/document_(1).PDF'], defaults);
  assert.equal(files.length, 1);
  assert.equal(files[0]!.kind, 'file');
  assert.ok(files[0]!.name.endsWith('.PDF'));
  assert.deepEqual(files[0]!.data, Buffer.from('%PDF-1.4 test'));
});

test('Misskeyの公開投稿の画像を取得し、非公開は拒否する', async () => {
  class MisskeyHttp extends SafeHttp {
    constructor(private visibility = 'public') {
      super();
    }
    override async postJson<T>(url: string, body: unknown): Promise<T> {
      assert.equal(url, 'https://misskey.io/api/notes/show');
      assert.deepEqual(body, { noteId: 'note123' });
      return {
        visibility: this.visibility,
        files: [
          { type: 'image/png', url: 'https://misskey.io/files/a.png' },
          { type: 'video/webm', url: 'https://misskey.io/files/b.webm' },
        ],
      } as T;
    }
  }
  const service = new MediaService(new MisskeyHttp());
  const result = await service.resolve('https://misskey.io/notes/note123', defaults);
  assert.equal(result.provider, 'misskey');
  assert.equal(result.source, 'https://misskey.io/notes/note123');
  assert.equal(result.media.length, 2);
  assert.equal(result.warnings.length, 0);
  const image = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#2266cc' } })
    .png()
    .toBuffer();
  class DownloadHttp extends MisskeyHttp {
    override async get(url: string) {
      return url.endsWith('.webm')
        ? { data: Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0, 0, 0, 0, 0, 0, 0, 0]), contentType: 'video/webm', url }
        : { data: image, contentType: 'image/png', url };
    }
  }
  const posted = await new MediaService(new DownloadHttp()).fromUrl('https://misskey.io/notes/note123', defaults);
  assert.equal(posted.files.length, 2);
  assert.equal(posted.files[1]!.kind, 'video');
  assert.equal(posted.files[1]!.name, 'b.webm');
  await assert.rejects(new MediaService(new MisskeyHttp('followers')).resolve('https://misskey.io/notes/note123', defaults), /公開された投稿/);
});
