// Runs before the page paints, so a chosen theme never flashes. Without a choice the system decides.
try {
  const theme = localStorage.getItem('drop:theme');
  if (theme === 'light' || theme === 'dark') document.documentElement.dataset.theme = theme;
} catch { /* the system decides */ }
