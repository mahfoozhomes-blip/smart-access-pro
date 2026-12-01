/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{ts,tsx}'],
  theme: {
    extend: {
      colors: {
        /**
         * Elevated slate scale: 50–200 are solid card fills, 300–900 is the
         * bright end used for copy. Every step used for text clears 4.5:1 on
         * the #141C2B card surface.
         */
        navy: {
          50: '#1a2233',
          100: '#232d40',
          200: '#33405a',
          300: '#94a3b8',
          400: '#aebaca',
          500: '#c7d2e1',
          600: '#dbe3ef',
          700: '#e9eff7',
          800: '#f1f5fb',
          900: '#f8fafc',
          DEFAULT: '#f8fafc',
        },
        /** Deep slate canvas + camera chrome. */
        obsidian: {
          50: '#192234',
          100: '#141c2b',
          200: '#111827',
          300: '#0b0f17',
          DEFAULT: '#0b0f17',
        },
        sidebar: {
          DEFAULT: '#0b0f17',
          light: '#141c2b',
          line: '#1f2937',
        },
        /** Jewel-tone gold — primary actions (Unlock, Sign in, Save). */
        brand: {
          50: '#2a1f08',
          100: '#3f2e0a',
          200: '#5c440f',
          300: '#fcd34d',
          400: '#fbbf24',
          500: '#f59e0b',
          600: '#b45309',
          700: '#92400e',
          800: '#78350f',
          900: '#5c2c08',
        },
        /** Soft coral — offline, denied, destructive. */
        coral: {
          50: '#2f1013',
          100: '#451a1e',
          200: '#5f2229',
          300: '#fda4af',
          400: '#fb7185',
          500: '#f43f5e',
          600: '#e11d48',
          700: '#be123c',
          800: '#9f1239',
          900: '#881337',
        },
        /** Indigo — informational and ambient. */
        plum: {
          300: '#c7d2fe',
          400: '#a5b4fc',
          500: '#818cf8',
          600: '#6366f1',
          700: '#4f46e5',
        },
        copper: {
          300: '#fde68a',
          400: '#fbbf24',
          500: '#f59e0b',
          600: '#d97706',
          700: '#b45309',
        },
      },
      fontFamily: {
        sans: [
          'Inter',
          '-apple-system',
          'BlinkMacSystemFont',
          'Segoe UI',
          'Roboto',
          'Helvetica Neue',
          'Arial',
          'sans-serif',
        ],
        mono: [
          'JetBrains Mono',
          'ui-monospace',
          'SFMono-Regular',
          'Menlo',
          'Consolas',
          'Liberation Mono',
          'monospace',
        ],
      },
      boxShadow: {
        card: '0 1px 0 rgba(255,255,255,0.04) inset, 0 16px 32px -24px rgba(0,0,0,0.95), 0 2px 6px rgba(0,0,0,0.35)',
        pop: '0 1px 0 rgba(255,255,255,0.06) inset, 0 24px 48px -20px rgba(0,0,0,0.95)',
        glass: '0 1px 0 rgba(255,255,255,0.05) inset, 0 18px 36px -26px rgba(0,0,0,0.95)',
        'glass-lg': '0 1px 0 rgba(255,255,255,0.06) inset, 0 32px 64px -28px rgba(0,0,0,0.98)',
        nav: '0 6px 16px -8px rgba(245,158,11,0.45)',
      },
      transitionTimingFunction: {
        smooth: 'cubic-bezier(0.22, 1, 0.36, 1)',
        spring: 'cubic-bezier(0.34, 1.56, 0.64, 1)',
      },
      borderRadius: {
        xl: '0.75rem',
        '2xl': '1rem',
        '3xl': '1.25rem',
      },
      maxWidth: {
        shell: '1240px',
      },
      keyframes: {
        'fade-in': {
          from: { opacity: '0', transform: 'translateY(4px)' },
          to: { opacity: '1', transform: 'translateY(0)' },
        },
        'pulse-ring': {
          '0%': { boxShadow: '0 0 0 0 rgba(52, 211, 153, 0.5)' },
          '70%': { boxShadow: '0 0 0 7px rgba(52, 211, 153, 0)' },
          '100%': { boxShadow: '0 0 0 0 rgba(52, 211, 153, 0)' },
        },
        /** Popovers: small wind-up, then settle. */
        'pop-in': {
          '0%': { opacity: '0', transform: 'translateY(-8px) scale(0.96)' },
          '70%': { opacity: '1', transform: 'translateY(1px) scale(1.004)' },
          '100%': { opacity: '1', transform: 'translateY(0) scale(1)' },
        },
        /** Modal: enters slightly small, overshoots a touch, settles. */
        'modal-in': {
          '0%': { opacity: '0', transform: 'translateY(14px) scale(0.96)' },
          '65%': { opacity: '1', transform: 'translateY(-2px) scale(1.004)' },
          '100%': { opacity: '1', transform: 'translateY(0) scale(1)' },
        },
        'sheet-in': {
          '0%': { opacity: '0.6', transform: 'translateY(100%)' },
          '75%': { opacity: '1', transform: 'translateY(-6px)' },
          '100%': { opacity: '1', transform: 'translateY(0)' },
        },
        'drawer-in': {
          '0%': { transform: 'translateX(-100%)' },
          '100%': { transform: 'translateX(0)' },
        },
        'backdrop-in': {
          from: { opacity: '0' },
          to: { opacity: '1' },
        },
        /** Confirmation: a short squash-and-settle for outcomes. */
        'confirm-pop': {
          '0%': { opacity: '0', transform: 'scale(0.92)' },
          '55%': { opacity: '1', transform: 'scale(1.02)' },
          '100%': { opacity: '1', transform: 'scale(1)' },
        },
        /** Opacity only: a transform here would become the containing block for
         *  fixed dialogs rendered inside the page and break their positioning. */
        'page-in': {
          from: { opacity: '0' },
          to: { opacity: '1' },
        },
        /** Staging: content lifts into place instead of appearing. */
        'rise-in': {
          '0%': { opacity: '0', transform: 'translateY(14px) scale(0.99)' },
          '60%': { opacity: '1', transform: 'translateY(-2px) scale(1.002)' },
          '100%': { opacity: '1', transform: 'translateY(0) scale(1)' },
        },
        /** Ambient light drift — transform only, very low frequency. */
        'aurora-drift': {
          '0%': { transform: 'translate3d(-3%, -2%, 0) scale(1)' },
          '50%': { transform: 'translate3d(4%, 3%, 0) scale(1.08)' },
          '100%': { transform: 'translate3d(-3%, -2%, 0) scale(1)' },
        },
        /** Route/view change: a short lift, settling to a transform-free state so
         *  no containing block or stacking context survives the transition. */
        'view-in': {
          from: { opacity: '0', transform: 'translateY(8px) scale(0.997)' },
          to: { opacity: '1', transform: 'none' },
        },
        /** Live telemetry dot: a ring that breathes outwards. */
        'dot-ping': {
          '0%': { transform: 'scale(1)', opacity: '0.55' },
          '70%': { transform: 'scale(2.8)', opacity: '0' },
          '100%': { transform: 'scale(2.8)', opacity: '0' },
        },
        /** Exaggerated feedback for the unlock confirmation. */
        'unlock-burst': {
          '0%': { transform: 'scale(0.7)', opacity: '0.75' },
          '70%': { transform: 'scale(1.35)', opacity: '0' },
          '100%': { transform: 'scale(1.35)', opacity: '0' },
        },
      },
      animation: {
        'fade-in': 'fade-in 180ms cubic-bezier(0.22, 1, 0.36, 1) both',
        'pop-in': 'pop-in 190ms cubic-bezier(0.22, 1, 0.36, 1) both',
        'modal-in': 'modal-in 240ms cubic-bezier(0.22, 1, 0.36, 1) both',
        'sheet-in': 'sheet-in 280ms cubic-bezier(0.22, 1, 0.36, 1) both',
        'drawer-in': 'drawer-in 240ms cubic-bezier(0.22, 1, 0.36, 1) both',
        'backdrop-in': 'backdrop-in 180ms ease-out both',
        'confirm-pop': 'confirm-pop 320ms cubic-bezier(0.34, 1.56, 0.64, 1) both',
        'page-in': 'page-in 160ms ease-out both',
        'pulse-ring': 'pulse-ring 2.4s ease-out infinite',
        'rise-in': 'rise-in 420ms cubic-bezier(0.22, 1, 0.36, 1) both',
        'aurora-drift': 'aurora-drift 26s ease-in-out infinite',
        'unlock-burst': 'unlock-burst 620ms cubic-bezier(0.22, 1, 0.36, 1) both',
        /** `backwards`, not `both`: once the transition ends the wrapper returns to
         *  its transform-free base state, so it creates no containing block or
         *  stacking context for anything rendered inside the page. */
        'view-in': 'view-in 260ms cubic-bezier(0.22, 1, 0.36, 1) backwards',
        'dot-ping': 'dot-ping 2.6s cubic-bezier(0.22, 1, 0.36, 1) infinite',
      },
    },
  },
  plugins: [],
};
