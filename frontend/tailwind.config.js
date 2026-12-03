/** @type {import('tailwindcss').Config} */
export default {
  content: [
    "./index.html",
    "./src/**/*.{js,ts,jsx,tsx}",
  ],
  theme: {
    extend: {
      colors: {
        // Taken from public/logo.svg, plus a referee-kit charcoal.
        'brand-green': '#0d692c',
        'brand-green-dark': '#094d20',
        'brand-yellow': '#f4e42a',
        'brand-charcoal': '#1d211f',
      },
    },
  },
  plugins: [
    require('@tailwindcss/typography'),
  ],
}
