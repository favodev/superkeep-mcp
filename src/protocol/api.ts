// Low-level calls to Keep: notes/v1/changes and the media redirect.
// Knows nothing about MCP, caches or users; see sync.ts for the engine.
import { KeepHttpError, Transport, ensureOk } from './http.ts';
import { newSessionId } from './ids.ts';
import type { ChangesResponse, RawLabel, RawNode } from './raw.ts';
import { keepTime } from './time.ts';

export const CHANGES_URL = 'https://www.googleapis.com/notes/v1/changes';
export const MEDIA_URL = 'https://keep.google.com/media/v2/';

/** standard: 1568 px on the longest side, what models see best; small: 800 px; original: as uploaded. */
export type MediaSize = 'standard' | 'small' | 'original';
const MEDIA_PX = { standard: 1568, small: 800 } as const;

/**
 * Google's image server (lh3.googleusercontent.com) resizes and re-encodes on
 * request, through a suffix on the signed link: `=s1568` caps the longest side
 * (it never enlarges), `-rj` turns it into a JPEG. A 2400x1600 photo of 5.2 MB
 * comes back as a 143 KB JPEG of 1568x1045. Photos become JPEG; drawings stay
 * PNG (line art). Any other link is returned unchanged.
 */
export function sizedMediaLink(link: string, type: string, size: MediaSize): string {
  if (size === 'original' || (type !== 'image' && type !== 'drawing')) return link;
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    return link;
  }
  if (url.protocol !== 'https:' || !url.hostname.endsWith('.googleusercontent.com')) return link;
  url.pathname = `${url.pathname.replace(/=[A-Za-z0-9-]*$/, '')}=s${MEDIA_PX[size]}${type === 'image' ? '-rj' : ''}`;
  return url.toString();
}

/** Capabilities the core client declares. CL (rich text op log) is left out on purpose. */
export const CORE_CAPABILITIES = ['NC', 'PI', 'LB', 'AN', 'SH', 'DR', 'TR', 'IN', 'SNB', 'MI', 'CO'] as const;

export interface TokenSource {
  accessToken(): Promise<string>;
  invalidate(): void;
}

export interface ChangesRequest {
  targetVersion?: string | undefined;
  nodes?: RawNode[];
  /** The complete label list, sent only when labels change. */
  labels?: RawLabel[] | undefined;
}

export class KeepApiError extends Error {
  readonly status: number;
  readonly detail: unknown;
  constructor(message: string, status: number, detail?: unknown) {
    super(message);
    this.name = 'KeepApiError';
    this.status = status;
    this.detail = detail;
  }
}

export class KeepApi {
  readonly #transport: Transport;
  readonly #tokens: TokenSource;
  readonly #session: string;
  readonly capabilities: readonly string[];

  constructor(transport: Transport, tokens: TokenSource, opts: { capabilities?: readonly string[] } = {}) {
    this.#transport = transport;
    this.#tokens = tokens;
    this.#session = newSessionId();
    this.capabilities = opts.capabilities ?? CORE_CAPABILITIES;
  }

  buildRequest(req: ChangesRequest): Record<string, unknown> {
    const body: Record<string, unknown> = {
      nodes: req.nodes ?? [],
      clientTimestamp: keepTime(),
      requestHeader: {
        clientSessionId: this.#session,
        clientPlatform: 'ANDROID',
        clientVersion: { major: '9', minor: '9', build: '9', revision: '9' },
        capabilities: this.capabilities.map((type) => ({ type })),
      },
    };
    if (req.targetVersion) body.targetVersion = req.targetVersion;
    if (req.labels) body.userInfo = { labels: req.labels };
    return body;
  }

  /** One authorized request; retries once with a fresh token on 401. */
  async #authorized(url: string, init: RequestInit): Promise<Response> {
    for (let attempt = 0; ; attempt++) {
      const token = await this.#tokens.accessToken();
      const headers = new Headers(init.headers);
      headers.set('Authorization', `OAuth ${token}`);
      const res = await this.#transport.request(url, { ...init, headers });
      if (res.status !== 401 || attempt > 0) return res;
      await res.body?.cancel().catch(() => {});
      this.#tokens.invalidate();
    }
  }

  /** POST notes/v1/changes. Throws KeepApiError on an error body, KeepHttpError on HTTP failure. */
  async changes(req: ChangesRequest = {}): Promise<ChangesResponse> {
    const res = await this.#authorized(CHANGES_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(this.buildRequest(req)),
    });
    await ensureOk(res, 'Keep sync');
    const json = (await res.json()) as ChangesResponse;
    if (json.error) throw new KeepApiError(`Keep returned an error: ${json.error.message ?? json.error.status ?? 'unknown'}`, json.error.code ?? res.status, json.error);
    return json;
  }

  /**
   * Signed download link for an attachment: media/v2 answers 302 and the
   * Location needs no token. Drawings need their drawingId.
   */
  async mediaLink(noteServerId: string, blobServerId: string, drawingId?: string): Promise<string> {
    let url = `${MEDIA_URL}${encodeURIComponent(noteServerId)}/${encodeURIComponent(blobServerId)}`;
    if (drawingId) url += `/${encodeURIComponent(drawingId)}`;
    const res = await this.#authorized(url, { method: 'GET', redirect: 'manual' });
    const location = res.headers.get('location');
    await res.body?.cancel().catch(() => {});
    if (!location) throw new KeepHttpError(`Attachment link not available (HTTP ${res.status})`, res.status);
    return location;
  }

  /** Download bytes from a signed media link (no token: the link is the credential). */
  async download(link: string, maxBytes = 25 * 1024 * 1024): Promise<{ bytes: Buffer; contentType: string }> {
    const res = await ensureOk(await this.#transport.request(link, { method: 'GET' }), 'Attachment download');
    const length = Number(res.headers.get('content-length'));
    if (Number.isFinite(length) && length > maxBytes) {
      await res.body?.cancel().catch(() => {});
      throw new KeepHttpError(`Attachment too large (${length} bytes)`, 413);
    }
    const bytes = Buffer.from(await res.arrayBuffer());
    if (bytes.length > maxBytes) throw new KeepHttpError(`Attachment too large (${bytes.length} bytes)`, 413);
    return { bytes, contentType: res.headers.get('content-type') ?? 'application/octet-stream' };
  }
}
