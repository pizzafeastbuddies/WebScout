import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { EngineStatus } from '../lib/engineClient';
import { QueryPanel, type QueryPanelValues } from './QueryPanel';

/**
 * The source picker, rendered to HTML. There is no browser here, so this checks what the
 * person would read and which choice is marked, not clicks.
 */

const VALUES: QueryPanelValues = { question: '', startUrl: '', mode: 'demo', maxPages: 5, maxDepth: 1, allowSearch: true };

function render(engine: EngineStatus, mode: QueryPanelValues['mode'] = 'demo'): string {
  return renderToStaticMarkup(
    <QueryPanel
      values={{ ...VALUES, mode }}
      onChange={() => undefined}
      onSubmit={() => undefined}
      running={false}
      examples={[]}
      onUseExample={() => undefined}
      engine={engine}
    />,
  );
}

/** The radio input for one source, as the HTML it was rendered to. */
function radio(html: string, value: string): string {
  const match = html.match(new RegExp(`<input[^>]*value="${value}"[^>]*>`));
  expect(match, `radio ${value}`).not.toBeNull();
  return match![0];
}

describe('QueryPanel source picker', () => {
  it('offers the three sources', () => {
    const html = render({ state: 'offline' });
    expect(html).toContain('Saved page snapshots');
    expect(html).toContain('The live web');
    expect(html).toContain('The local engine');
    for (const value of ['demo', 'live', 'engine']) {
      expect(radio(html, value)).toContain('type="radio"');
    }
  });

  it('marks only the chosen source', () => {
    for (const mode of ['demo', 'live', 'engine'] as const) {
      const html = render({ state: 'offline' }, mode);
      for (const value of ['demo', 'live', 'engine']) {
        expect(radio(html, value).includes('checked'), `${mode} / ${value}`).toBe(value === mode);
      }
    }
  });

  it('says what the engine is doing in each state', () => {
    expect(render({ state: 'checking' })).toContain('Looking for the engine');
    expect(render({ state: 'connected', model: 'MiniCPM5-2B' })).toContain('Connected · model MiniCPM5-2B');
    expect(render({ state: 'connected', model: null })).toContain('Connected · no model');
    expect(render({ state: 'offline' })).toContain('npm run web');
  });

  it('keeps every source selectable, so a person who picks the engine sees why it is not there', () => {
    expect(radio(render({ state: 'offline' }), 'engine')).not.toContain('disabled');
  });
});
