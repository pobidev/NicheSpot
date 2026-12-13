import { createContext, useContext, useState, useEffect } from 'react';

export const THEMES = [
  // Temas oscuros (10)
  { id: 'indigo', name: 'Índigo', bg: '#070a19', color: '#4f46e5', group: 'dark' },
  { id: 'oled', name: 'Vinilo OLED', bg: '#000000', color: '#9333ea', group: 'dark' },
  { id: 'slate', name: 'Acero', bg: '#0e1116', color: '#38bdf8', group: 'dark' },
  { id: 'ocean', name: 'Abismo', bg: '#041022', color: '#06b6d4', group: 'dark' },
  { id: 'emerald', name: 'Bosque', bg: '#05130a', color: '#22c55e', group: 'dark' },
  { id: 'amber', name: 'Ámbar', bg: '#120b04', color: '#f59e0b', group: 'dark' },
  { id: 'rose', name: 'Carmesí', bg: '#14060b', color: '#e11d48', group: 'dark' },
  { id: 'lime', name: 'Grafito Lima', bg: '#111214', color: '#a3e635', group: 'dark' },
  { id: 'neon', name: 'Fucsia Neón', bg: '#130719', color: '#e879f9', group: 'dark' },
  { id: 'coffee', name: 'Café Dorado', bg: '#140e0b', color: '#e5b869', group: 'dark' },

  // Temas claros (8)
  { id: 'light', name: 'Nieve', bg: '#f7f8fa', color: '#4f46e5', group: 'light' },
  { id: 'cream', name: 'Papel', bg: '#f6efe2', color: '#b84a12', group: 'light' },
  { id: 'sage', name: 'Salvia', bg: '#e9f3ec', color: '#047857', group: 'light' },
  { id: 'lavender', name: 'Lavanda', bg: '#efe7fb', color: '#7e22ce', group: 'light' },
  { id: 'sky', name: 'Brisa', bg: '#e4f1fc', color: '#0369a1', group: 'light' },
  { id: 'coral', name: 'Coral', bg: '#fcede7', color: '#c2410c', group: 'light' },
  { id: 'sakura', name: 'Rosa', bg: '#fcecf3', color: '#be185d', group: 'light' },
  { id: 'mono', name: 'Monocromo', bg: '#f2f2f4', color: '#18181b', group: 'light' },
];

const THEME_STORAGE_KEY = 'nichespot-theme';
const LEGACY_THEME_KEYS = ['theme', 'nichospot-theme'];

const ThemeContext = createContext(null);

export function ThemeProvider({ children }) {
  const [theme, setThemeState] = useState(() => {
    const saved =
      localStorage.getItem(THEME_STORAGE_KEY) ||
      LEGACY_THEME_KEYS.map((k) => localStorage.getItem(k)).find(Boolean);
    return THEMES.some((t) => t.id === saved) ? saved : 'indigo';
  });

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    localStorage.setItem(THEME_STORAGE_KEY, theme);
    for (const legacyKey of LEGACY_THEME_KEYS) {
      localStorage.removeItem(legacyKey);
    }
  }, [theme]);

  return (
    <ThemeContext.Provider value={{ theme, setTheme: setThemeState, themes: THEMES }}>
      {children}
    </ThemeContext.Provider>
  );
}

export const useTheme = () => useContext(ThemeContext);

