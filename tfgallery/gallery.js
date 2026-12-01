// Gallery page: search and facet filters over the template cards (state in the URL).
const root = document.querySelector('[data-tfg-gallery]');

if (root) {
  const form = root.querySelector('.tfg-filters');
  const cards = [...root.querySelectorAll('.tfg-card')];
  const count = form.querySelector('.tfg-count');
  const empty = root.querySelector('.tfg-empty');

  const read = () => ({
    q: form.elements.q.value.trim().toLowerCase(),
    species: form.elements.species.value,
    modality: form.elements.modality.value,
    license: form.elements.license.value,
    atlases: form.elements.atlases.checked,
  });

  const apply = () => {
    const f = read();
    const words = f.q.split(/\s+/).filter(Boolean);
    let shown = 0;
    for (const card of cards) {
      const d = card.dataset;
      const visible = words.every((w) => d.search.includes(w))
        && (!f.species || d.species === f.species)
        && (!f.modality || d.modality.split(' ').includes(f.modality))
        && (!f.license || d.license === f.license)
        && (!f.atlases || Number(d.atlases) > 0);
      card.hidden = !visible;
      if (visible) shown += 1;
    }
    count.textContent = `${shown} of ${cards.length} templates`;
    empty.hidden = shown > 0;

    const params = new URLSearchParams();
    if (f.q) params.set('q', f.q);
    for (const key of ['species', 'modality', 'license']) if (f[key]) params.set(key, f[key]);
    if (f.atlases) params.set('atlases', '1');
    const query = params.toString();
    history.replaceState(null, '', query ? `?${query}` : window.location.pathname);
  };

  // Restore filters from the URL
  const params = new URLSearchParams(window.location.search);
  form.elements.q.value = params.get('q') || '';
  for (const key of ['species', 'modality', 'license']) {
    const value = params.get(key);
    if (value && [...form.elements[key].options].some((o) => o.value === value)) {
      form.elements[key].value = value;
    }
  }
  form.elements.atlases.checked = params.get('atlases') === '1';

  form.addEventListener('input', apply);
  form.addEventListener('change', apply);
  apply();
}
