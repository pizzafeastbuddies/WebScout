import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { SourceReport } from '../../engine/types';
import { MAX_UNREAD_SHOWN, SourcesPanel } from './SourcesPanel';

/**
 * The sources list, rendered to HTML. The engine reports every link it found but did not
 * read, and a long article has thousands. The panel must stay a page a person can read.
 */

function fetched(url: string): SourceReport {
  return { url, status: 'fetched', via: 'search', title: `Page ${url}`, candidatesFound: 12 };
}

function notRead(index: number): SourceReport {
  return { url: `https://example.org/link-${index}`, status: 'skipped', via: 'link', error: 'budget_exhausted' };
}

function render(sources: SourceReport[]): string {
  return renderToStaticMarkup(<SourcesPanel sources={sources} linkable />);
}

const rows = (html: string): number => (html.match(/<li /g) ?? []).length;

describe('SourcesPanel', () => {
  it('lists the pages that were tried, and counts them', () => {
    const html = render([fetched('https://example.org/a'), fetched('https://example.org/b')]);
    expect(html).toContain('2 attempted');
    expect(html).not.toContain('not read');
    expect(rows(html)).toBe(2);
  });

  it('counts failures', () => {
    const failed: SourceReport = { url: 'https://example.org/x', status: 'failed', via: 'search', error: 'timeout' };
    expect(render([fetched('https://example.org/a'), failed])).toContain('2 attempted · 1 failed');
  });

  it('keeps thousands of unread links to a short page, and says how many there are', () => {
    const sources = [fetched('https://example.org/a'), ...Array.from({ length: 2_388 }, (_, index) => notRead(index))];
    const html = render(sources);

    expect(html).toContain('1 attempted · 2388 more found, not read');
    expect(html).toContain('2388 links found but not read');
    expect(html).toContain(`and ${2_388 - MAX_UNREAD_SHOWN} more not shown`);
    // One page that was read, and a capped list of the rest.
    expect(rows(html)).toBe(1 + MAX_UNREAD_SHOWN);
    expect(html.length).toBeLessThan(60_000);
  });

  it('shows the unread links in a closed section', () => {
    const html = render([fetched('https://example.org/a'), notRead(1), notRead(2)]);
    expect(html).toContain('<details');
    expect(html).not.toContain('<details open');
    expect(html).toContain('2 links found but not read');
    expect(html).not.toContain('more not shown');
  });

  it('says "1 link" for one unread link', () => {
    expect(render([fetched('https://example.org/a'), notRead(1)])).toContain('1 link found but not read');
  });

  it('says so when nothing was attempted', () => {
    expect(render([])).toContain('No source was attempted');
  });

  it('shows a run that read nothing and only found links', () => {
    const html = render([notRead(1), notRead(2)]);
    expect(html).toContain('0 attempted · 2 more found, not read');
    expect(html).toContain('2 links found but not read');
  });
});
