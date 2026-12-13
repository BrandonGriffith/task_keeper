// The four Blender "t" icon styles (from assets/icons). Clicking the sidebar logo
// cycles through them, and the choice is remembered in this browser.
export const brandIconStyles = [
  { id: 'metal', label: 'Metal' },
  { id: 'clay', label: 'Clay' },
  { id: 'glass', label: 'Glass' },
  { id: 'gold-rim', label: 'Gold rim' },
];

const storageKey = 'brand_icon';
const defaultBrandIcon = brandIconStyles[0].id;

export function isBrandIcon(value) {
  return brandIconStyles.some((style) => style.id === value);
}

export function brandIconSource(id) {
  return `/brand-icons/${isBrandIcon(id) ? id : defaultBrandIcon}.png`;
}

export function brandIconLabel(id) {
  return (brandIconStyles.find((style) => style.id === id) ?? brandIconStyles[0]).label;
}

export function nextBrandIcon(id) {
  const index = brandIconStyles.findIndex((style) => style.id === id);
  return brandIconStyles[(index + 1) % brandIconStyles.length].id;
}

export function readBrandIcon(getStorage = () => window.localStorage) {
  try {
    const stored = getStorage().getItem(storageKey);
    return isBrandIcon(stored) ? stored : defaultBrandIcon;
  } catch (error) {
    console.error('Could not read saved logo style.', error);
    return defaultBrandIcon;
  }
}

export function saveBrandIcon(id, getStorage = () => window.localStorage) {
  try {
    getStorage().setItem(storageKey, id);
  } catch (error) {
    console.error('Could not save logo style.', error);
  }
}
