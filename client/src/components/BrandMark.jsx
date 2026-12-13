import { brandIconSource } from '../brandIcon.js';

// The app logo: one of the Blender "t" icon styles (client/public/brand-icons/, from assets/icons).
export function BrandMark({ small = false, variant }) {
  return (
    <img
      className={small ? 'brand-mark small-mark' : 'brand-mark'}
      src={brandIconSource(variant)}
      alt=""
      width={small ? 34 : 48}
      height={small ? 34 : 48}
      aria-hidden="true"
    />
  );
}
