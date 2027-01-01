// Every icon on the page, from Lucide (https://lucide.dev, ISC license).
import {
  ArrowDown, ArrowUp, Check, ChevronDown, Clock, CodeXml, Copy, createElement, Download, ExternalLink, File, FileArchive, FileCode, FileText, Files, Film, Folder,
  Image, Laptop, Link, Lock, LockOpen, Monitor, MonitorSmartphone, Moon, Music, Pause, Play, RotateCw, Route, ScanQrCode, Share2, ShieldCheck, Smartphone, Sun, TriangleAlert, Type, Unplug, Upload, UserX, Users, WifiOff, X,
} from 'lucide';

const ICONS = {
  up: ArrowUp, down: ArrowDown, check: Check, chevron: ChevronDown, clock: Clock, code: CodeXml, copy: Copy, download: Download, file: File, archive: FileArchive,
  source: FileCode, document: FileText, files: Files, film: Film, folder: Folder, image: Image, laptop: Laptop, link: Link, lock: Lock, monitor: Monitor, other: MonitorSmartphone,
  route: Route, scan: ScanQrCode, moon: Moon, music: Music, again: RotateCw, share: Share2, shield: ShieldCheck, phone: Smartphone, sun: Sun, warning: TriangleAlert, text: Type, unplug: Unplug, upload: Upload, offline: WifiOff, close: X, open: ExternalLink, pause: Pause, resume: Play, people: Users, unlocked: LockOpen, remove: UserX,
};
export type IconName = keyof typeof ICONS;

export function icon(name: IconName): SVGElement {
  const svg = createElement(ICONS[name]);
  svg.setAttribute('class', 'icon');
  svg.setAttribute('aria-hidden', 'true');
  return svg;
}
/** Puts icons where the page asks for them with <i data-icon="…">. */
export function fillIcons(): void {
  for (const place of document.querySelectorAll<HTMLElement>('i[data-icon]')) place.replaceWith(icon(place.dataset['icon'] as IconName));
}

const KINDS: [IconName, string][] = [
  ['image', 'jpg jpeg png gif webp heic avif svg bmp tiff raw psd'], ['film', 'mp4 mov webm mkv avi m4v'], ['music', 'mp3 m4a wav flac ogg aac'],
  ['archive', 'zip rar 7z gz tar dmg iso'], ['document', 'pdf doc docx txt md rtf pages odt xls xlsx csv numbers ppt pptx key epub'],
  ['source', 'js ts tsx jsx html css json py rs go java c cpp h sh yml yaml xml swift kt php rb sql'],
];
/** The icon and colour group for a file name. */
export function kindOf(name: string): IconName {
  const ending = name.slice(name.lastIndexOf('.') + 1).toLowerCase();
  return KINDS.find(([, endings]) => endings.split(' ').includes(ending))?.[0] ?? 'file';
}
