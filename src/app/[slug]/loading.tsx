// Shown automatically by Next.js while the product-detail server component
// fetches. Shapes mirror the real detail layout (gallery + info) so the page
// doesn't jump when content streams in.
export default function Loading() {
  return (
    <div className="min-h-screen bg-white animate-pulse">
      {/* breadcrumb bar */}
      <div className="px-4 py-3 md:px-6 lg:px-8 border-b border-gray-100">
        <div className="h-3 w-56 rounded bg-gray-200/70" />
      </div>

      <div className="px-4 py-6 md:px-6 lg:px-8">
        <div className="flex flex-col gap-8 lg:flex-row">
          {/* gallery */}
          <div className="w-full lg:w-1/2">
            <div className="aspect-square w-full rounded-2xl bg-gray-200/80" />
            <div className="mt-3 flex gap-3">
              {Array.from({ length: 4 }).map((_, i) => (
                <div key={i} className="h-16 w-16 rounded-lg bg-gray-200/70" />
              ))}
            </div>
          </div>

          {/* info */}
          <div className="w-full space-y-4 lg:w-1/2">
            <div className="h-7 w-3/4 rounded bg-gray-200/80" />
            <div className="h-5 w-32 rounded bg-gray-200/70" />
            <div className="h-4 w-full rounded bg-gray-200/60" />
            <div className="h-4 w-5/6 rounded bg-gray-200/60" />
            <div className="flex gap-3 pt-2">
              {Array.from({ length: 4 }).map((_, i) => (
                <div key={i} className="h-10 w-10 rounded-full bg-gray-200/70" />
              ))}
            </div>
            <div className="h-12 w-full rounded-full bg-gray-200/80" />
            <div className="h-12 w-full rounded-full bg-gray-200/60" />
          </div>
        </div>
      </div>
    </div>
  );
}
