import { describe, expect, it } from 'vitest';
import { cleanSnippet } from '../src/docs';
import { dropComments, htmlToMarkdown } from '../src/github';

// Any public repository can be opened here, so its README must not be able to keep the server busy.
describe('a README written to be slow', () => {
  const N = 50_000;
  const bodies: Record<string, string> = {
    'image tags never closed': '<img '.repeat(N),
    'comments never closed': '<!--'.repeat(N),
    'a long run of spaces': `<b>x${' '.repeat(N)}x</b>`,
    'a cell end and spaces': `</td>${' '.repeat(N)}x`,
  };
  for (const [name, body] of Object.entries(bodies)) {
    it(`${name}: read in well under a second`, () => {
      const start = performance.now();
      htmlToMarkdown(body);
      expect(performance.now() - start).toBeLessThan(1000);
    });
  }

  it('drops comments, across lines, and keeps an unclosed one', () => {
    expect(dropComments('a<!-- x\ny -->b<!---->c<!-- open')).toBe('abc<!-- open');
  });

  it('still trims dots and spaces at both ends of a snippet', () => {
    expect(cleanSnippet('| <b>One</b> | two |')).toBe('One · two');
  });
});
