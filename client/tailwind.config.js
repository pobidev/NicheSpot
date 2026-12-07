export default {
  content: ['./index.html', './src/**/*.{js,jsx}'],
  theme: {
    extend: {
      colors: {
        page: 'rgb(var(--bg-page-rgb) / <alpha-value>)',
        card: 'rgb(var(--bg-card-rgb) / <alpha-value>)',
        cardhover: 'rgb(var(--bg-card-hover-rgb) / <alpha-value>)',
        inputbg: 'rgb(var(--bg-input-rgb) / <alpha-value>)',
        borderc: 'rgb(var(--border-color-rgb) / <alpha-value>)',
        main: 'rgb(var(--text-main-rgb) / <alpha-value>)',
        muted: 'rgb(var(--text-muted-rgb) / <alpha-value>)',
        primary: 'rgb(var(--primary-rgb) / <alpha-value>)',
        primaryhover: 'rgb(var(--primary-hover-rgb) / <alpha-value>)',
        primarylight: 'rgb(var(--primary-light-rgb) / <alpha-value>)',
        primarytext: 'rgb(var(--primary-text-rgb) / <alpha-value>)',
        onprimary: 'rgb(var(--on-primary-rgb) / <alpha-value>)',
        primarysubtle: 'var(--primary-subtle)',
        statuspartial: 'rgb(var(--status-partial-rgb) / <alpha-value>)',
        statuserror: 'rgb(var(--status-error-rgb) / <alpha-value>)',
      },
    },
  },
  plugins: [],
};
