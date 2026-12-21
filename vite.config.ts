import { readFile } from 'node:fs/promises';
import { defineConfig } from 'vitest/config';

/** Puts parts/<name>.html where a page says <!-- part: <name> -->, so both pages share one copy. */
const parts = {
  name: 'parts',
  transformIndexHtml: {
    order: 'pre' as const,
    async handler(html: string) {
      const found = await Promise.all([...html.matchAll(/<!-- part: (\w+) -->/g)].map(async ([mark, name]) => [mark, (await readFile(`parts/${name}.html`, 'utf8')).trimEnd()] as const));
      return found.reduce((page, [mark, part]) => page.replace(mark, () => part), html);
    },
  },
};

export default defineConfig({
  plugins: [parts],
  build: { target: 'es2022', modulePreload: { polyfill: false }, assetsInlineLimit: 0, rollupOptions: { input: ['index.html', 'group.html'] } },
  worker: { format: 'es' },
  test: { include: ['test/**/*.test.ts'] },
});
