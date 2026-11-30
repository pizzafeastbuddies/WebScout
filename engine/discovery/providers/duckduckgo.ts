import { collapseWhitespace, findAll, getAttr, parseDocument, textContent } from '../../dom/parseHtml';
import type { SearchResult } from '../../types';
import { safeUrl } from '../../util/url';
import type { SearchProvider, SearchProviderId } from '../search';

/**
 * Fallback search: the DuckDuckGo HTML endpoint. Keyless, so it works when the
 * Wikipedia API is rate-limited (HTTP 429 after ~9 quick requests) or blocked.
 *
 * The endpoint returns a plain HTML results page; result links are redirect URLs
 * whose `uddg` parameter holds the real address. Any failure resolves to [].
 */

export const DUCKDUCKGO_ENDPOINT = 'https://html.duckduckgo.com/html/';

export interface DuckDuckGoSearchOptions {
  endpoint?: string;
  timeoutMs?: number;
  /** Injected for tests. Defaults to the global fetch. */
  fetchImpl?: typeof fetch;
}

export function parseResultsPage(html: string, limit: number): SearchResult[] {
  let doc;
  try {
    doc = parseDocument(html);
  } catch {
    return [];
  }
  const results: SearchResult[] = [];
  const seen = new Set<string>();

  for (const anchor of findAll(doc, 'a')) {
    const className = getAttr(anchor, 'class') ?? '';
    if (!className.includes('result__a')) {
      continue;
    }
    const url = unwrapRedirect(getAttr(anchor, 'href') ?? '');
    if (!url || seen.has(url)) {
      continue;
    }
    seen.add(url);
    const title = collapseWhitespace(textContent(anchor));
    if (!title) {
      continue;
    }
    results.push({ title, url, snippet: '' });
    if (results.length >= limit) {
      break;
    }
  }
  return results;
}

/** DuckDuckGo wraps results as //duckduckgo.com/l/?uddg=<urlencoded real URL>. */
function unwrapRedirect(href: string): string | null {
  const candidate = href.startsWith('//') ? `https:${href}` : href;
  const parsed = safeUrl(candidate);
  if (!parsed) {
    return null;
  }
  const wrapped = parsed.searchParams.get('uddg');
  const real = wrapped ? safeUrl(wrapped) : parsed;
  if (!real || (real.protocol !== 'http:' && real.protocol !== 'https:')) {
    return null;
  }
  if (real.hostname.endsWith('duckduckgo.com')) {
    return null; // internal link, not a result
  }
  return real.toString();
}

export class DuckDuckGoSearchProvider implements SearchProvider {
  readonly id: SearchProviderId = 'duckduckgo';

  private readonly endpoint: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: DuckDuckGoSearchOptions = {}) {
    this.endpoint = options.endpoint ?? DUCKDUCKGO_ENDPOINT;
    this.timeoutMs = options.timeoutMs ?? 8_000;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async search(query: string, limit: number): Promise<SearchResult[]> {
    const term = query.trim();
    if (!term) {
      return [];
    }
    const url = safeUrl(this.endpoint);
    if (!url) {
      return [];
    }
    url.searchParams.set('q', term);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetchImpl(url.toString(), {
        signal: controller.signal,
        credentials: 'omit',
        headers: { accept: 'text/html' },
      });
      if (!response.ok) {
        return [];
      }
      return parseResultsPage(await response.text(), Math.max(1, limit));
    } catch {
      return [];
    } finally {
      clearTimeout(timer);
    }
  }
}
