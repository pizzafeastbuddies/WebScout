import { describe, expect, it } from 'vitest';
import type { LLMAdapter } from '../adapters/llm';
import { deriveAnswer, isValueOfType } from '../answer/answerType';
import type { SearchProvider, SearchProviderId } from '../discovery/search';
import type { Fetcher } from '../fetch/fetcher';
import { FixtureFetcher, page, type FixtureEntry } from '../fetch/fixtureFetcher';
import { subjectPhrase } from '../query/understand';
import { runRetrieval } from '../run/pipeline';
import type { FetchResult, SearchResult } from '../types';

const doc = (title: string, body: string) =>
  `<!doctype html><html><head><title>${title}</title></head><body><main><h1>${title}</h1>${body}</main></body></html>`;

describe('subjectPhrase', () => {
  it.each([
    ['In which city is the Colosseum located?', 'Colosseum'],
    ['In what year was the Great Fire of London?', 'Great Fire of London'],
    ['How tall is the CN Tower in metres?', 'CN Tower'],
    ['On what date did Apollo 11 land on the Moon?', 'Apollo 11'],
    ['Who painted the Mona Lisa?', 'Mona Lisa'],
    ['Who wrote the novel Nineteen Eighty-Four?', 'Nineteen Eighty-Four'],
    ['Who composed The Four Seasons?', 'The Four Seasons'],
    ["What is Canada's most populous city?", 'Canada'],
    ['Machu Picchu is in which country?', 'Machu Picchu'],
  ])('%s -> %s', (question, subject) => {
    expect(subjectPhrase(question)).toBe(subject);
  });

  it('is undefined when the question names nothing', () => {
    expect(subjectPhrase('How many bones are in the adult human body?')).toBeUndefined();
    expect(subjectPhrase('In 1990, how many people lived there?')).toBeUndefined();
  });
});

describe('number words', () => {
  it('reads a count written as a word only when a passage has no digits', () => {
    expect(deriveAnswer('Mars has two natural satellites.', 'number')).toBe('two');
    expect(deriveAnswer('It is one of the 206 bones.', 'number')).toBe('206');
    expect(isValueOfType('two', 'number')).toBe(true);
    expect(isValueOfType('two', 'date')).toBe(false);
  });

  it('answers a "how many" question whose count is spelled out', async () => {
    const url = 'https://fixtures.test/mars';
    const response = await runRetrieval(
      { question: 'How many moons does Mars have?', startUrl: url },
      { fetcher: new FixtureFetcher({ [url]: page(doc('Mars', '<p>Mars has two moons, Phobos and Deimos.</p>')) }) },
    );
    expect(response.answer).toBe('two');
  });
});

class RecordingSearch implements SearchProvider {
  readonly id: SearchProviderId = 'wikimedia';
  readonly queries: string[] = [];
  private readonly table: Record<string, SearchResult[]>;
  constructor(table: Record<string, SearchResult[]>) {
    this.table = table;
  }
  async search(query: string): Promise<SearchResult[]> {
    this.queries.push(query);
    return this.table[query] ?? [];
  }
}

describe('subject-first search', () => {
  const ROME = 'https://fixtures.test/wiki/Colosseum';
  const MALL = 'https://fixtures.test/wiki/Colosseum_Mall';
  const pages: Record<string, FixtureEntry> = {
    [ROME]: page(doc('Colosseum', '<p>The Colosseum is an amphitheatre in the centre of the city of Rome.</p>')),
    [MALL]: page(doc('Colosseum Mall', '<p>Colosseum Mall is a shopping centre located in the city of Bucharest.</p>')),
  };

  it("searches for the question's subject as well as its keywords, subject page first", async () => {
    const search = new RecordingSearch({
      Colosseum: [{ title: 'Colosseum', url: ROME, snippet: '' }],
      'city colosseum located': [{ title: 'Colosseum Mall', url: MALL, snippet: '' }],
    });
    const response = await runRetrieval(
      { question: 'In which city is the Colosseum located?' },
      { fetcher: new FixtureFetcher(pages), searchProviders: { wikimedia: search } },
    );
    expect(search.queries).toEqual(['Colosseum', 'city colosseum located']);
    expect(response.sources.map((source) => source.url)).toEqual([ROME, MALL]);
  });
});

/** Wraps fixtures, records how many reads overlap, and in which order they finish. */
class OverlapFetcher implements Fetcher {
  readonly id = 'overlap';
  active = 0;
  maxActive = 0;
  private readonly inner: FixtureFetcher;
  constructor(pages: Record<string, FixtureEntry>) {
    this.inner = new FixtureFetcher(pages);
  }
  async get(url: string): Promise<FetchResult> {
    this.active += 1;
    this.maxActive = Math.max(this.maxActive, this.active);
    await new Promise((done) => setTimeout(done, 5));
    this.active -= 1;
    return this.inner.get(url);
  }
}

describe('page reading', () => {
  it('reads the pages of one step at the same time and reports them in order', async () => {
    const urls = ['a', 'b', 'c'].map((name) => `https://fixtures.test/${name}`);
    const pages = Object.fromEntries(
      urls.map((url, index) => [url, page(doc(`Page ${index}`, '<p>The capital city of Chile is Santiago.</p>'))]),
    );
    const fetcher = new OverlapFetcher(pages);
    const search = new RecordingSearch({
      'capital city chile': urls.map((url) => ({ title: url, url, snippet: '' })),
    });
    const response = await runRetrieval(
      { question: 'What is the capital city of Chile?' },
      { fetcher, searchProviders: { wikimedia: search } },
    );
    expect(fetcher.maxActive).toBe(3);
    expect(response.sources.map((source) => source.url)).toEqual(urls);
  });
});

describe('time budget', () => {
  const START = 'https://fixtures.test/start';
  const MORE = 'https://fixtures.test/more';
  const pages: Record<string, FixtureEntry> = {
    [START]: page(doc('Chile', `<p>The capital city of Chile is Santiago.</p><p><a href="${MORE}">Read more</a></p>`)),
    [MORE]: page(doc('More', '<p>Santiago is the capital city of Chile.</p>')),
  };

  it('stops reading new pages near the deadline and keeps what it found', async () => {
    let clock = 0;
    let reads = 0;
    const inner = new FixtureFetcher(pages);
    const fetcher: Fetcher = {
      id: 'clocked',
      get: async (url) => {
        reads += 1;
        clock += 10_000; // every read "takes" ten seconds
        return inner.get(url);
      },
    };
    const response = await runRetrieval(
      { question: 'What is the capital city of Chile?', startUrl: START },
      { fetcher, budget: { now: () => clock, deadline: 11_500 } },
    );
    expect(reads).toBe(1);
    expect(response.answer).toContain('Santiago');
    expect(response.trace.some((event) => /time budget/.test(event.detail))).toBe(true);
  });

  it('does not let a model that never answers push the run past its budget', async () => {
    let clock = 0;
    const inner = new FixtureFetcher(pages);
    const fetcher: Fetcher = {
      id: 'clocked',
      get: async (url) => {
        clock += 7_400;
        return inner.get(url);
      },
    };
    const hanging: LLMAdapter = { id: 'hang', enabled: true, synthesize: () => new Promise(() => undefined) };
    const started = Date.now();
    const response = await runRetrieval(
      { question: 'What is the capital city of Chile?', startUrl: START, options: { maxDepth: 0 } },
      { fetcher, llm: hanging, budget: { now: () => clock, deadline: 8_000 } },
    );
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(response.abstained).toBe(true);
  });
});
