/** @type {import('tailwindcss').Config} */
export default {
  content: [
    "./index.html",
    "./admin/index.html",
    "./src/**/*.{js,ts,jsx,tsx}",
  ],
  theme: {
    extend: {
      colors: {
        kiosk: {
          // Abgeleitet vom Kiosk-Symbol (design/kiosk-icon.svg): Petrol, Rot, Gelb, Creme.
          background: '#0A3532',
          surface: '#0F4743',
          'surface-variant': '#155A55',
          primary: '#E5584A',
          'primary-hover': '#D04636',
          secondary: '#F2B741',
          'secondary-hover': '#E0A52F',
          'on-surface': '#FFF6E5',
          'on-surface-variant': '#A9C7C2',
        }
      },
      fontFamily: {
        sans: ['Inter', 'system-ui', 'sans-serif'],
      },
    },
  },
  plugins: [],
  darkMode: 'class',
}