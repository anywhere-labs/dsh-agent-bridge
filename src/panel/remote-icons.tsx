/** Inline stroke SVG icons matching Lucide geometry without adding runtime icon dependencies. */
import type { SVGProps } from 'react'

function iconProps(size: number, rest: SVGProps<SVGSVGElement>): SVGProps<SVGSVGElement> {
  return {
    width: size,
    height: size,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.5,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    'aria-hidden': true,
    ...rest,
  }
}

export function IconSmartphone({ size = 16, ...rest }: { size?: number } & SVGProps<SVGSVGElement>) {
  return <svg {...iconProps(size, rest)}>
    <rect width="14" height="20" x="5" y="2" rx="2" ry="2" />
    <path d="M12 18h.01" />
  </svg>
}

export function IconCloud({ size = 16, ...rest }: { size?: number } & SVGProps<SVGSVGElement>) {
  return <svg {...iconProps(size, rest)}>
    <path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z" />
  </svg>
}

export function IconServer({ size = 16, ...rest }: { size?: number } & SVGProps<SVGSVGElement>) {
  return <svg {...iconProps(size, rest)}>
    <rect width="20" height="8" x="2" y="2" rx="2" ry="2" />
    <rect width="20" height="8" x="2" y="14" rx="2" ry="2" />
    <line x1="6" x2="6.01" y1="6" y2="6" />
    <line x1="6" x2="6.01" y1="18" y2="18" />
  </svg>
}

export function IconDownload({ size = 16, ...rest }: { size?: number } & SVGProps<SVGSVGElement>) {
  return <svg {...iconProps(size, rest)}>
    <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
    <polyline points="7 10 12 15 17 10" />
    <line x1="12" x2="12" y1="15" y2="3" />
  </svg>
}

export function IconMessageCircle({ size = 16, ...rest }: { size?: number } & SVGProps<SVGSVGElement>) {
  return <svg {...iconProps(size, rest)}>
    <path d="M7.9 20A9 9 0 1 0 4 16.1L2 22Z" />
  </svg>
}

export function IconStar({ size = 16, ...rest }: { size?: number } & SVGProps<SVGSVGElement>) {
  return <svg {...iconProps(size, rest)}>
    <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2" />
  </svg>
}

export function IconGlobe({ size = 16, ...rest }: { size?: number } & SVGProps<SVGSVGElement>) {
  return <svg {...iconProps(size, rest)}>
    <circle cx="12" cy="12" r="10" />
    <path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20" />
    <path d="M2 12h20" />
  </svg>
}

export function IconUser({ size = 28, ...rest }: { size?: number } & SVGProps<SVGSVGElement>) {
  return <svg {...iconProps(size, rest)}>
    <path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2" />
    <circle cx="12" cy="7" r="4" />
  </svg>
}
