// Renders brand/og.svg, the share picture, into src/assets.generated.ts. Run it after changing that file:
//   bun run icons
// The icons are not made here: flisk-sh/flisk-emoji delivers them finished, as src/icons.generated.ts.
// The picture is embedded in the code because Flisk's image (and any `tsc` build) ships src/ alone. resvg draws the
// text with the fonts installed on this machine; the output is committed, so the app never renders anything.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Resvg } from '@resvg/resvg-js';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('..', import.meta.url));
const og = new Resvg(readFileSync(join(here, 'brand/og.svg'), 'utf8'), {
  fitTo: { mode: 'width', value: 1200 },
  font: { loadSystemFonts: true, defaultFontFamily: 'Helvetica' },
})
  .render()
  .asPng();
writeFileSync(
  join(here, 'src/assets.generated.ts'),
  `import { ICONS } from './icons.generated';\n\n// The icons are delivered from flisk-sh/flisk-emoji. The share picture is written by \`bun run icons\` from brand/og.svg. Do not edit.\nexport const ASSETS: Record<string, { type: string; base64: string }> = {\n  ...ICONS,\n  'og.png': {\n    type: 'image/png',\n    base64:\n      '${Buffer.from(og).toString('base64')}',\n  },\n};\n`,
);
console.log('Wrote og.png into src/assets.generated.ts');
