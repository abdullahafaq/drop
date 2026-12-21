const SAVE = 'drop:theme';

/** Light, dark, or whatever the system says. public/theme.js applies the choice before the page paints. */
export function themeSwitch(): void {
  const buttons = [...document.querySelectorAll<HTMLButtonElement>('[data-theme-choice]')];
  const show = () => { for (const b of buttons) b.setAttribute('aria-pressed', String(b.dataset['themeChoice'] === (document.documentElement.dataset['theme'] ?? 'system'))); };
  for (const b of buttons) {
    b.addEventListener('click', () => {
      const choice = b.dataset['themeChoice'];
      const system = choice === 'system' || !choice;
      if (system) delete document.documentElement.dataset['theme']; else document.documentElement.dataset['theme'] = choice;
      try { if (system) localStorage.removeItem(SAVE); else localStorage.setItem(SAVE, choice); } catch { /* lasts until the page closes */ }
      show();
    });
  }
  show();
}
