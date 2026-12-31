// Loading skeletons for the storefront. Shapes mirror the real layouts so the
// page doesn't jump when content arrives (prevents layout shift / CLS).
//
//  - ProductCardSkeleton  : one card, matches components/ProductCard.
//  - ProductGridSkeleton  : the listing grid (products / list / new-arrivals).
//  - Skeleton (default)   : the full listing page skeleton, used by loading.tsx.

export const ProductCardSkeleton = () => (
  <div className="flex w-full flex-col gap-3 animate-pulse">
    {/* image — aspect-square keeps the same box the real photo will fill */}
    <div className="aspect-square w-full rounded-xl bg-gray-200/80" />
    {/* title */}
    <div className="h-4 w-4/5 rounded bg-gray-200/80" />
    {/* price row */}
    <div className="flex items-center gap-2">
      <div className="h-4 w-16 rounded bg-gray-200/80" />
      <div className="h-3 w-10 rounded bg-gray-200/60" />
    </div>
    {/* button */}
    <div className="mt-1 h-9 w-full rounded-full bg-gray-200/70" />
  </div>
);

export const ProductGridSkeleton = ({ count = 8 }: { count?: number }) => (
  <div className="grid grid-cols-2 gap-3 md:grid-cols-3 md:gap-6 lg:grid-cols-4 lg:gap-8">
    {Array.from({ length: count }).map((_, i) => (
      <ProductCardSkeleton key={i} />
    ))}
  </div>
);

// Full listing-page skeleton — wrapper + heading placeholders match ShopView so
// the header area doesn't shift when the real page streams in.
const Skeleton = () => (
  <div className="min-h-screen bg-platinum text-primary">
    <section className="px-4 pt-4 md:px-6 md:pt-8 lg:px-8">
      <div className="h-3 w-40 rounded bg-gray-200/70 animate-pulse" />
      <div className="mt-3 h-8 w-64 rounded bg-gray-200/80 animate-pulse" />
      <div className="mt-2 h-4 w-48 rounded bg-gray-200/60 animate-pulse" />
      <div className="mt-6">
        <ProductGridSkeleton count={8} />
      </div>
    </section>
  </div>
);

export default Skeleton;
