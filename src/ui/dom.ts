import { icon } from './icons.ts';
import type { IconName } from './icons.ts';

/** Makes an element. Text is always set as text, never as HTML, because some of it comes from strangers. */
type Child = Node | string | null | false;
type Props<K extends keyof HTMLElementTagNameMap> = Partial<Omit<HTMLElementTagNameMap[K], 'style' | 'dataset'>> & { class?: string; aria?: Record<string, string> };

export function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Props<K> = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const { class: name, aria, ...rest } = props;
  const element = Object.assign(document.createElement(tag), rest);
  if (name) element.className = name;
  for (const [key, value] of Object.entries(aria ?? {})) element.setAttribute(`aria-${key}`, value);
  element.append(...children.filter((c): c is Node | string => c !== null && c !== false));
  return element;
}
export function byId<T extends HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) throw new Error(`#${id} is missing`);
  return element as T;
}
/** Only touches the page when something changed, so selections and screen readers aren't disturbed. */
export function setText(element: HTMLElement, text: string): void { if (element.textContent !== text) element.textContent = text; }

type Look = 'main' | 'plain' | 'icon';
/** A button with an icon. The `icon` look shows only that, and says the label to screen readers. */
export function button(label: string, name: IconName, act: () => void, o: { look?: Look; about?: string } = {}): HTMLButtonElement {
  const { look = 'plain', about } = o;
  const b = h('button', { type: 'button', class: look === 'icon' ? 'icon-button' : `button button--small${look === 'main' ? ' button--main' : ''}` }, icon(name), look === 'icon' ? null : h('span', {}, label));
  if (look === 'icon') b.title = label;
  if (look === 'icon' || about) b.setAttribute('aria-label', about ? `${label}: ${about}` : label);
  b.addEventListener('click', act);
  return b;
}
/** A button that says for a moment that it worked. */
export function copyButton(label: string, value: () => string, look = 'button'): HTMLButtonElement {
  const show = (name: IconName, text: string) => {
    button.replaceChildren(icon(name), h('span', { class: look === 'icon-button' ? 'hidden' : '' }, text));
    if (look === 'icon-button') button.title = text;
  };
  const button = h('button', { type: 'button', class: look });
  show('copy', label);
  let back: ReturnType<typeof setTimeout>;
  button.addEventListener('click', () => {
    const say = (name: IconName, text: string) => { show(name, text); clearTimeout(back); back = setTimeout(() => show('copy', label), 1_800); };
    navigator.clipboard.writeText(value()).then(() => say('check', 'Copied'), () => say('warning', 'Couldn\'t copy'));
  });
  return button;
}
