import { expect, it } from 'vitest';
import { landingPage } from '../src/ui';

// A visitor can type as soon as the page opens. One input a page, or the page would jump.
it('puts the cursor in the repository box of the front page', () => {
  const html = typeof landingPage === 'string' ? landingPage : String(landingPage);
  expect(html.match(/<[^>]*\sautofocus[\s>]/g)).toHaveLength(1);
  expect(html).toContain('id="repo" autofocus ');
});
