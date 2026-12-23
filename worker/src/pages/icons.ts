const GLYPHS = {
  share: '<path d="M16 24.5v-8.5M12.3 19.2 16 15.5l3.7 3.7"/>',
  clipboard: '<rect x="11.8" y="15" width="8.4" height="9.5" rx="1.6"/><path d="M14.4 14.6h3.2M14.4 18.8h3.2M14.4 21.6h3.2"/>',
  add: '<path d="M16 15.5v8M12 19.5h8"/>',
  edit: '<path d="m12 24 .8-3.2 6-6 2.4 2.4-6 6z"/>',
  done: '<path d="m11.8 19.8 3 3 5.8-6"/>',
  trash: '<path d="M11.5 16.5h9M14.3 16.3v-1.5h3.4v1.5M12.7 16.7l.6 7.5h5.4l.6-7.5"/>',
  text: '<path d="M11.5 16.2h9M11.5 19.7h9M11.5 23.2h5"/>',
  link: '<path d="m14.3 21.5 3.4-3.4M15 17.2l1.2-1.2a2.5 2.5 0 0 1 3.5 3.5l-1.2 1.2M17 22.4l-1.2 1.2a2.5 2.5 0 0 1-3.5-3.5l1.2-1.2"/>',
  file: '<path d="M12.3 14.3h4.7l3 3v7.2h-7.7zM16.8 14.5v3h3"/>',
  video: '<path d="M13.8 15.8v7.4l6.2-3.7z" fill="#fff"/>',
  photo: '<path d="m10.5 24 3.5-4.5 2.5 2.7 1.7-1.9 3.3 3.7z" fill="#fff"/><circle cx="19" cy="16.3" r="1"/>',
};

const COLORS = {
  blue: ["#7c9cff", "#3b5bdb"],
  orange: ["#ff8a3d", "#c2410c"],
  pink: ["#f783ac", "#c2255c"],
  red: ["#ff8787", "#c92a2a"],
  green: ["#51cf66", "#2b8a3e"],
};

/** A chubby cloud with a white sign inside. */
export function cloudIcon(glyph: keyof typeof GLYPHS, color: keyof typeof COLORS, size = 44): string {
  const [fill, stroke] = COLORS[color];
  return `<svg viewBox="0 3 32 26" width="${size}" height="${Math.round((size * 26) / 32)}" fill="none" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 27a6 6 0 0 1-.8-11.9 8 8 0 0 1 15.4-1.6A6.8 6.8 0 0 1 23 27z" fill="${fill}" stroke="${stroke}" stroke-width="1.6"/><g stroke="#fff" stroke-width="2">${GLYPHS[glyph]}</g></svg>`;
}
