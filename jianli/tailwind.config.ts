import type { Config } from "tailwindcss";

const config: Config = {
  content: [
    "./src/app/**/*.{ts,tsx}",
    "./src/components/**/*.{ts,tsx}",
  ],
  theme: {
    extend: {
      colors: {
        canvas: "var(--bg-canvas)",
        surface: "var(--bg-surface)",
        subtle: "var(--bg-subtle)",
        codeLight: "var(--bg-code-light)",
        pulseRow: "var(--bg-pulse-row)",
        anchorDark: "var(--bg-anchor-dark)",
        hairline: "var(--border-hairline)",
        borderStrong: "var(--border-strong)",
        controlBorder: "var(--border-control)",
        brand: {
          ink: "var(--ink-primary)",
          secondary: "var(--ink-secondary)",
          primary: "var(--brand-primary)",
          hover: "var(--brand-hover)",
          surface: "rgb(var(--brand-surface-rgb) / <alpha-value>)",
          line: "var(--ink-line)",
          border: "var(--brand-border)",
          halo: "var(--brand-halo)",
        },
      },
    },
  },
  plugins: [],
};

export default config;
