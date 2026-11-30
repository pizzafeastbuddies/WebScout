import { afterEach, describe, expect, it, vi } from 'vitest';
import { DuckDuckGoSearchProvider, parseResultsPage } from '../discovery/providers/duckduckgo';
import { runRetrieval } from '../run/pipeline';
import { FixtureFetcher, page } from '../fetch/fixtureFetcher';
import type { SearchProvider } from '../discovery/search';

const RESULTS_HTML = `<!doctype html><html><body>
<div class="result">
  <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fen.wikipedia.org%2Fwiki%2FSantiago&amp;rut=abc">Santiago - Wikipedia</a>
</div>
<div class="result">
  <a class="result__a" href="https://example.org/direct">A direct link</a>
</div>
<div class="result">
  <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fen.wikipedia.org%2Fwiki%2FSantiago">Duplicate wrapped link</a>
</div>
<a class="nav-link" href="//duckduckgo.com/html/?q=more">Next page (not a result)</a>
</body></html>`;

describe('parseResultsPage', () => {
  it('unwraps redirect links, keeps direct ones and drops duplicates and internal links', () => {
    const results = parseResultsPage(RESULTS_HTML, 10);
    expect(results.map((r) => r.url)).toEqual(['https://en.wikipedia.org/wiki/Santiago', 'https://example.org/direct']);
    expect(results[0].title).toBe('Santiago - Wikipedia');
  });

  it('respects the limit and survives garbage', () => {
    expect(parseResultsPage(RESULTS_HTML, 1)).toHaveLength(1);
    expect(parseResultsPage('not html at all <<<', 5)).toEqual([]);
    expect(parseResultsPage('', 5)).toEqual([]);
  });
});

describe('DuckDuckGoSearchProvider', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('returns parsed results and never throws on failure', async () => {
    const ok = (async () => new Response(RESULTS_HTML, { status: 200 })) as typeof fetch;
    expect((await new DuckDuckGoSearchProvider({ fetchImpl: ok }).search('santiago chile', 5)).length).toBe(2);

    const down = (async () => {
      throw new Error('ECONNREFUSED');
    }) as typeof fetch;
    expect(await new DuckDuckGoSearchProvider({ fetchImpl: down }).search('x', 5)).toEqual([]);

    const blocked = (async () => new Response('', { status: 403 })) as typeof fetch;
    expect(await new DuckDuckGoSearchProvider({ fetchImpl: blocked }).search('x', 5)).toEqual([]);
  });
});

describe('pipeline search fallback', () => {
  const ANSWER_URL = 'https://en.wikipedia.org/wiki/Santiago';
  const ANSWER_PAGE = `<!doctype html><html><head><title>Santiago</title></head><body><main>
    <h1>Santiago</h1><p>Santiago is the capital and largest city of Chile.</p>
  </main></body></html>`;

  const emptyProvider: SearchProvider = { id: 'wikimedia', search: async () => [] };

  it('tries duckduckgo when the primary provider finds nothing', async () => {
    const spare = new DuckDuckGoSearchProvider({
      fetchImpl: (async () => new Response(RESULTS_HTML, { status: 200 })) as typeof fetch,
    });
    const response = await runRetrieval(
      { question: 'What is the capital of Chile?' },
      {
        fetcher: new FixtureFetcher({ [ANSWER_URL]: page(ANSWER_PAGE) }),
        searchProviders: { wikimedia: emptyProvider, duckduckgo: spare },
      },
    );
    expect(response.sources.some((s) => s.status === 'fetched')).toBe(true);
  });

  it('does not call the spare when the primary succeeds', async () => {
    let spareCalls = 0;
    const spare: SearchProvider = {
      id: 'duckduckgo',
      search: async () => {
        spareCalls += 1;
        return [];
      },
    };
    const primary: SearchProvider = {
      id: 'wikimedia',
      search: async () => [{ title: 'Santiago', url: ANSWER_URL, snippet: '' }],
    };
    await runRetrieval(
      { question: 'What is the capital of Chile?' },
      {
        fetcher: new FixtureFetcher({ [ANSWER_URL]: page(ANSWER_PAGE) }),
        searchProviders: { wikimedia: primary, duckduckgo: spare },
      },
    );
    expect(spareCalls).toBe(0);
  });
});
