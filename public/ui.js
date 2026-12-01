const svgNS = 'http://www.w3.org/2000/svg';

const paths = {
  wallet: ['M19 8V5a1 1 0 0 0-1.3-1L5 7a2 2 0 0 0-1 1.8V18a2 2 0 0 0 2 2h13a2 2 0 0 0 2-2v-8a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2', 'M21 12h-5a2 2 0 0 0 0 4h5', 'M16 14h.01'],
  chart: ['M4 19V5m0 14h16', 'm8 14 4-5 3 2 4-5', 'M16 6h3v3'],
  users: ['M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2m20 0v-2a4 4 0 0 0-3-3.9', 'M13 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0Zm4-4a4 4 0 0 1 0 8'],
  calendar: ['M8 3v4m8-4v4M3 10h18', 'M5 5h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2Z', 'M8 15h.01m4 0h.01m4 0h.01'],
  arrow: ['M4 12h15m-6-6 6 6-6 6'],
  diagonal: ['M6 18 18 6M8 6h10v10'],
  up: ['M12 19V5m-6 6 6-6 6 6'],
  mic: ['M12 15a3 3 0 0 0 3-3V6a3 3 0 0 0-6 0v6a3 3 0 0 0 3 3Z', 'M5 11v1a7 7 0 0 0 14 0v-1m-7 8v3'],
  stop: ['M8 7h8a1 1 0 0 1 1 1v8a1 1 0 0 1-1 1H8a1 1 0 0 1-1-1V8a1 1 0 0 1 1-1Z'],
  restart: ['M3.5 10a8.6 8.6 0 1 1 2.2 7.5', 'M3.5 4.5V10H9'],
  chevron: ['m6 9 6 6 6-6'],
  chat: ['M20 11.5a7.5 7.5 0 0 1-7.5 7.5H8l-4 2v-5a7.5 7.5 0 0 1 6.5-11h2a7.5 7.5 0 0 1 7.5 6.5Z', 'M8 12h8'],
  home: ['m3 10 9-7 9 7v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z', 'M9 21v-7h6v7'],
  sliders: ['M4 7h5m5 0h6M4 17h10m5 0h1', 'M9 4.5v5m5 5v5'],
  pin: ['m16 4 4 4-3 2-2 4 .5 2-1.5 1.5L6.5 10 8 8.5 10 9l4-2 2-3Zm-6 10-6 6'],
  check: ['m5 12 4 4L19 6'],
  search: ['m20 20-4-4', 'M17 10.5a6.5 6.5 0 1 1-13 0 6.5 6.5 0 0 1 13 0Z'],
  receipt: ['M6 3h12v18l-3-2-3 2-3-2-3 2V3Z', 'M9 8h6m-6 4h4'],
  clock: ['M12 7v5l3 2', 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z'],
  trace: ['M6 5v14m4-13h8m-8 6h8m-8 6h8', 'M6 5h.01m0 7h.01m0 7h.01'],
  layout: ['M4 5h16v14H4z', 'M9 5v14m0-7h11'],
};

export function vector(tag, attributes = {}) {
  const node = document.createElementNS(svgNS, tag);
  for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
  return node;
}

export function icon(name, size = 18) {
  const svg = vector('svg', {
    viewBox: '0 0 24 24', width: size, height: size, fill: 'none', stroke: 'currentColor',
    'stroke-width': '1.65', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true',
  });
  for (const d of paths[name] ?? paths.arrow) svg.append(vector('path', { d }));
  return svg;
}

export function el(tag, className = '', ...children) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  for (const child of children.flat()) if (child !== null && child !== undefined) node.append(child);
  return node;
}

export function button(text, { className = '', glyph, action, focus, title } = {}) {
  const node = el('button', className, glyph && icon(glyph, 16), text && el('span', '', text));
  node.type = 'button';
  if (action) node.addEventListener('click', action);
  if (focus) node.dataset.focus = focus;
  if (title) node.title = title;
  return node;
}

const formatters = new Map();
const dateLong = new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'long', timeZone: 'UTC' });
const dateShort = new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'short', timeZone: 'UTC' });
const dateDay = new Intl.DateTimeFormat('ru-RU', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
export function money(value, currency = 'BYN') {
  if (!formatters.has(currency)) formatters.set(currency, new Intl.NumberFormat('ru-RU', {
    style: 'currency', currency, currencyDisplay: 'code', maximumFractionDigits: 2, minimumFractionDigits: 0,
  }));
  return formatters.get(currency).format(value / 100);
}
export const signed = value => `${value > 0 ? '+' : value < 0 ? '−' : ''}${money(Math.abs(value))}`;
export const date = (iso, compact = false) => (compact ? dateShort : dateLong).format(new Date(`${iso}T00:00:00Z`));
export const day = iso => dateDay.format(new Date(`${iso}T00:00:00Z`));
export const range = (from, through) => from && from !== through ? `${date(from)} — ${date(through)}` : date(through);
