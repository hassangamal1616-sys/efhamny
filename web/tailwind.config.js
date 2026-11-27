/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{js,ts,jsx,tsx}'],
  theme: {
    extend: {
      colors: {
        brand: {
          50: '#eefbf7',
          100: '#d6f6ea',
          500: '#1eb980',
          600: '#169b6d',
          700: '#127a5b',
          900: '#0f4d3d',
        },
        accent: {
          500: '#f59e0b',
        },
      },
      boxShadow: {
        soft: '0 20px 45px rgba(15, 77, 61, 0.12)',
      },
    },
  },
  plugins: [],
};
