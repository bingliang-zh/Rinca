import faviconUrl from './assets/favicon-app.svg';

const icon = document.querySelector<HTMLLinkElement>('link[rel="icon"]')
  ?? document.head.appendChild(document.createElement('link'));

icon.rel = 'icon';
icon.type = 'image/svg+xml';
icon.sizes = 'any';
icon.href = faviconUrl;
