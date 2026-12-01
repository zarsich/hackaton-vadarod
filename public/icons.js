const paths={
 mic:'M12 15a3 3 0 0 0 3-3V6a3 3 0 0 0-6 0v6a3 3 0 0 0 3 3ZM5 11v1a7 7 0 0 0 14 0v-1m-7 8v3',
 stop:'M8 7h8a1 1 0 0 1 1 1v8a1 1 0 0 1-1 1H8a1 1 0 0 1-1-1V8a1 1 0 0 1 1-1Z',
 sparkle:'M12 2.8c1.2 5.7 2.6 7.1 8.3 8.3-5.7 1.2-7.1 2.6-8.3 8.3-1.2-5.7-2.6-7.1-8.3-8.3 5.7-1.2 7.1-2.6 8.3-8.3Z M20 2v4m-2-2h4',
 plus:'M12 5v14M5 12h14',grid:'M3.5 4h7v7h-7zM14 4h6.5v7H14zM3.5 14h7v6.5h-7zM14 14h6.5v6.5H14z',
 plug:'M8 3v5m8-5v5M6 8h12v3a6 6 0 0 1-12 0zM12 17v4',
 chat:'M20 14a3 3 0 0 1-3 3H9l-5 4v-5a3 3 0 0 1-1-2V7a3 3 0 0 1 3-3h11a3 3 0 0 1 3 3z',
 panel:'M3 5h18v14H3zM9 5v14',down:'m7 10 5 5 5-5',right:'m9 6 6 6-6 6',
 bank:'m3 9 9-6 9 6H3zm2 10h14M3 21h18M6 11v5m6-5v5m6-5v5',
 menu:'M3 6h18M3 12h18M3 18h18',x:'m6 6 12 12M18 6 6 18',repeat:'M3 10a8 8 0 0 1 14-4l3 3M20 4v5h-5M21 14a8 8 0 0 1-14 4l-3-3m0 5v-5h5',
 trend:'M3 19V5m0 14h18M6 15l4-5 4 2 6-8',users:'M15 20v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2m11-8a4 4 0 1 0 0-8m3 10a4 4 0 0 1 3 4v2 M12.5 8a3.5 3.5 0 1 1-7 0 3.5 3.5 0 0 1 7 0Z',
 clock:'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0ZM12 7v5l3 2',
 wallet:'M20 9V6H5a2 2 0 0 0 0 4h16v9H5a2 2 0 0 1-2-2V8m18 4h-5v4h5',
 layers:'m12 3 9 5-9 5-9-5zm-9 9 9 5 9-5M3 16l9 5 9-5',activity:'M2 12h5l3-7 4 14 3-7h5',
 send:'m4 10 16-6-6 16-2.5-7.5L4 10Zm7.5 2.5L20 4',list:'M8 6h13M8 12h13M8 18h13M3 6h.1M3 12h.1M3 18h.1',
 check:'m4 12 5 5L20 6',search:'M15.5 15.5 21 21M18 10a8 8 0 1 1-16 0 8 8 0 0 1 16 0Z',
 info:'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0ZM12 11v5m0-9v.1',shield:'m12 2 8 3v6c0 5-4 8-8 10-4-2-8-5-8-10V5z M8 11l3 3 5-6',
  doc:'M5 3h10l4 4v14H5zM14 3v5h5M8 12h8m-8 4h6',attach:'M8 13.5l6.5-6.5a2.1 2.1 0 0 1 3 3l-8 8a3.8 3.8 0 0 1-5.4-5.4l9-9a5.3 5.3 0 0 1 7.5 7.5l-8.5 8.5',building:'M4 20h16M6 20V4h10v16m0-12h3v12M9 8h1m2 0h1m-4 4h1m2 0h1',
 edit:'m4 16 12-12 4 4L8 20H4z',trash:'M4 6h16M9 6V3h6v3m-9 0 1 14h10l1-14',
 options:'M4 7h8m4 0h4M4 17h3m4 0h9M12 4v6M7 14v6',code:'m8 7-5 5 5 5m8-10 5 5-5 5',link:'m10 14 4-4m-5-1 3-3a4 4 0 0 1 6 6l-3 3m0 0-3 3a4 4 0 0 1-6-6l3-3',calendar:'M4 6h16v14H4zM8 3v6m8-6v6M4 11h16',book:'M4 4h12a3 3 0 0 1 3 3v13H7a3 3 0 0 1-3-3zM4 17a3 3 0 0 1 3-3h12'
};
export const icon=(name,size=20)=>'<svg width="'+size+'" height="'+size+'" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="'+(paths[name]||paths.grid)+'"/></svg>';
