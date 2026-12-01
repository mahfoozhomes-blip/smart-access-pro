import type { ReactNode, SVGProps } from 'react';

export type IconName =
  | 'dashboard'
  | 'unlock'
  | 'lock'
  | 'camera'
  | 'cameraOff'
  | 'activity'
  | 'chip'
  | 'fingerprint'
  | 'card'
  | 'users'
  | 'user'
  | 'settings'
  | 'whatsapp'
  | 'plus'
  | 'search'
  | 'close'
  | 'check'
  | 'alert'
  | 'info'
  | 'chevronDown'
  | 'chevronRight'
  | 'logout'
  | 'menu'
  | 'shield'
  | 'download'
  | 'trash'
  | 'edit'
  | 'play'
  | 'expand'
  | 'refresh'
  | 'smartphone'
  | 'key'
  | 'clock'
  | 'arrowRight'
  | 'copy'
  | 'wifi'
  | 'wifiOff'
  | 'link'
  | 'filter'
  | 'bell'
  | 'eye'
  | 'power'
  | 'home'
  | 'mic'
  | 'speaker'
  | 'phoneEnd'
  | 'more'
  | 'calendar'
  | 'arrowLeft'
  | 'image';

const PATHS: Record<IconName, ReactNode> = {
  dashboard: (
    <>
      <rect x="3" y="3" width="7.5" height="9" rx="1.6" />
      <rect x="13.5" y="3" width="7.5" height="5.5" rx="1.6" />
      <rect x="13.5" y="12" width="7.5" height="9" rx="1.6" />
      <rect x="3" y="15.5" width="7.5" height="5.5" rx="1.6" />
    </>
  ),
  unlock: (
    <>
      <rect x="3.5" y="10.5" width="17" height="10.5" rx="2.2" />
      <path d="M7.5 10.5V7a4.5 4.5 0 0 1 8.4-2.2" />
      <circle cx="12" cy="15.8" r="1.2" />
    </>
  ),
  lock: (
    <>
      <rect x="3.5" y="10.5" width="17" height="10.5" rx="2.2" />
      <path d="M7.5 10.5V7a4.5 4.5 0 0 1 9 0v3.5" />
      <circle cx="12" cy="15.8" r="1.2" />
    </>
  ),
  camera: (
    <>
      <rect x="2.5" y="6" width="13" height="11" rx="2.4" />
      <path d="M15.5 10.2 21 7.4v9.2l-5.5-2.8z" />
      <circle cx="9" cy="11.5" r="2.4" />
    </>
  ),
  cameraOff: (
    <>
      <rect x="2.5" y="6" width="13" height="11" rx="2.4" />
      <path d="M15.5 10.2 21 7.4v9.2l-5.5-2.8z" />
      <path d="M3 3l18 18" />
    </>
  ),
  activity: <path d="M3 12.5h3.5L9.5 4l4.5 16 3-7.5H21" />,
  chip: (
    <>
      <rect x="6" y="6" width="12" height="12" rx="2.2" />
      <path d="M9.5 2.5v3M14.5 2.5v3M9.5 18.5v3M14.5 18.5v3M2.5 9.5h3M2.5 14.5h3M18.5 9.5h3M18.5 14.5h3" />
    </>
  ),
  fingerprint: (
    <>
      <path d="M12 10.5a2.2 2.2 0 0 1 2.2 2.2v4.1" />
      <path d="M8.2 12.9a4.5 4.5 0 0 1 9 0v4.2" />
      <path d="M4.8 12.2a7.2 7.2 0 0 1 14.4 0v3.3" />
      <path d="M10 20.3v-7.4" />
    </>
  ),
  card: (
    <>
      <rect x="2.5" y="5" width="19" height="14" rx="2.6" />
      <circle cx="8" cy="11" r="2" />
      <path d="M4.8 16.2c.6-1.5 1.9-2.2 3.2-2.2s2.6.7 3.2 2.2M14 10h5M14 13.4h5" />
    </>
  ),
  users: (
    <>
      <circle cx="9" cy="8" r="3.2" />
      <path d="M3 20a6 6 0 0 1 12 0" />
      <path d="M16 5.3a3.2 3.2 0 0 1 0 6.2M17.5 15.2A6 6 0 0 1 21 20" />
    </>
  ),
  user: (
    <>
      <circle cx="12" cy="8" r="3.4" />
      <path d="M5.5 20a6.5 6.5 0 0 1 13 0" />
    </>
  ),
  settings: (
    <>
      <circle cx="12" cy="12" r="3" />
      <path d="M12 2.8v2.4M12 18.8v2.4M4.6 7.4l2.1 1.2M17.3 15.4l2.1 1.2M4.6 16.6l2.1-1.2M17.3 8.6l2.1-1.2" />
    </>
  ),
  whatsapp: (
    <>
      <path d="M20.5 11.7a8.5 8.5 0 0 1-12.6 7.5L3.5 20.5l1.3-4.3A8.5 8.5 0 1 1 20.5 11.7z" />
      <path d="M8.8 9.2c.2 2.8 2.4 5 5.2 5.4l1.1-1.3 1.8.9" />
    </>
  ),
  plus: <path d="M12 4.5v15M4.5 12h15" />,
  search: (
    <>
      <circle cx="11" cy="11" r="6.5" />
      <path d="m16 16 4.2 4.2" />
    </>
  ),
  close: <path d="m6 6 12 12M18 6 6 18" />,
  check: <path d="m4.5 12.5 5 5 10-11" />,
  alert: (
    <>
      <path d="M12 3.8 21 19.5H3z" />
      <path d="M12 9.5v4.2M12 16.8v.2" />
    </>
  ),
  info: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 11v5.5M12 7.8v.2" />
    </>
  ),
  chevronDown: <path d="m6 9.5 6 6 6-6" />,
  chevronRight: <path d="m9.5 6 6 6-6 6" />,
  logout: (
    <>
      <path d="M15 5h3.5A1.5 1.5 0 0 1 20 6.5v11a1.5 1.5 0 0 1-1.5 1.5H15" />
      <path d="M10 8l-4 4 4 4M6 12h9" />
    </>
  ),
  menu: <path d="M4 7h16M4 12h16M4 17h16" />,
  shield: (
    <>
      <path d="M12 3 5 5.8v5.4c0 4.4 2.9 8.1 7 9.8 4.1-1.7 7-5.4 7-9.8V5.8z" />
      <path d="m9 12 2.2 2.2L15.5 10" />
    </>
  ),
  download: (
    <>
      <path d="M12 3.5v11M7.5 10.5 12 15l4.5-4.5" />
      <path d="M4.5 19.5h15" />
    </>
  ),
  trash: (
    <>
      <path d="M4.5 7h15M9.5 7V4.8h5V7M6.5 7l.8 12.2h9.4L17.5 7" />
      <path d="M10.5 11v5M13.5 11v5" />
    </>
  ),
  edit: (
    <>
      <path d="M15.5 4.5 19.5 8.5 8 20H4v-4z" />
      <path d="m13.5 6.5 4 4" />
    </>
  ),
  play: <path d="M7.5 4.8 19 12 7.5 19.2z" />,
  expand: <path d="M8.5 3.5h-5v5M15.5 3.5h5v5M20.5 15.5v5h-5M3.5 15.5v5h5" />,
  refresh: (
    <>
      <path d="M20 12a8 8 0 1 1-2.6-5.9" />
      <path d="M20 4v4.5h-4.5" />
    </>
  ),
  smartphone: (
    <>
      <rect x="6.5" y="2.5" width="11" height="19" rx="2.4" />
      <path d="M10.8 18.4h2.4" />
    </>
  ),
  key: (
    <>
      <circle cx="8" cy="8" r="4.2" />
      <path d="m11 11 8.5 8.5M16 16l2-2M18.5 18.5l2-2" />
    </>
  ),
  clock: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7.5V12l3 1.8" />
    </>
  ),
  arrowRight: <path d="M4.5 12h14M13.5 7l5 5-5 5" />,
  copy: (
    <>
      <rect x="9" y="9" width="11" height="11" rx="2" />
      <path d="M6.5 15H5.5A1.5 1.5 0 0 1 4 13.5v-8A1.5 1.5 0 0 1 5.5 4h8A1.5 1.5 0 0 1 15 5.5v1" />
    </>
  ),
  wifi: (
    <>
      <path d="M2.5 8.5a14 14 0 0 1 19 0M5.5 12a9.5 9.5 0 0 1 13 0M8.7 15.4a5 5 0 0 1 6.6 0" />
      <path d="M12 18.8v.2" />
    </>
  ),
  wifiOff: (
    <>
      <path d="M2.5 8.5a14 14 0 0 1 6.2-3.3M15 5.4a14 14 0 0 1 6.5 3.1M5.5 12a9.5 9.5 0 0 1 4.3-2.4M14.5 9.7a9.5 9.5 0 0 1 4 2.3" />
      <path d="M12 18.8v.2M3 3l18 18" />
    </>
  ),
  link: (
    <>
      <path d="M10 13.5a4 4 0 0 0 5.7 0l2.8-2.8a4 4 0 0 0-5.7-5.7L11.5 6.3" />
      <path d="M14 10.5a4 4 0 0 0-5.7 0L5.5 13.3a4 4 0 0 0 5.7 5.7l1.3-1.3" />
    </>
  ),
  filter: <path d="M3.5 5.5h17l-6.5 7.6v5.4l-4 2v-7.4z" />,
  bell: (
    <>
      <path d="M18 9a6 6 0 1 0-12 0c0 5-2 6-2 6h16s-2-1-2-6" />
      <path d="M10.2 19a2 2 0 0 0 3.6 0" />
    </>
  ),
  eye: (
    <>
      <path d="M2.5 12S6 5.8 12 5.8 21.5 12 21.5 12 18 18.2 12 18.2 2.5 12 2.5 12z" />
      <circle cx="12" cy="12" r="2.8" />
    </>
  ),
  power: (
    <>
      <path d="M12 3.5v7" />
      <path d="M7.5 6.3a7 7 0 1 0 9 0" />
    </>
  ),
  home: (
    <>
      <path d="M4 10.5 12 4l8 6.5V20H4z" />
      <path d="M10 20v-5.5h4V20" />
    </>
  ),
  mic: (
    <>
      <rect x="9" y="2.5" width="6" height="11" rx="3" />
      <path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5v4M9 21.5h6" />
    </>
  ),
  speaker: (
    <>
      <path d="M4 9.5h3.5L13 5v14l-5.5-4.5H4z" />
      <path d="M16.5 9a4 4 0 0 1 0 6M19 6.5a7.5 7.5 0 0 1 0 11" />
    </>
  ),
  phoneEnd: (
    <>
      <path d="M3 14.2c4.8-5.3 13.2-5.3 18 0l-1.7 2.6c-.6.9-1.7 1.2-2.7.7l-2-1a1.8 1.8 0 0 1-1-1.7v-1.2a11 11 0 0 0-3.2 0v1.2c0 .7-.4 1.4-1 1.7l-2 1c-1 .5-2.1.2-2.7-.7z" />
    </>
  ),
  more: (
    <>
      <circle cx="12" cy="5.5" r="1.4" />
      <circle cx="12" cy="12" r="1.4" />
      <circle cx="12" cy="18.5" r="1.4" />
    </>
  ),
  calendar: (
    <>
      <rect x="3.5" y="5" width="17" height="15.5" rx="2.2" />
      <path d="M3.5 10h17M8 3v4M16 3v4" />
    </>
  ),
  arrowLeft: <path d="M19.5 12h-14M10.5 7l-5 5 5 5" />,
  image: (
    <>
      <rect x="3" y="4.5" width="18" height="15" rx="2.2" />
      <circle cx="8.5" cy="9.5" r="1.6" />
      <path d="m4 17 5-4.5 4 3.5 3-2.5 4 3.5" />
    </>
  ),
};

export function Icon({
  name,
  className = 'h-5 w-5',
  strokeWidth = 1.7,
  ...rest
}: { name: IconName; strokeWidth?: number } & SVGProps<SVGSVGElement>) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      className={className}
      {...rest}
    >
      {PATHS[name]}
    </svg>
  );
}

/** Mahfooz Homes brand mark — the uploaded logo. */
export function BrandMark({ className = 'h-9 w-9' }: { className?: string }) {
  return (
    <img
      src="/logo.png"
      alt=""
      aria-hidden="true"
      draggable={false}
      className={`${className} object-contain`}
    />
  );
}

export function Logo({ className = 'h-9 w-9' }: { className?: string }) {
  return <BrandMark className={className} />;
}
