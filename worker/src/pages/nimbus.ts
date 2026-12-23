export type NimbusVariant =
  | "loading"
  | "sleepy-chain"
  | "melted-reel"
  | "magnifier"
  | "shield"
  | "download"
  | "sad"
  | "happy";

const CLOUD_BASE = `
  <ellipse cx="90" cy="118" rx="44" ry="8" fill="currentColor" opacity="0.1"/>
  <path d="M46 92c-10 0-18-8-18-18 0-9 7-17 16-18 4-15 18-26 35-26 19 0 35 14 37 32 9 2 16 10 16 19 0 11-9 20-20 20H46z"
        fill="var(--cloud)" stroke="var(--stroke)" stroke-width="3" stroke-linejoin="round"/>
`;

export function nimbusSvg(variant: NimbusVariant): string {
  switch (variant) {
    case "loading":
      return `<svg class="nimbus anim-bounce" viewBox="0 0 180 140" width="180" height="140" aria-hidden="true">
  <path d="M22 122 Q 90 122 158 122" stroke="var(--accent)" stroke-width="3" stroke-dasharray="2 9" stroke-linecap="round" fill="none" opacity="0.55"/>
  <g class="cloud-body">
    ${CLOUD_BASE}
    <circle cx="72" cy="70" r="3.5" fill="var(--stroke)"/>
    <circle cx="96" cy="70" r="3.5" fill="var(--stroke)"/>
    <path d="M79 79 q5 5 10 0" stroke="var(--stroke)" stroke-width="2.6" stroke-linecap="round" fill="none"/>
    <circle cx="64" cy="76" r="4" fill="var(--blush)" opacity="0.45"/>
    <circle cx="104" cy="76" r="4" fill="var(--blush)" opacity="0.45"/>
  </g>
</svg>`;

    case "sleepy-chain":
      return `<svg class="nimbus" viewBox="0 0 180 140" width="180" height="140" aria-hidden="true">
  ${CLOUD_BASE}
  <path d="M67 71 q5 4 10 0" stroke="var(--stroke)" stroke-width="2.6" stroke-linecap="round" fill="none"/>
  <path d="M91 71 q5 4 10 0" stroke="var(--stroke)" stroke-width="2.6" stroke-linecap="round" fill="none"/>
  <circle cx="84" cy="80" r="3" fill="var(--stroke)" opacity="0.75"/>
  <text x="126" y="42" fill="var(--accent)" font-size="14" font-weight="700" class="anim-float">z</text>
  <text x="138" y="30" fill="var(--accent)" font-size="18" font-weight="700" class="anim-float">Z</text>
  <g stroke="var(--muted)" stroke-width="3" fill="none" stroke-linecap="round">
    <rect x="44" y="102" width="18" height="10" rx="5" transform="rotate(-14 53 107)"/>
    <rect x="108" y="103" width="18" height="10" rx="5" transform="rotate(18 117 108)"/>
    <path d="M74 107 l6 -5 m8 5 l-4 -6" stroke="var(--warn)" stroke-width="2.5"/>
  </g>
</svg>`;

    case "melted-reel":
      return `<svg class="nimbus" viewBox="0 0 180 140" width="180" height="140" aria-hidden="true">
  ${CLOUD_BASE}
  <path d="M67 71 q5 4 10 0" stroke="var(--stroke)" stroke-width="2.6" stroke-linecap="round" fill="none"/>
  <path d="M91 71 q5 4 10 0" stroke="var(--stroke)" stroke-width="2.6" stroke-linecap="round" fill="none"/>
  <path d="M78 81 q6 -3 12 0" stroke="var(--stroke)" stroke-width="2.4" stroke-linecap="round" fill="none"/>
  <g transform="translate(106,82)">
    <path d="M12 18c-8 0-12 6-12 12s6 8 18 8c16 0 28-4 28-10 0-5-7-8-14-10z" fill="var(--accent)" opacity="0.35"/>
    <ellipse cx="18" cy="14" rx="16" ry="12" fill="var(--card)" stroke="var(--stroke)" stroke-width="2.5"/>
    <circle cx="18" cy="14" r="3.5" fill="var(--stroke)"/>
    <circle cx="11" cy="11" r="2" fill="var(--muted)"/>
    <circle cx="25" cy="11" r="2" fill="var(--muted)"/>
    <circle cx="18" cy="20" r="2" fill="var(--muted)"/>
  </g>
</svg>`;

    case "magnifier":
      return `<svg class="nimbus" viewBox="0 0 180 140" width="180" height="140" aria-hidden="true">
  ${CLOUD_BASE}
  <circle cx="71" cy="70" r="3.5" fill="var(--stroke)"/>
  <circle cx="95" cy="70" r="3.5" fill="var(--stroke)"/>
  <path d="M79 81 q5 -3 10 1" stroke="var(--stroke)" stroke-width="2.4" stroke-linecap="round" fill="none"/>
  <g transform="translate(102,62)">
    <circle cx="18" cy="18" r="15" fill="var(--bg)" fill-opacity="0.7" stroke="var(--accent)" stroke-width="3.5"/>
    <line x1="29" y1="29" x2="43" y2="43" stroke="var(--stroke)" stroke-width="4.5" stroke-linecap="round"/>
    <text x="14" y="23" fill="var(--accent)" font-size="14" font-weight="800">?</text>
  </g>
</svg>`;

    case "shield":
      return `<svg class="nimbus" viewBox="0 0 180 140" width="180" height="140" aria-hidden="true">
  ${CLOUD_BASE}
  <path d="M67 68 l9 3" stroke="var(--stroke)" stroke-width="2.5" stroke-linecap="round"/>
  <path d="M101 68 l-9 3" stroke="var(--stroke)" stroke-width="2.5" stroke-linecap="round"/>
  <circle cx="72" cy="73" r="3" fill="var(--stroke)"/>
  <circle cx="96" cy="73" r="3" fill="var(--stroke)"/>
  <path d="M79 84 q5 -4 10 0" stroke="var(--stroke)" stroke-width="2.4" stroke-linecap="round" fill="none"/>
  <g transform="translate(108,62)">
    <path d="M20 2 L36 9 v12 c0 12-7 20-16 25 C11 41 4 33 4 21 V9 Z" fill="var(--danger-bg)" stroke="var(--danger)" stroke-width="3"/>
    <line x1="20" y1="14" x2="20" y2="26" stroke="var(--danger)" stroke-width="3.2" stroke-linecap="round"/>
    <circle cx="20" cy="33" r="2" fill="var(--danger)"/>
  </g>
</svg>`;

    case "download":
      return `<svg class="nimbus" viewBox="0 0 180 140" width="180" height="140" aria-hidden="true">
  ${CLOUD_BASE}
  <circle cx="72" cy="66" r="3.5" fill="var(--stroke)"/>
  <circle cx="96" cy="66" r="3.5" fill="var(--stroke)"/>
  <circle cx="84" cy="78" r="4" fill="var(--stroke)"/>
  <g class="film" transform="translate(70,4)">
    <rect width="28" height="20" rx="4" fill="var(--accent)" stroke="var(--stroke)" stroke-width="2.5"/>
    <path d="M11 5.5 l8 4.5 l-8 4.5 z" fill="var(--stroke)"/>
  </g>
</svg>`;

    case "sad":
      return `<svg class="nimbus" viewBox="0 0 180 140" width="180" height="140" aria-hidden="true">
  <g class="shake">
    ${CLOUD_BASE}
    <path d="M67 66 l8 8 m0 -8 l-8 8 M92 66 l8 8 m0 -8 l-8 8" stroke="var(--stroke)" stroke-width="2.6" stroke-linecap="round"/>
    <path d="M78 84 q6 -6 12 0" stroke="var(--stroke)" stroke-width="2.6" stroke-linecap="round" fill="none"/>
  </g>
  <path class="drop" d="M112 74 q6 8 0 12 q-6 -4 0 -12z" fill="var(--accent)"/>
</svg>`;

    case "happy":
      return `<svg class="nimbus" viewBox="0 0 180 140" width="180" height="140" aria-hidden="true">
  <g class="jump">
    ${CLOUD_BASE}
    <path d="M66 71 q5 -6 10 0 M91 71 q5 -6 10 0" stroke="var(--stroke)" stroke-width="2.8" stroke-linecap="round" fill="none"/>
    <path d="M76 77 q8 10 16 0z" fill="var(--stroke)"/>
    <circle cx="62" cy="77" r="4.5" fill="var(--blush)" opacity="0.6"/>
    <circle cx="106" cy="77" r="4.5" fill="var(--blush)" opacity="0.6"/>
  </g>
  <g class="sparkles" fill="var(--warn)">
    <path d="M24 34 l3 7 l7 3 l-7 3 l-3 7 l-3 -7 l-7 -3 l7 -3z"/>
    <path d="M148 22 l3 7 l7 3 l-7 3 l-3 7 l-3 -7 l-7 -3 l7 -3z"/>
    <path d="M158 80 l2 5 l5 2 l-5 2 l-2 5 l-2 -5 l-5 -2 l5 -2z"/>
  </g>
</svg>`;
  }
}
