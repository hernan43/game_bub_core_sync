(() => {
  const root = document.documentElement;
  const initial = location.hash.slice(1);
  const preferred = matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  root.dataset.theme = initial === 'dark' || initial === 'light' ? initial : preferred;

  document.addEventListener('DOMContentLoaded', () => {
    const options = [...document.querySelectorAll('.theme-switch input[name="theme"]')];
    for (const option of options) {
      option.checked = option.value === root.dataset.theme;
      option.addEventListener('change', () => {
        if (!option.checked) return;
        root.dataset.theme = option.value;
        window.coreSync.setTheme(option.value).catch(error => {
          console.warn('Unable to save the color theme:', error.message);
        });
      });
    }
  });
})();
