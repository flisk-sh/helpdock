import { describe, expect, it, vi } from 'vitest';
import { centerPage, landingPage } from '../src/ui';

// The help center's own script, as the browser runs it: the typewriter the question box uses.
const script = centerPage.slice(centerPage.indexOf('<script>') + 8, centerPage.lastIndexOf('</script>'));
const typewriterSrc = script.slice(script.indexOf('function typewriter'), script.indexOf('var base ='));

function load(reducedMotion: boolean) {
  const window = { matchMedia: () => ({ matches: reducedMotion }) };
  const document = { activeElement: null };
  return new Function('window', 'document', `${typewriterSrc}; return typewriter;`)(window, document) as (
    input: unknown,
    phrases: string[],
    prefix: string,
  ) => { set: (list: string[], fixed?: boolean) => void };
}

function input() {
  return { placeholder: '', value: '', addEventListener: () => {} };
}

describe('the question box placeholder', () => {
  it('names the page being read, and goes back to the examples on the home view', () => {
    vi.useFakeTimers();
    const box = input();
    const typer = load(false)(box, ['Quickstart guide', 'Running in CI'], 'Ask about ');
    vi.advanceTimersByTime(20_000);
    typer.set(['Leaving Flisk'], true);
    expect(box.placeholder).toBe('Ask about Leaving Flisk');
    vi.advanceTimersByTime(20_000); // a fixed phrase is not typed over
    expect(box.placeholder).toBe('Ask about Leaving Flisk');
    typer.set(['Quickstart guide', 'Running in CI']);
    vi.advanceTimersByTime(20_000);
    expect(box.placeholder).not.toContain('Leaving Flisk');
    vi.useRealTimers();
  });

  it('works with reduced motion too', () => {
    const box = input();
    const typer = load(true)(box, ['Quickstart guide'], 'Ask about ');
    expect(box.placeholder).toBe('Ask about Quickstart guide');
    typer.set(['Leaving Flisk'], true);
    expect(box.placeholder).toBe('Ask about Leaving Flisk');
  });

  it('is set from the page that opens, not only from the start pages', () => {
    const openPage = script.slice(script.indexOf('function openPage'), script.indexOf('// A Copy button'));
    expect(openPage).toContain('askAbout(known.title)');
    expect(openPage).toContain('askAbout(p.title)');
    expect(openPage).toContain('pageTitle(p.title)');
  });

  it('reloads the page list with real titles while an index someone else started is still filling', () => {
    const boot = script.slice(script.indexOf('function boot'), script.indexOf('function dirOfSource'));
    expect(boot).toContain("(!s.indexed || s.indexing)");
    const refresh = script.slice(script.indexOf('function followRefresh'), script.indexOf('function loadAbout'));
    expect(refresh).toContain('followIndexing');
  });
});

describe('the header brand', () => {
  it('shows the canonical Helpdock logo (/icon.svg) on the landing page and the help center, not a letter tile', () => {
    for (const page of [landingPage, centerPage]) {
      expect(page).toContain('<a class="brand" href="/"><img src="/icon.svg" alt="" width="26" height="26">');
      expect(page).not.toContain('class="mark"');
      expect(page).not.toContain('.mark {');
    }
  });
});

describe('visit counting', () => {
  it('puts the Flisk Analytics script on the landing page and the help center, once each, before the bar', () => {
    const tag = '<script defer data-domain="helpdock.flisk.si" src="https://flisk.sh/a.js"></script>';
    for (const page of [landingPage, centerPage]) {
      expect(page.split(tag)).toHaveLength(2);
      expect(page.indexOf(tag)).toBeLessThan(page.indexOf('https://flisk.si/assets/bar.js'));
    }
  });
});

describe('the shared Flisk header', () => {
  it('turns on product mode for Helpdock with its own accent on both pages', () => {
    for (const page of [landingPage, centerPage]) {
      expect(page).toContain('data-product="Helpdock" data-icon="helpdock" data-accent="#0d7a62"');
      expect(page).not.toContain('data-siblings');
    }
  });
});

describe('the landing page links', () => {
  it('points at flisk-cli, not the disabled flisk repository', () => {
    expect(landingPage).toContain('href="https://github.com/flisk-sh/flisk-cli"');
    expect(landingPage).not.toMatch(/github\.com\/flisk-sh\/flisk(?![-\w])/);
  });
});
