// The app logo: the metal "t" icon (client/public/brand-icon.png, from assets/icons).
export function BrandMark({ small = false }) {
  return (
    <img
      className={small ? 'brand-mark small-mark' : 'brand-mark'}
      src="/brand-icon.png"
      alt=""
      width={small ? 34 : 48}
      height={small ? 34 : 48}
      aria-hidden="true"
    />
  );
}
